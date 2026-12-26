/**
 * Status Runtime — shared state and pluggable feature registrars.
 *
 * The full suite (`status/index.ts`) and the standalone part entries
 * (`status/parts/*.ts`) all compose the feature initializers below.
 *
 * Each feature is registered at most once per extension runner lifetime:
 * `owners` lives on a global singleton and is reset on every session_shutdown.
 * Pi tears down the extension runtime and re-runs extension factories on a
 * fresh runner for "reload" as well as session replacements ("new", "resume",
 * "fork"), while host UI teardown resets the footer and header widgets. Only
 * `quit` does not re-run factories. Clearing `owners` on shutdown lets the new
 * runner's factories bind their handlers without double-registering on one.
 *
 * `pi.events` subscriptions are tracked and disposed by Pi's ExtensionRuntime
 * on reload, and all long-lived timers/watchers are cleaned up on every
 * session_shutdown regardless of reason.
 */

import fs from "node:fs";
import path from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

import {
  loadStatusConfig,
  buildStatusHeader,
} from "./header.ts";
import { registerStatuslineCommand } from "./statusline.ts";
import {
  collectGitStatus,
  resolveGitDir,
  type GitStatus,
} from "./git.ts";
import { TokenSpeedEngine } from "./tps.ts";
import {
  PI_TIMING_EVENTS,
  extractProviderTiming,
  extractRawServerTiming,
  extractRawStreamPieces,
  type TimingAttemptEvent,
  type TimingWaitEndEvent,
  type TimingWaitEvent,
  type TimingWaitReason,
} from "./timing-protocol.ts";
import type { StatusLineConfig } from "./header.ts";
import {
  buildIdleTitle,
  startTitleAnimation,
  stopTitleAnimation,
  updateTitleFrame,
} from "./title.ts";

// ── State ──

interface AppState {
  // Title animation
  titleTimer: ReturnType<typeof setInterval> | null;
  frameIndex: number;
  activeCtx: ExtensionContext | null;

  // Agent lifecycle
  isWorking: boolean;
  isRetrying: boolean;
  /** True between turn_start and the turn's assistant message_end (filters CacheWarmer). */
  awaitingAssistant: boolean;
  workingMessageTimer: ReturnType<typeof setInterval> | null;
  agentStartMs: number | null;

  // Queued messages (steer / followUp) — remaining count shown in the title
  pendingCount: number;

  // Focus / unread marker (title ◉ prefix)
  focusSupported: boolean;
  focused: boolean;
  unread: boolean;
  /** Latest usable ctx for title refreshes from raw-input callbacks (which get no ctx). */
  uiCtx: ExtensionContext | null;
  /** Unsubscribe for the focus-event input listener (re-registered per session). */
  terminalInputUnsub: (() => void) | null;

  // Status header
  gitStatus: GitStatus | null;
  lastAgentDuration: string | null;
  gitRefreshTimer: ReturnType<typeof setTimeout> | null;
  renderDebounceTimer: ReturnType<typeof setTimeout> | null;
  activeTui: TUI | undefined;
  tokenSpeedEngine: TokenSpeedEngine;

  // TTFT live timer
  ttftTimer: ReturnType<typeof setInterval> | null;

  // fs.watch git state
  gitWatcher: fs.FSWatcher | null;
  gitWatchCwd: string | null;
  gitPollTimer: ReturnType<typeof setInterval> | null;

  // Self-event suppression: our own refresh runs git commands that can
  // write .git state (e.g. the index). Those writes fire our watcher and
  // must not schedule another refresh, or the loop never terminates.
  gitRefreshInFlight: boolean;
  lastGitRefreshEndMs: number;

  // Qoder queue row
  queueOwnsRow: boolean;
  queueAnimTimer: ReturnType<typeof setInterval> | null;
  queueAnimFrame: number;
  queueLine: string | null;
  queueReadAt: number;
  queueClaimTouchedAt: number;
}

interface StatusRuntime {
  state: AppState;
  configRef: { current: StatusLineConfig };
  owners: Set<string>;
  lifecycleBound: boolean;
  headerPi: ExtensionAPI | null;
  footerSlotsInstalled: boolean;
}

function createInitialState(): AppState {
  return {
    titleTimer: null,
    frameIndex: 0,
    activeCtx: null,
    isWorking: false,
    isRetrying: false,
    awaitingAssistant: false,
    workingMessageTimer: null,
    agentStartMs: null,
    pendingCount: 0,
    focusSupported: false,
    focused: true, // optimistic default: user is looking
    unread: false,
    uiCtx: null,
    terminalInputUnsub: null,
    gitStatus: null,
    lastAgentDuration: null,
    gitRefreshTimer: null,
    renderDebounceTimer: null,
    activeTui: undefined,
    tokenSpeedEngine: new TokenSpeedEngine(),
    ttftTimer: null,
    gitWatcher: null,
    gitWatchCwd: null,
    gitPollTimer: null,
    gitRefreshInFlight: false,
    lastGitRefreshEndMs: 0,
    queueOwnsRow: false,
    queueAnimTimer: null,
    queueAnimFrame: 0,
    queueLine: null,
    queueReadAt: 0,
    queueClaimTouchedAt: 0,
  };
}

const RUNTIME_SYMBOL = Symbol.for("my-pi.status.runtime.v1");

export function getStatusRuntime(): StatusRuntime {
  const holder = globalThis as Record<symbol, StatusRuntime | undefined>;
  if (!holder[RUNTIME_SYMBOL]) {
    holder[RUNTIME_SYMBOL] = {
      state: createInitialState(),
      configRef: { current: loadStatusConfig() },
      owners: new Set(),
      lifecycleBound: false,
      headerPi: null,
      footerSlotsInstalled: false,
    };
  }
  return holder[RUNTIME_SYMBOL]!;
}

function bindRuntimeLifecycle(pi: ExtensionAPI, rt: StatusRuntime): void {
  if (rt.lifecycleBound) return;
  rt.lifecycleBound = true;
  pi.on("session_shutdown", () => {
    // Factories re-run on a fresh runner after reload and session replacement
    // (new/resume/fork); allow features to bind on that new runner.
    // Clean up state synchronously here so late async handlers never see stale flags.
    const { state } = rt;
    state.isWorking = false;
    state.isRetrying = false;
    state.awaitingAssistant = false;
    state.uiCtx = null;
    state.activeCtx = null;
    rt.owners.clear();
    rt.lifecycleBound = false;
  });
}

function claimFeature(pi: ExtensionAPI, rt: StatusRuntime, name: string): boolean {
  bindRuntimeLifecycle(pi, rt);
  if (rt.owners.has(name)) return false;
  rt.owners.add(name);
  return true;
}

// ── Footer slot host ────────────────────────────────────────────────────────

const FOOTER_SLOT_SEPARATOR = " · ";

function footerSlotFilter(config: StatusLineConfig | undefined): (key: string) => boolean {
  const slots = (config as { footerSlots?: { hide?: string[]; only?: string[] } } | undefined)?.footerSlots;
  const only = slots?.only?.length ? new Set(slots.only) : null;
  const hide = new Set(slots?.hide ?? []);
  return (key: string) => (only ? only.has(key) : !hide.has(key));
}

function installFooterSlots(ctx: ExtensionContext, allow: (key: string) => boolean): void {
  ctx.ui.setFooter((_tui, theme: Theme, footerData) => ({
    invalidate: () => {},
    render(width: number): string[] {
      const parts: string[] = [];
      for (const [key, text] of footerData.getExtensionStatuses()) {
        if (!text || !allow(key)) continue;
        parts.push(text);
      }
      if (parts.length === 0) return [];
      return [truncateToWidth(parts.join(theme.fg("dim", FOOTER_SLOT_SEPARATOR)), width)];
    },
  }));
}

export function ensureFooterSlotsFeature(pi: ExtensionAPI): void {
  const rt = getStatusRuntime();
  if (!claimFeature(pi, rt, "footerSlots")) return;
  rt.footerSlotsInstalled = true;

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    rt.footerSlotsInstalled = true;
    installFooterSlots(ctx, footerSlotFilter(rt.configRef.current));
  });

  pi.on("session_shutdown", () => {
    rt.footerSlotsInstalled = false;
  });
}

// ── Helpers: Qoder queue row & working duration ──

const GIT_SELF_EVENT_GRACE_MS = 1_000;

function formatDuration(ms: number, prefix: string): string {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${prefix} ${[h > 0 && `${h}h`, m > 0 && `${m}m`, `${s}s`].filter(Boolean).join(" ")}`;
}

const QUEUE_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const QUEUE_FILE_FRESH_MS = 5_000;
const QUEUE_READ_THROTTLE_MS = 250;
const QUEUE_CLAIM_THROTTLE_MS = 250;

function agentDir(): string {
  return process.env.PI_AGENT_DIR ?? getAgentDir();
}

function queueStatePath(): string {
  return path.join(agentDir(), `qoder-queue-${process.pid}.json`);
}

function queueClaimPath(): string {
  return path.join(agentDir(), `qoder-queue-${process.pid}.claim`);
}

function readQueueLine(state: AppState): string | null {
  const now = Date.now();
  if (state.queueLine !== null && now - state.queueReadAt < QUEUE_READ_THROTTLE_MS) return state.queueLine;
  state.queueReadAt = now;
  try {
    const parsed = JSON.parse(fs.readFileSync(queueStatePath(), "utf8")) as { line?: unknown; ts?: unknown };
    const line = typeof parsed.line === "string" ? parsed.line : "";
    const ts = typeof parsed.ts === "number" ? parsed.ts : 0;
    state.queueLine = line && now - ts < QUEUE_FILE_FRESH_MS ? line : null;
  } catch {
    state.queueLine = null;
  }
  return state.queueLine;
}

function touchQueueClaim(state: AppState): void {
  const now = Date.now();
  if (now - state.queueClaimTouchedAt < QUEUE_CLAIM_THROTTLE_MS) return;
  state.queueClaimTouchedAt = now;
  try {
    fs.writeFileSync(queueClaimPath(), String(now));
  } catch {}
}

function releaseQueueClaim(state: AppState): void {
  state.queueClaimTouchedAt = 0;
  try {
    fs.rmSync(queueClaimPath(), { force: true });
  } catch {}
}

function stopQueueAnimTimer(state: AppState): void {
  if (state.queueAnimTimer) {
    clearInterval(state.queueAnimTimer);
    state.queueAnimTimer = null;
  }
}

function releaseQueueRow(ctx: ExtensionContext, state: AppState): void {
  if (!state.queueOwnsRow) return;
  state.queueOwnsRow = false;
  stopQueueAnimTimer(state);
  releaseQueueClaim(state);
  try {
    if (state.isWorking && !state.isRetrying) ctx.ui.setWorkingVisible(true);
  } catch {}
}

function syncQueueOwnership(ctx: ExtensionContext, state: AppState): void {
  const queued = state.isWorking && readQueueLine(state) !== null;
  if (queued && !state.queueOwnsRow) {
    state.queueOwnsRow = true;
    touchQueueClaim(state);
    try {
      ctx.ui.setWorkingVisible(false);
    } catch {}
    if (!state.queueAnimTimer) {
      state.queueAnimTimer = setInterval(() => {
        state.queueAnimFrame = (state.queueAnimFrame + 1) % QUEUE_SPINNER_FRAMES.length;
        state.activeTui?.requestRender();
      }, 120);
    }
  } else if (!queued && state.queueOwnsRow) {
    releaseQueueRow(ctx, state);
  }
  if (state.queueOwnsRow) touchQueueClaim(state);
}

function startWorkingMessage(ctx: ExtensionContext, state: AppState) {
  if (state.workingMessageTimer) return;
  state.agentStartMs = Date.now();
  ctx.ui.setWorkingMessage(formatDuration(0, "Working for"));
  state.workingMessageTimer = setInterval(() => {
    if (state.agentStartMs === null) return;
    ctx.ui.setWorkingMessage(formatDuration(Date.now() - state.agentStartMs, "Working for"));
    syncQueueOwnership(ctx, state);
  }, 1_000);
}

function stopWorkingMessage(ctx: ExtensionContext, state: AppState) {
  if (state.workingMessageTimer) { clearInterval(state.workingMessageTimer); state.workingMessageTimer = null; }
  state.agentStartMs = null;
  releaseQueueRow(ctx, state);
  ctx.ui.setWorkingMessage();
}

function endsWithError(messages: Array<{ role?: string; stopReason?: string }>): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") return m.stopReason === "error";
  }
  return false;
}

function finishWorking(ctx: ExtensionContext, state: AppState) {
  if (state.workingMessageTimer) {
    clearInterval(state.workingMessageTimer);
    state.workingMessageTimer = null;
  }
  const elapsedMs = state.agentStartMs !== null ? Date.now() - state.agentStartMs : null;
  state.agentStartMs = null;
  releaseQueueRow(ctx, state);

  if (elapsedMs !== null) {
    const total = Math.round(elapsedMs / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    state.lastAgentDuration = [h > 0 && `${h}h`, m > 0 && `${m}m`, `${s}s`].filter(Boolean).join(" ");
  } else {
    ctx.ui.setWorkingMessage();
    ctx.ui.setWorkingVisible(false);
  }
}

// ── Working message / duration / queue row feature ──

export function ensureWorkingFeature(pi: ExtensionAPI): void {
  const rt = getStatusRuntime();
  if (!claimFeature(pi, rt, "working")) return;
  const state = rt.state;

  pi.on("session_start", () => {
    state.isRetrying = false;
    state.lastAgentDuration = null;
  });

  pi.on("session_shutdown", (_event, ctx) => {
    stopWorkingMessage(ctx, state);
    if (ctx.hasUI) {
      try {
        ctx.ui.setWorkingMessage();
        ctx.ui.setWorkingVisible(false);
        ctx.ui.setWorkingIndicator();
      } catch {}
    }
    stopQueueAnimTimer(state);
    releaseQueueClaim(state);
    state.queueOwnsRow = false;
    state.queueLine = null;
    state.isWorking = false;
    state.isRetrying = false;
    state.lastAgentDuration = null;
  });

  pi.on("agent_start", async (_event, ctx) => {
    const wasAlreadyWorking = state.isWorking;
    const isRetryRecovery = state.isRetrying;
    state.isRetrying = false;
    state.isWorking = true;
    state.lastAgentDuration = null;
    state.uiCtx = ctx;
    state.queueLine = null;
    state.queueReadAt = 0;
    if (ctx.hasUI) {
      try {
        ctx.ui.setWorkingVisible(true);
      } catch {}
    }
    if (ctx.hasUI && !wasAlreadyWorking && !isRetryRecovery) {
      startWorkingMessage(ctx, state);
    }
  });

  pi.on("agent_end", async (event, ctx) => {
    state.isWorking = false;
    if (endsWithError(event.messages)) {
      state.isRetrying = true;
      return;
    }
    if (ctx.hasUI) finishWorking(ctx, state);
    notifyHeaderChange(rt, ctx, true);
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (!state.isRetrying) return;
    state.isRetrying = false;
    if (ctx.hasUI) finishWorking(ctx, state);
    notifyHeaderChange(rt, ctx, true);
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (state.isWorking && !state.queueOwnsRow && ctx.hasUI) {
      try {
        ctx.ui.setWorkingVisible(true);
      } catch {}
    }
  });

  pi.on("tool_execution_start", async (_event, ctx) => {
    if (state.isWorking && state.agentStartMs !== null && ctx.hasUI) {
      ctx.ui.setWorkingMessage(formatDuration(Date.now() - state.agentStartMs, "Working for"));
    }
  });
}

// ── Git status tracking feature ──

export function ensureGitFeature(pi: ExtensionAPI): void {
  const rt = getStatusRuntime();
  if (!claimFeature(pi, rt, "git")) return;
  const state = rt.state;

  const doRefreshGit = async (cwd: string) => {
    state.gitRefreshInFlight = true;
    try {
      state.gitStatus = await collectGitStatus(cwd, pi.exec.bind(pi));
      state.activeTui?.requestRender();
    } finally {
      state.gitRefreshInFlight = false;
      state.lastGitRefreshEndMs = Date.now();
    }
  };

  const scheduleGitRefresh = (cwd: string) => {
    if (state.gitRefreshTimer) clearTimeout(state.gitRefreshTimer);
    state.gitRefreshTimer = setTimeout(() => void doRefreshGit(cwd), 300);
  };

  const stopGitWatcher = () => {
    if (state.gitWatcher) {
      const refsWatcher = (state.gitWatcher as any)._refsWatcher as fs.FSWatcher | null;
      if (refsWatcher) refsWatcher.close();
      state.gitWatcher.close();
      state.gitWatcher = null;
    }
    if (state.gitPollTimer) {
      clearInterval(state.gitPollTimer);
      state.gitPollTimer = null;
    }
    state.gitWatchCwd = null;
  };

  const startGitPolling = (cwd: string) => {
    if (state.gitPollTimer) return;
    state.gitPollTimer = setInterval(() => {
      if (state.gitWatchCwd !== cwd) {
        if (state.gitPollTimer) {
          clearInterval(state.gitPollTimer);
          state.gitPollTimer = null;
        }
        return;
      }
      void doRefreshGit(cwd);
    }, 15_000);
  };

  const startGitWatcher = async (cwd: string) => {
    stopGitWatcher();

    const gitDir = await resolveGitDir(cwd, pi.exec.bind(pi));
    if (!gitDir) return;

    state.gitWatchCwd = cwd;

    const onChange = () => {
      if (state.gitRefreshInFlight) return;
      if (Date.now() - state.lastGitRefreshEndMs < GIT_SELF_EVENT_GRACE_MS) return;
      scheduleGitRefresh(cwd);
    };

    const onError = (err: Error) => {
      console.error("[status] git fs.watch error:", err.message);
      startGitPolling(cwd);
    };

    try {
      const watcher = fs.watch(gitDir, { recursive: false }, onChange);
      watcher.on("error", onError);

      let refsWatcher: fs.FSWatcher | null = null;
      try {
        if (fs.existsSync(path.join(gitDir, "refs"))) {
          refsWatcher = fs.watch(path.join(gitDir, "refs"), { recursive: true }, onChange);
          refsWatcher.on("error", () => {});
        }
      } catch { /* refs may not exist in bare repos */ }

      state.gitWatcher = watcher;
      (watcher as any)._refsWatcher = refsWatcher;

      startGitPolling(cwd);
    } catch (err) {
      console.error("[status] Failed to start git fs.watch, falling back to polling:", (err as Error).message);
      startGitPolling(cwd);
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    void doRefreshGit(ctx.cwd);
    void startGitWatcher(ctx.cwd);
  });

  pi.on("session_shutdown", () => {
    stopGitWatcher();
    if (state.gitRefreshTimer) {
      clearTimeout(state.gitRefreshTimer);
      state.gitRefreshTimer = null;
    }
  });

  pi.on("agent_end", async (event, ctx) => {
    if (!endsWithError(event.messages)) scheduleGitRefresh(ctx.cwd);
  });
}

// ── Token speed / TTFT engine feature ──

function stopTtftTimer(rt: StatusRuntime) {
  if (rt.state.ttftTimer) {
    clearInterval(rt.state.ttftTimer);
    rt.state.ttftTimer = null;
  }
}

function ensureTtftTimer(rt: StatusRuntime) {
  // Live TTFT ticking repaints the header widget; skip when no header is active.
  if (!rt.owners.has("header")) return;
  if (rt.state.ttftTimer) return;
  rt.state.ttftTimer = setInterval(() => {
    rt.state.activeTui?.requestRender();
  }, 250);
}

export function ensureTpsFeature(pi: ExtensionAPI): void {
  const rt = getStatusRuntime();
  if (!claimFeature(pi, rt, "tps")) return;
  const state = rt.state;

  const VALID_WAIT_REASONS = new Set<TimingWaitReason>(["queue", "ratelimit", "retry", "auth", "lock"]);
  const timingAt = (raw: unknown): number => {
    const at = (raw as { at?: unknown } | undefined)?.at;
    return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : performance.now();
  };

  pi.events.on(PI_TIMING_EVENTS.WAIT_START, (raw) => {
    if (!state.awaitingAssistant) return;
    const ev = raw as Partial<TimingWaitEvent> | undefined;
    const reason: TimingWaitReason = ev?.reason && VALID_WAIT_REASONS.has(ev.reason) ? ev.reason : "queue";
    state.tokenSpeedEngine.pauseForWait(reason, timingAt(ev));
    stopTtftTimer(rt);
    state.activeTui?.requestRender();
  });

  pi.events.on(PI_TIMING_EVENTS.WAIT_END, (raw) => {
    if (!state.awaitingAssistant) return;
    const ev = raw as Partial<TimingWaitEndEvent> | undefined;
    state.tokenSpeedEngine.resumeFromWait(timingAt(ev));
    state.activeTui?.requestRender();
  });

  pi.events.on(PI_TIMING_EVENTS.ATTEMPT_START, (raw) => {
    if (!state.awaitingAssistant) return;
    const ev = raw as Partial<TimingAttemptEvent> | undefined;
    state.tokenSpeedEngine.beginAttempt(timingAt(ev));
    ensureTtftTimer(rt);
    state.activeTui?.requestRender();
  });

  pi.on("session_start", () => {
    state.awaitingAssistant = false;
  });

  pi.on("session_shutdown", () => {
    state.awaitingAssistant = false;
    stopTtftTimer(rt);
    state.tokenSpeedEngine.stop();
  });

  pi.on("turn_start", async () => {
    state.awaitingAssistant = true;
    state.tokenSpeedEngine.beginRequest();
    ensureTtftTimer(rt);
  });

  pi.on("agent_end", async () => {
    state.awaitingAssistant = false;
    state.tokenSpeedEngine.cancelWaiting();
    stopTtftTimer(rt);
  });

  pi.on("before_provider_request", async () => {
    if (!state.awaitingAssistant || state.tokenSpeedEngine.hasFirstContent) return;
    state.tokenSpeedEngine.beginRequest();
    ensureTtftTimer(rt);
  });

  pi.on("after_provider_response", async (event) => {
    if (!state.awaitingAssistant) return;
    state.tokenSpeedEngine.recordHttpResponse(event.status);
  });

  pi.on("provider_stream_event", async (event) => {
    if (!state.awaitingAssistant) return;
    const at = performance.now();
    const serverTiming = extractRawServerTiming(event.data);
    if (serverTiming) {
      state.tokenSpeedEngine.recordServerTiming(serverTiming);
    }
    const pieces = extractRawStreamPieces(event.api, event.data);
    for (const piece of pieces) {
      state.tokenSpeedEngine.recordWireChunk(piece.kind, piece.text, at);
    }
    if (state.tokenSpeedEngine.hasFirstContent) stopTtftTimer(rt);
  });

  pi.on("message_start", async (event) => {
    if (event.message?.role === "assistant") {
      state.awaitingAssistant = true;
      state.tokenSpeedEngine.start((event.message as { timestamp?: number }).timestamp);
      if (!state.tokenSpeedEngine.isPausedForWait && !state.tokenSpeedEngine.hasFirstContent) {
        ensureTtftTimer(rt);
      }
    }
  });

  const contentText = (partial: unknown, contentIndex: number, kind: "text" | "thinking" | "toolcall"): string => {
    const block = (partial as { content?: unknown[] } | undefined)?.content?.[contentIndex] as
      | { text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown }
      | undefined;
    if (!block) return "";
    if (kind === "text") return typeof block.text === "string" ? block.text : "";
    if (kind === "thinking") return typeof block.thinking === "string" ? block.thinking : "";
    return toolCallText(block);
  };

  const toolCallText = (toolCall: unknown): string => {
    if (!toolCall || typeof toolCall !== "object") return "";
    const call = toolCall as { name?: unknown; arguments?: unknown };
    const name = typeof call.name === "string" ? call.name : "";
    let args = "";
    try {
      const rawArgs = call.arguments;
      if (rawArgs && typeof rawArgs === "object" && Object.keys(rawArgs as Record<string, unknown>).length > 0) {
        args = JSON.stringify(rawArgs);
      }
    } catch {
      args = "";
    }
    return name + args;
  };

  pi.on("message_update", async (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const ev = (event as any).assistantMessageEvent;
    if (!ev || typeof ev !== "object") return;

    switch (ev.type) {
      case "text_start":
        state.tokenSpeedEngine.recordBlockStart("text", ev.contentIndex, contentText(ev.partial, ev.contentIndex, "text"));
        break;
      case "text_delta":
        state.tokenSpeedEngine.recordBlockDelta("text", ev.contentIndex, typeof ev.delta === "string" ? ev.delta : "");
        break;
      case "text_end":
        state.tokenSpeedEngine.recordBlockEnd("text", ev.contentIndex, typeof ev.content === "string" ? ev.content : "");
        break;
      case "thinking_start":
        state.tokenSpeedEngine.recordBlockStart("thinking", ev.contentIndex, contentText(ev.partial, ev.contentIndex, "thinking"));
        break;
      case "thinking_delta":
        state.tokenSpeedEngine.recordBlockDelta("thinking", ev.contentIndex, typeof ev.delta === "string" ? ev.delta : "");
        break;
      case "thinking_end":
        state.tokenSpeedEngine.recordBlockEnd("thinking", ev.contentIndex, typeof ev.content === "string" ? ev.content : "");
        break;
      case "toolcall_start":
        state.tokenSpeedEngine.recordBlockStart("toolcall", ev.contentIndex, contentText(ev.partial, ev.contentIndex, "toolcall"));
        break;
      case "toolcall_delta":
        state.tokenSpeedEngine.recordBlockDelta("toolcall", ev.contentIndex, typeof ev.delta === "string" ? ev.delta : "");
        break;
      case "toolcall_end":
        state.tokenSpeedEngine.recordBlockEnd(
          "toolcall",
          ev.contentIndex,
          toolCallText(ev.toolCall ?? (ev.partial as { content?: unknown[] } | undefined)?.content?.[ev.contentIndex]),
        );
        break;
    }

    if (state.tokenSpeedEngine.hasFirstContent) stopTtftTimer(rt);
    notifyHeaderChange(rt, ctx, false);
  });

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant") return;
    state.awaitingAssistant = false;
    stopTtftTimer(rt);
    state.tokenSpeedEngine.finish(
      event.message.usage,
      extractProviderTiming(event.message),
      (event.message as { durationMs?: number }).durationMs,
    );
    try {
      const msg = event.message as { provider?: string; model?: string };
      pi.events.emit(
        PI_TIMING_EVENTS.TURN_METRICS,
        state.tokenSpeedEngine.toTurnMetrics({ provider: msg.provider, model: msg.model }),
      );
    } catch {
      /* never break status rendering over event-bus listeners */
    }
    notifyHeaderChange(rt, ctx, true);
  });
}

// ── Terminal title feature ──

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const FOCUS_RE = /\x1b\[[IO]/g;

function showUnread(state: AppState): boolean {
  return state.focusSupported && state.unread;
}

function markUnreadIfUnfocused(state: AppState): void {
  if (state.focusSupported && !state.focused) state.unread = true;
}

function reconcilePendingCount(ctx: ExtensionContext, state: AppState): void {
  let pending = false;
  try { pending = ctx.hasPendingMessages(); } catch { return; }
  if (pending) {
    if (state.pendingCount <= 0) state.pendingCount = 1;
  } else {
    state.pendingCount = 0;
  }
}

export function ensureTitleFeature(pi: ExtensionAPI): void {
  const rt = getStatusRuntime();
  if (!claimFeature(pi, rt, "title")) return;
  const state = rt.state;

  const refreshTitleAfterFocus = () => {
    if (!state.uiCtx) return;
    if (state.isWorking) {
      updateTitleFrame(pi, state.uiCtx, state, state.pendingCount, showUnread(state));
    } else {
      state.uiCtx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
    }
  };

  const handleFocusInput = (data: string): { data?: string; consume?: boolean } | undefined => {
    const hasIn = data.includes(FOCUS_IN);
    const hasOut = data.includes(FOCUS_OUT);
    if (!hasIn && !hasOut) return;
    if (hasIn) {
      state.focusSupported = true;
      state.focused = true;
      state.unread = false;
    }
    if (hasOut) {
      state.focusSupported = true;
      state.focused = false;
    }
    refreshTitleAfterFocus();
    const rest = data.replace(FOCUS_RE, "");
    return rest.length > 0 ? { data: rest } : { consume: true };
  };

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    state.uiCtx = ctx;
    state.terminalInputUnsub?.();
    state.terminalInputUnsub = ctx.ui.onTerminalInput((data) => handleFocusInput(data));
    ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
  });

  pi.on("session_shutdown", (_event, ctx) => {
    stopTitleAnimation(ctx, state);
    state.terminalInputUnsub?.();
    state.terminalInputUnsub = null;
    state.uiCtx = null;
  });

  pi.on("agent_start", async (_event, ctx) => {
    state.isWorking = true;
    state.uiCtx = ctx;
    if (!ctx.hasUI) return;
    startTitleAnimation(pi, ctx, state, () => {
      if (state.activeCtx) reconcilePendingCount(state.activeCtx, state);
      return { pending: state.pendingCount, unread: showUnread(state) };
    });
  });

  pi.on("agent_end", async (_event, ctx) => {
    state.isWorking = false;
    if (!ctx.hasUI) return;
    stopTitleAnimation(ctx, state);
    markUnreadIfUnfocused(state);
    ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (state.isWorking && ctx.hasUI) {
      updateTitleFrame(pi, ctx, state, state.pendingCount, showUnread(state));
    }
  });

  pi.on("input", async (event, ctx) => {
    if (!event.streamingBehavior) return;
    state.pendingCount += 1;
    markUnreadIfUnfocused(state);
    if (!state.isWorking && ctx.hasUI) ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
  });

  pi.on("message_start", async (event, ctx) => {
    if (event.message?.role !== "user") return;
    let hasPending = true;
    try { hasPending = ctx.hasPendingMessages(); } catch { /* session boundary */ }
    if (hasPending) {
      if (state.pendingCount > 0) state.pendingCount -= 1;
    } else {
      state.pendingCount = 0;
    }
    if (!state.isWorking && ctx.hasUI) ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
  });

  pi.on("tool_execution_start", async (_event, ctx) => {
    if (state.isWorking && state.titleTimer && ctx.hasUI) {
      updateTitleFrame(pi, ctx, state, state.pendingCount, showUnread(state));
    }
  });

  pi.on("tool_execution_end", async (_event, ctx) => {
    if (state.isWorking && state.titleTimer && ctx.hasUI) {
      updateTitleFrame(pi, ctx, state, state.pendingCount, showUnread(state));
    }
  });

  pi.on("model_select", async (_event, ctx) => {
    if (!state.isWorking && ctx.hasUI) ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
  });
}

// ── Status header widget & /statusline feature ──

function createWidgetFactory(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: AppState,
  config: StatusLineConfig,
) {
  return (tui: TUI, theme: Theme) => {
    state.activeTui = tui;

    return {
      render: (width: number) => {
        const lines: string[] = [];
        syncQueueOwnership(ctx, state);
        if (state.queueOwnsRow && state.isWorking) {
          const queueLine = readQueueLine(state);
          if (queueLine) lines.push(truncateToWidth(queueLine, width));
          if (state.agentStartMs !== null) {
            const spinner = QUEUE_SPINNER_FRAMES[state.queueAnimFrame] ?? "⠹";
            const text = formatDuration(Date.now() - state.agentStartMs, "Working for");
            lines.push(truncateToWidth(`${theme.fg("accent", spinner)} ${theme.fg("muted", text)}`, width));
          }
        }
        if (state.lastAgentDuration) {
          const text = `Worked for ${state.lastAgentDuration}`;
          const plainLeft = `─ ${text} ─`;
          const fillerCount = width - 2 - visibleWidth(plainLeft);
          lines.push(` ${theme.fg("dim", "─")} ${theme.fg("dim", text)} ${theme.fg("dim", "─")}${fillerCount > 0 ? theme.fg("dim", "─".repeat(fillerCount)) : ""} `);
          lines.push("");
        }
        const statusLines = buildStatusHeader(pi, ctx, {
          gitStatus: state.gitStatus,
          tokenSpeedEngine: state.tokenSpeedEngine,
        }, config, theme, width);
        for (const l of statusLines) {
          lines.push(truncateToWidth(l, width, theme.fg("dim", "...")));
        }
        return lines;
      },
      invalidate: () => {},
      dispose: () => {},
    };
  };
}

function updateWidget(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: AppState,
  config: StatusLineConfig,
) {
  ctx.ui.setWidget("status-header", createWidgetFactory(pi, ctx, state, config), {
    placement: "aboveEditor",
  });
}

function notifyHeaderChange(rt: StatusRuntime, ctx: ExtensionContext, immediate: boolean): void {
  if (!rt.owners.has("header")) return;
  const state = rt.state;
  if (!immediate) {
    if (state.renderDebounceTimer) clearTimeout(state.renderDebounceTimer);
    state.renderDebounceTimer = setTimeout(() => {
      if (!rt.owners.has("header")) return;
      updateWidgetForCtx(rt, ctx);
      state.activeTui?.requestRender();
    }, 150);
    return;
  }
  updateWidgetForCtx(rt, ctx);
  state.activeTui?.requestRender();
}

function updateWidgetForCtx(rt: StatusRuntime, ctx: ExtensionContext): void {
  if (!rt.headerPi) return;
  updateWidget(rt.headerPi, ctx, rt.state, rt.configRef.current);
}

export function ensureHeaderWidgetFeature(pi: ExtensionAPI): void {
  const rt = getStatusRuntime();
  if (!claimFeature(pi, rt, "header")) return;
  rt.headerPi = pi;
  const state = rt.state;

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    updateWidget(pi, ctx, state, rt.configRef.current);
  });

  pi.on("session_shutdown", () => {
    if (state.renderDebounceTimer) {
      clearTimeout(state.renderDebounceTimer);
      state.renderDebounceTimer = null;
    }
    state.activeTui = undefined;
  });

  pi.on("model_select", async (_event, ctx) => {
    notifyHeaderChange(rt, ctx, true);
  });

  pi.on("thinking_level_select", async (_event, ctx) => {
    notifyHeaderChange(rt, ctx, true);
  });
}

export function ensureStatuslineFeature(pi: ExtensionAPI): void {
  const rt = getStatusRuntime();
  if (!claimFeature(pi, rt, "statusline")) return;

  registerStatuslineCommand(
    pi,
    rt.configRef,
    (ctx) => {
      notifyHeaderChange(rt, ctx, true);
      if (rt.footerSlotsInstalled && ctx.hasUI) {
        installFooterSlots(ctx, footerSlotFilter(rt.configRef.current));
      }
    },
    () => rt.state.activeTui,
  );
}

// ── Composite presets ──

/** Standalone header widget (with its TPS, git, and working timer deps). Keeps pi's built-in footer and title. */
export function setupHeaderPart(pi: ExtensionAPI): void {
  ensureTpsFeature(pi);
  ensureGitFeature(pi);
  ensureWorkingFeature(pi);
  ensureHeaderWidgetFeature(pi);
  ensureStatuslineFeature(pi);
}

/** Full suite — identical to the historical status/index.ts behavior. */
export function setupFullSuite(pi: ExtensionAPI): void {
  ensureTpsFeature(pi);
  ensureGitFeature(pi);
  ensureWorkingFeature(pi);
  ensureTitleFeature(pi);
  ensureHeaderWidgetFeature(pi);
  ensureFooterSlotsFeature(pi);
  ensureStatuslineFeature(pi);
}
