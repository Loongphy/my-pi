// Tests for pluggable status parts (status/index.ts + status/parts/*.ts).
// run: node test/status-parts.test.mts

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpHome = mkdtempSync(join(tmpdir(), "pi-status-parts-"));
process.env.HOME = tmpHome;
process.env.PI_CODING_AGENT_DIR = join(tmpHome, "agent");

const fullEntry = (await import("../status/index.ts")).default;
const headerPart = (await import("../status/parts/header.ts")).default;
const tpsPart = (await import("../status/parts/tps.ts")).default;
const titlePart = (await import("../status/parts/title.ts")).default;
const statuslinePart = (await import("../status/parts/statusline.ts")).default;
const { getStatusRuntime } = await import("../status/runtime.ts");

interface HandlerCall {
  event: string;
  args: unknown[];
}

function makeMockRunner(label: string) {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const busHandlers = new Map<string, Array<(data: unknown) => any>>();
  const commands = new Map<string, any>();
  const uiCalls: Array<{ method: string; args: unknown[] }> = [];
  const listeners = new Set<(ev: any) => void>();

  const pi: any = {
    label,
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      };
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    getSessionName() {
      return undefined;
    },
    getThinkingLevel() {
      return "high";
    },
    exec() {
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    events: {
      on(channel: string, fn: (data: unknown) => any) {
        const list = busHandlers.get(channel) ?? [];
        list.push(fn);
        busHandlers.set(channel, list);
        return () => {
          const i = list.indexOf(fn);
          if (i >= 0) list.splice(i, 1);
        };
      },
      emit(channel: string, data: unknown) {
        for (const fn of busHandlers.get(channel) ?? []) void fn(data);
      },
    },
  };

  function makeCtx(hasUI = true) {
    const ui = new Proxy(
      {
        theme: { fg: (_c: string, s: string) => s },
        onTerminalInput: () => () => {},
      },
      {
        get(target, prop: string) {
          if (prop in target) return (target as any)[prop];
          return (...args: unknown[]) => {
            uiCalls.push({ method: prop, args });
          };
        },
      },
    );
    return {
      hasUI,
      mode: "tui",
      cwd: tmpHome,
      model: undefined,
      sessionManager: { getBranch: () => [], getEntries: () => [] },
      getContextUsage: () => undefined,
      ui,
    } as any;
  }

  return {
    pi,
    handlers,
    commands,
    uiCalls,
    makeCtx,
    countHandler(event: string) {
      return handlers.get(event)?.length ?? 0;
    },
    async emit(event: string, payload: any = { type: event }, ctx = makeCtx()) {
      const results = [];
      for (const fn of handlers.get(event) ?? []) {
        results.push(await fn(payload, ctx));
      }
      return results;
    },
    clearUiCalls() {
      uiCalls.length = 0;
    },
    resetSessionState() {
      // keep global runtime singleton state clean between test cases
      const rt = getStatusRuntime();
      rt.owners.clear();
      rt.lifecycleBound = false;
      rt.state = (rt.state.constructor === Object ? rt.state : rt.state);
    },
  };
}

function freshRuntimeOwners() {
  const rt = getStatusRuntime();
  rt.owners.clear();
  rt.lifecycleBound = false;
  rt.headerPi = null;
}

// 1. Full suite alone registers single copies of handlers and statusline command.
{
  freshRuntimeOwners();
  const r = makeMockRunner("full-only");
  fullEntry(r.pi);
  assert.equal(r.commands.size, 1, "full suite registers only /statusline command");
  assert.ok(r.commands.has("statusline"));
  assert.equal(r.countHandler("message_end"), 1, "one message_end handler");
  assert.equal(r.countHandler("session_start"), 6, "footer/working/git/tps/title/header session_start handlers");
  assert.equal(r.countHandler("session_shutdown"), 7); // 6 features + 1 lifecycle reset

  const ctx = r.makeCtx(true);
  await r.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  const setFooter = r.uiCalls.filter((c) => c.method === "setFooter");
  const setWidget = r.uiCalls.filter((c) => c.method === "setWidget");
  const setTitle = r.uiCalls.filter((c) => c.method === "setTitle");
  assert.equal(setFooter.length, 1, "full suite installs footer slots");
  assert.equal(setWidget.length, 1, "full suite installs header widget");
  assert.ok(setTitle.length >= 1, "full suite sets title");

  await r.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
}

// 2. Full suite + all parts together dedupes every feature (no double handlers/commands).
{
  freshRuntimeOwners();
  const r = makeMockRunner("suite-plus-parts");
  fullEntry(r.pi);
  headerPart(r.pi);
  tpsPart(r.pi);
  titlePart(r.pi);
  statuslinePart(r.pi);

  assert.equal(r.commands.size, 1, "statusline command registered once");
  assert.equal(r.countHandler("message_end"), 1, "turn_metrics engine attached once");

  // turn_metrics emitted exactly once on assistant message_end
  let metricsCount = 0;
  r.pi.events.on("pi.timing:turn_metrics", () => { metricsCount += 1; });
  await r.emit("turn_start", { type: "turn_start" });
  await r.emit("message_end", {
    type: "message_end",
    message: { role: "assistant", content: [], usage: { input: 10, output: 10 }, stopReason: "stop" },
  });
  assert.equal(metricsCount, 1, "turn_metrics emitted once even with suite + parts loaded");

  const ctx = r.makeCtx(true);
  r.clearUiCalls();
  await r.emit("session_start", { type: "session_start", reason: "new" }, ctx);
  assert.equal(r.uiCalls.filter((c) => c.method === "setFooter").length, 1);
  assert.equal(r.uiCalls.filter((c) => c.method === "setWidget").length, 1);

  // Pi replaces the extension runtime on session replacement (/new, /resume,
  // /fork) and /reload: it emits session_shutdown on the old runner, runs
  // factories again on a fresh runner, then emits session_start on the new one.
  // Host UI resets footer/header in between, so the new runner must reinstall them.
  for (const reason of ["new", "resume", "fork", "reload"] as const) {
    await r.emit("session_shutdown", { type: "session_shutdown", reason }, ctx);
    const replacement = makeMockRunner(`after-${reason}`);
    fullEntry(replacement.pi);
    titlePart(replacement.pi);
    assert.equal(replacement.countHandler("message_end"), 1, `handlers rebind once on new runner after ${reason}`);
    assert.equal(replacement.commands.size, 1, `/statusline registered once after ${reason}`);
    replacement.clearUiCalls();
    await replacement.emit("session_start", { type: "session_start", reason }, replacement.makeCtx(true));
    assert.equal(replacement.uiCalls.filter((c) => c.method === "setFooter").length, 1, `footer slots reinstalled after ${reason}`);
    assert.equal(replacement.uiCalls.filter((c) => c.method === "setWidget").length, 1, `header widget reinstalled after ${reason}`);
    await replacement.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  }

  // Also reload clears owners so a fresh runner's factories bind on the new runner.
  await r.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
  const next = makeMockRunner("after-reload");
  fullEntry(next.pi);
  titlePart(next.pi);
  assert.equal(next.countHandler("message_end"), 1, "handlers rebind on new runner after /reload");
  assert.equal(next.commands.size, 1);
  // Old runner's handlers were left behind on old runner object only (pi clears runner), so we assert new runner works:
  let reloadedMetrics = 0;
  next.pi.events.on("pi.timing:turn_metrics", () => { reloadedMetrics += 1; });
  await next.emit("turn_start", { type: "turn_start" });
  await next.emit("message_end", {
    type: "message_end",
    message: { role: "assistant", content: [], usage: { input: 10, output: 10 }, stopReason: "stop" },
  });
  assert.equal(reloadedMetrics, 1);
  await next.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
}

// 3. parts/title alone: touches title only, never footer or widget, no slash commands.
{
  freshRuntimeOwners();
  const r = makeMockRunner("title-only");
  titlePart(r.pi);
  assert.equal(r.commands.size, 0);
  const ctx = r.makeCtx(true);
  await r.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await r.emit("agent_start", { type: "agent_start" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 130));
  await r.emit("agent_end", { type: "agent_end", messages: [] }, ctx);
  assert.equal(r.uiCalls.filter((c) => c.method === "setFooter").length, 0, "title part never touches footer");
  assert.equal(r.uiCalls.filter((c) => c.method === "setWidget").length, 0, "title part never adds header widget");
  assert.ok(r.uiCalls.filter((c) => c.method === "setTitle").length >= 2, "title part updates title");
  await r.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
}

// 4. parts/header alone: renders header + /statusline, leaves built-in footer and title untouched.
{
  freshRuntimeOwners();
  const r = makeMockRunner("header-only");
  headerPart(r.pi);
  assert.equal(r.commands.has("statusline"), true, "header part includes /statusline");
  const ctx = r.makeCtx(true);
  await r.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
  await r.emit("model_select", { type: "model_select" }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 450)); // allow git refresh / timers
  assert.ok(r.uiCalls.filter((c) => c.method === "setWidget").length >= 1, "header widget installed");
  assert.equal(r.uiCalls.filter((c) => c.method === "setFooter").length, 0, "header part keeps pi's built-in footer");
  assert.equal(r.uiCalls.filter((c) => c.method === "setTitle").length, 0, "header part keeps terminal title");
  await r.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
}

// 5. parts/tps alone: emits turn_metrics, zero UI side effects.
{
  freshRuntimeOwners();
  const r = makeMockRunner("tps-only");
  tpsPart(r.pi);
  assert.equal(r.commands.size, 0);
  let metricsCount = 0;
  r.pi.events.on("pi.timing:turn_metrics", () => { metricsCount += 1; });
  await r.emit("turn_start", { type: "turn_start" });
  await r.emit("message_end", {
    type: "message_end",
    message: { role: "assistant", content: [], usage: { input: 10, output: 10 }, stopReason: "stop" },
  });
  assert.equal(metricsCount, 1);
  assert.equal(r.uiCalls.length, 0, "tps part makes zero ui.* calls");
  await r.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
}

// 6. parts/statusline alone: registers /statusline only.
{
  freshRuntimeOwners();
  const r = makeMockRunner("statusline-only");
  statuslinePart(r.pi);
  assert.equal(r.commands.size, 1);
  assert.ok(r.commands.has("statusline"));
  assert.equal(r.countHandler("session_start"), 0);
  await r.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
}

rmSync(tmpHome, { recursive: true, force: true });
console.log("PASS status parts tests");
