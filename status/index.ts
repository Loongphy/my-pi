/**
 * Status Extension — Main Entry
 *
 * Orchestrates all sub-modules:
 *   - Animated terminal title + working indicator
 *     (includes a ⏎N badge for queued steer/followUp messages)
 *   - Real-time "Working for" message
 *   - Turn duration display
 *   - Status header widget replacing footer (header.ts)
 *   - Passive footer slot host: renders ctx.ui.setStatus() text from other
 *     extensions, staying invisible while nobody has published anything
 *
 * Hides the built-in footer to avoid duplication (see installFooterSlots).
 */

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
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

  // Qoder queue row: while the qoder provider publishes a fresh queue status
  // (handshake file below), we hide pi's working loader and render BOTH the
  // queue line and the elapsed-time line in our own widget, so the queue line
  // sits ABOVE "Working for" (pi renders extension widgets only below its
  // working row, so this is the only way to get that order).
  queueOwnsRow: boolean;
  queueAnimTimer: ReturnType<typeof setInterval> | null;
  queueAnimFrame: number;
  queueLine: string | null;
  queueReadAt: number;
  queueClaimTouchedAt: number;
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

// ── Footer slot host ────────────────────────────────────────────────────────
//
// This extension draws its own status header, so pi's built-in footer is
// suppressed. That also swallowed `ctx.ui.setStatus()` text published by other
// extensions (429-retry, session-workbench, ...), which had nowhere to render.
//
// Instead of an always-empty footer, publish a passive slot area:
//   * render every status other extensions have set via ctx.ui.setStatus()
//   * collapse to zero lines when nobody has published anything
//
// The footer therefore stays invisible by default (unchanged behaviour) and
// only appears when some plugin opts in — no per-plugin configuration needed.
// Ordering follows Map insertion order; set a status to undefined to leave.

const FOOTER_SLOT_SEPARATOR = " · ";

/**
 * Optional allow/deny list for footer slots, read from the statusline config:
 *   { "footerSlots": { "hide": ["session-workbench"], "only": [] } }
 * Leave unset to show everything. `only` (when non-empty) wins over `hide`.
 */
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

// ── Helpers ──

// Grace window after a self-triggered refresh during which watcher events
// are assumed to be fallout from our own git commands and ignored.
const GIT_SELF_EVENT_GRACE_MS = 1_000;

function formatDuration(ms: number, prefix: string): string {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${prefix} ${[h > 0 && `${h}h`, m > 0 && `${m}m`, `${s}s`].filter(Boolean).join(" ")}`;
}

// ── Qoder queue row (rendered ABOVE "Working for") ──
//
// While a request sits in Qoder's model queue, the provider publishes its
// status line to a PID-scoped handshake file (both extensions run in one pi
// process, so the pid scopes the files to this instance and keeps concurrent
// pi processes apart):
//
//   ~/.pi/agent/qoder-queue-<pid>.json   { "line": "...", "ts": <ms> }
//   ~/.pi/agent/qoder-queue-<pid>.claim  our heartbeat while we render the row
//
// While the published line is fresh we hide pi's working loader and render
// BOTH lines in our own widget — queue line first, then the elapsed-time line
// — so the queue status appears above "Working for" instead of fighting over
// pi's single working-message slot. When the queue clears we hand the row back
// to pi (setWorkingVisible(true) recreates the loader with the elapsed message
// our timer kept writing into pi's workingMessage field, so the text is
// seamless). Both transitions happen once per queue episode, never per second.

const QUEUE_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const QUEUE_FILE_FRESH_MS = 5_000; // ignore leftovers from a crashed provider
const QUEUE_READ_THROTTLE_MS = 250;
const QUEUE_CLAIM_THROTTLE_MS = 250;

function agentDir(): string {
  return process.env.PI_AGENT_DIR ?? path.join(homedir(), ".pi", "agent");
}

function queueStatePath(): string {
  return path.join(agentDir(), `qoder-queue-${process.pid}.json`);
}

function queueClaimPath(): string {
  return path.join(agentDir(), `qoder-queue-${process.pid}.claim`);
}

/** Latest published queue line, or null. Memoized so renders stay cheap. */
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

/** Heartbeat: tells the provider we are rendering the row, so it stands down. */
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

/** Stop the 120ms render tick that animates our spinner while we own the row. */
function stopQueueAnimTimer(state: AppState): void {
  if (state.queueAnimTimer) {
    clearInterval(state.queueAnimTimer);
    state.queueAnimTimer = null;
  }
}

/** Hand the working row back to pi (pi recreates the loader if streaming). */
function releaseQueueRow(ctx: ExtensionContext, state: AppState): void {
  if (!state.queueOwnsRow) return;
  state.queueOwnsRow = false;
  stopQueueAnimTimer(state);
  releaseQueueClaim(state);
  // While pi is auto-retrying we leave the row hidden: pi's retry countdown
  // owns it, and the next turn_start / agent_start re-asserts the loader.
  try {
    if (state.isWorking && !state.isRetrying) ctx.ui.setWorkingVisible(true);
  } catch {}
}

/** Enter/exit queue-row ownership from the provider's handshake file. */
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

// ── Queued message count reconciliation ──
//
// pi's extension API only exposes ctx.hasPendingMessages() (boolean) — there
// is no queue count. We maintain pendingCount by event accounting:
//   +1  pi.on("input") with streamingBehavior set. prompt() emits the input
//       event right before queueing, and streamingBehavior is only non-empty
//       when isStreaming, in which case the message *always* gets queued. So
//       +1 is exact.
//   -1  pi.on("message_start") for user messages. Queue consumption splices
//       the message BEFORE broadcasting to extensions, so hasPendingMessages()
//       in the handler reflects the post-consumption state: queue empty →
//       reset to 0; queue non-empty → exactly one was consumed, decrement.
//   ≈   The 100ms working tick reconciles against the boolean to also cover
//       a pre-existing non-empty queue when the extension is hot-reloaded.

function reconcilePendingCount(ctx: ExtensionContext, state: AppState): void {
  let pending = false;
  try { pending = ctx.hasPendingMessages(); } catch { return; }
  if (pending) {
    if (state.pendingCount <= 0) state.pendingCount = 1;
  } else {
    state.pendingCount = 0;
  }
}

// ── Focus / unread marker (title ◉ prefix) ──
//
// The TUI enables xterm focus reporting (CSI ? 1004 h) on the alt screen, so
// terminals that support it push "\x1b[I" (focus in) / "\x1b[O" (focus out)
// to us. Extensions receive those via ctx.ui.onTerminalInput() — raw bytes,
// before any TUI consumption. On that basis we light a plain ◉ when the user
// walked away and something notable happened, and clear it the moment they
// come back:
//   focusSupported — set on the first focus event received; until then the
//                    dot never renders (unsupported terminal / tmux without
//                    focus-events / headless mode are all safe no-ops).
//   focused        — true while focus is in, false while out.
//   unread         — set when a notable event happens while unfocused;
//                    cleared on focus in.

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const FOCUS_RE = /\x1b\[[IO]/g;

/** Whether the unread dot should render right now. */
function showUnread(state: AppState): boolean {
  return state.focusSupported && state.unread;
}

/** Walked-away + notable event ⇒ light the dot. */
function markUnreadIfUnfocused(state: AppState): void {
  if (state.focusSupported && !state.focused) state.unread = true;
}

/**
 * Raw-input listener for xterm focus events. Returns a filtered payload that
 * strips the \x1b[I / \x1b[O sequences so the editor never sees them.
 */
function handleFocusInput(data: string, state: AppState, refresh: () => void): { data?: string; consume?: boolean } | undefined {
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
  refresh();
  const rest = data.replace(FOCUS_RE, "");
  return rest.length > 0 ? { data: rest } : { consume: true };
}

/** Re-render the title after a focus change (raw-input callbacks have no ctx). */
function refreshTitleAfterFocus(pi: ExtensionAPI, state: AppState): void {
  if (!state.uiCtx) return;
  if (state.isWorking) {
    updateTitleFrame(pi, state.uiCtx, state, state.pendingCount, showUnread(state));
  } else {
    state.uiCtx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
  }
}

// ── Working message timer ──
//
// NOTE: We only ever update the working *message* via setWorkingMessage().
// pi owns the working loader lifecycle (created on agent_start, cleared on
// agent_end / compaction / retry). We must NOT call setWorkingVisible(true)
// from a timer or from tool events to "keep the row alive" — see
// startWorkingMessage below for why that freezes the TUI.

function startWorkingMessage(ctx: ExtensionContext, state: AppState) {
  if (state.workingMessageTimer) return;
  state.agentStartMs = Date.now();
  ctx.ui.setWorkingMessage(formatDuration(0, "Working for"));
  state.workingMessageTimer = setInterval(() => {
    if (state.agentStartMs === null) return;
    // Only update the text. setWorkingMessage() updates the loader when pi
    // has one on screen and is a harmless no-op when it does not.
    //
    // The previous implementation called ctx.ui.setWorkingVisible(true) here
    // to "recreate the loader when it's missing". That is not safe: pi's
    // setWorkingVisible(true), while streaming, force-replaces whatever
    // status indicator is currently shown (retry countdown, auto-compaction,
    // branch summary, or a transiently-cleared container) with a brand-new
    // WorkingStatusIndicator. Each replacement constructs a new Loader that
    // starts its own 80ms animation interval and requests a render, and it
    // can leave a working loader alive in states where pi expects it to be
    // cleared. Fired every second (and on every tool_execution_start) this
    // fights pi's indicator state machine and drives a near-continuous
    // render loop. Because every render recomputes the status header — which
    // walks all session entries (sessionUsageSnapshot: once per changed
    // session now, still O(entries), plus getContextUsage()) — the event loop
    // gets pinned on long sessions and the TUI becomes unresponsive ("卡死").
    // Letting pi own the loader
    // and only updating the text removes the conflict entirely.
    ctx.ui.setWorkingMessage(formatDuration(Date.now() - state.agentStartMs, "Working for"));
    // Pick up / drop qoder queue-row ownership on the slow path too (the
    // widget render is the fast path). This also keeps pi's workingMessage
    // field fresh while the loader is hidden, so handing the row back to pi
    // at queue end restores "Working for Xm Ys" without a text jump.
    syncQueueOwnership(ctx, state);
  }, 1_000);
}

function stopWorkingMessage(ctx: ExtensionContext, state: AppState) {
  if (state.workingMessageTimer) { clearInterval(state.workingMessageTimer); state.workingMessageTimer = null; }
  state.agentStartMs = null;
  releaseQueueRow(ctx, state);
  ctx.ui.setWorkingMessage();
}

// ── Retry lifecycle helpers ──
//
// pi does not surface auto_retry_start / auto_retry_end to extensions (those
// AgentSessionEvents drive only the built-in TUI retry countdown). Retries are
// instead detected from agent_end: a run whose last assistant message ends with
// stopReason "error" is normally followed by pi's auto-retry (or a compaction
// continuation), so the working timer is kept alive and the next agent_start
// continues the same counter instead of restarting at 0s. agent_settled closes
// the timer out when no continuation ever starts (max retries hit, aborted
// backoff, non-retryable error).

/** True when the run's last assistant message ended in error. */
function endsWithError(messages: Array<{ role?: string; stopReason?: string }>): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") return m.stopReason === "error";
  }
  return false;
}

/** Stop the working timer and record the total elapsed duration (agent_start → now). */
function finishWorking(ctx: ExtensionContext, state: AppState) {
  if (state.workingMessageTimer) {
    clearInterval(state.workingMessageTimer);
    state.workingMessageTimer = null;
  }
  const elapsedMs = state.agentStartMs !== null ? Date.now() - state.agentStartMs : null;
  state.agentStartMs = null;
  // Hand the queue row back (releaseQueueRow keeps it hidden while pi is
  // auto-retrying; the retry countdown owns the row until the next turn).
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

// ── Widget management ──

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
        // Don't cache by width — state (gitStatus, tokenSpeed, etc.) changes
        // asynchronously and must always re-compute on re-render.
        const lines: string[] = [];
        // Queue-row ownership is driven from here (not just the 1s timer) so a
        // queue episode is picked up within one render frame and the claim
        // heartbeat stays fresh while we own the row.
        syncQueueOwnership(ctx, state);
        if (state.queueOwnsRow && state.isWorking) {
          // Queue line first, then the elapsed-time line - this ordering is
          // the whole point: the queue status sits ABOVE the Working-for row.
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
          const filler = fillerCount > 0 ? theme.fg("dim", "─".repeat(fillerCount)) : "";
          lines.push(` ${theme.fg("dim", "─")} ${theme.fg("dim", text)} ${theme.fg("dim", "─")}${filler} `);
          lines.push(""); // bottom margin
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

// ── Extension entry ──

export default function (pi: ExtensionAPI) {
  const state = createInitialState();
  const configRef = { current: loadStatusConfig() };

  // ── git refresh helpers ──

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

  // ── fs.watch git watcher ──

  /** Start watching .git state files for external changes. */
  const startGitWatcher = async (cwd: string) => {
    stopGitWatcher();

    const gitDir = await resolveGitDir(cwd, pi.exec.bind(pi));
    if (!gitDir) return;

    state.gitWatchCwd = cwd;

    const onChange = () => {
      // Suppress events caused by our own refresh: even with
      // --no-optional-locks on git status, other commands or races can
      // write .git state while we refresh. Ignoring in-flight events and a
      // short grace window afterwards prevents a self-sustaining
      // watch -> refresh -> watch loop.
      if (state.gitRefreshInFlight) return;
      if (Date.now() - state.lastGitRefreshEndMs < GIT_SELF_EVENT_GRACE_MS) return;
      // Debounce: multiple fs events fire for a single git operation
      scheduleGitRefresh(cwd);
    };

    const onError = (err: Error) => {
      console.error("[status] git fs.watch error:", err.message);
      // Fall back to polling if fs.watch fails
      startGitPolling(cwd);
    };

    try {
      // Watch .git/ directory (catches HEAD, index, and ref changes)
      const watcher = fs.watch(gitDir, { recursive: false }, onChange);
      watcher.on("error", onError);

      // Also watch .git/refs/ recursively for branch/tag creation/deletion
      let refsWatcher: fs.FSWatcher | null = null;
      try {
        if (fs.existsSync(path.join(gitDir, "refs"))) {
          refsWatcher = fs.watch(path.join(gitDir, "refs"), { recursive: true }, onChange);
          refsWatcher.on("error", () => {});
        }
      } catch { /* refs may not exist in bare repos */ }

      state.gitWatcher = watcher;
      // Store refsWatcher on the watcher itself for cleanup
      (watcher as any)._refsWatcher = refsWatcher;

      // Also do a periodic poll as a safety net (WSL/Docker fs.watch is unreliable)
      startGitPolling(cwd);
    } catch (err) {
      console.error("[status] Failed to start git fs.watch, falling back to polling:", (err as Error).message);
      startGitPolling(cwd);
    }
  };

  /** Stop the git fs.watcher and polling timer. */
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

  /** Fallback periodic polling for platforms where fs.watch is unreliable (WSL, Docker). */
  const startGitPolling = (cwd: string) => {
    if (state.gitPollTimer) return;
    // Safety net only: fs.watch covers real-time updates. Kept slow (15s)
    // because each poll spawns 4-5 git processes and triggers a full header
    // render, which is expensive on long sessions.
    state.gitPollTimer = setInterval(() => {
      if (state.gitWatchCwd !== cwd) {
        // cwd changed, stop polling
        if (state.gitPollTimer) {
          clearInterval(state.gitPollTimer);
          state.gitPollTimer = null;
        }
        return;
      }
      void doRefreshGit(cwd);
    }, 15_000);
  };

  // ── Widget update helpers ──

  const doUpdateWidget = (ctx: ExtensionContext) => {
    updateWidget(pi, ctx, state, configRef.current);
  };

  const debouncedUpdate = (ctx: ExtensionContext) => {
    if (state.renderDebounceTimer) clearTimeout(state.renderDebounceTimer);
    state.renderDebounceTimer = setTimeout(() => {
      doUpdateWidget(ctx);
      state.activeTui?.requestRender();
    }, 150);
  };

  const immediateUpdate = (ctx: ExtensionContext) => {
    doUpdateWidget(ctx);
    state.activeTui?.requestRender();
  };

  const stopTtftTimer = () => {
    if (state.ttftTimer) {
      clearInterval(state.ttftTimer);
      state.ttftTimer = null;
    }
  };

  const ensureTtftTimer = () => {
    if (state.ttftTimer) return;
    state.ttftTimer = setInterval(() => {
      state.activeTui?.requestRender();
    }, 250);
  };

  // ── Public provider timing EventBus protocol (`pi.timing:*`) ──
  //
  // Providers may emit live lifecycle events on `pi.events` with zero runtime
  // dependency on this extension:
  //   - `pi.timing:wait_start`    pause live TTFT during queue/429/lock waits
  //   - `pi.timing:wait_end`      clear wait state
  //   - `pi.timing:attempt_start` anchor live TTFT to the winning HTTP attempt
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
    stopTtftTimer();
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
    ensureTtftTimer();
    state.activeTui?.requestRender();
  });

  // ── Retry lifecycle — keep timer running across retries ──
  // Retry detection lives in the agent_start / agent_end / agent_settled
  // handlers below (see the helpers above). pi's auto_retry_* events are not
  // bridged to extensions, so listening to them here would be a silent no-op.

  // ── Session lifecycle ──

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;

    // Passive footer slot area: invisible until some plugin publishes a status.
    installFooterSlots(ctx, footerSlotFilter(configRef.current));

    state.isRetrying = false;
    state.awaitingAssistant = false;

    state.lastAgentDuration = null;
    state.pendingCount = 0; // fresh session ⇒ queue is always empty
    state.uiCtx = ctx;

    // Subscribe to xterm focus events (CSI I / CSI O) so the ◉ unread dot can
    // track whether the user is actually looking at this terminal. Re-register
    // per session; the previous subscription is dropped when a new session starts.
    state.terminalInputUnsub?.();
    state.terminalInputUnsub = ctx.ui.onTerminalInput((data) =>
      handleFocusInput(data, state, () => refreshTitleAfterFocus(pi, state)),
    );

    // Use pi's built-in working indicator (accent-colored braille spinner) so
    // the symbol in front of "Working for XXs" matches pi exactly. We
    // intentionally do NOT call setWorkingIndicator() with a custom spinner:
    // overriding it diverges from pi's look and needlessly rebuilds the
    // loader. The elapsed-time text is supplied via setWorkingMessage().
    ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));

    // Initial git refresh + start fs.watch on .git state
    void doRefreshGit(ctx.cwd);
    void startGitWatcher(ctx.cwd);

    // Initial widget
    doUpdateWidget(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    stopTitleAnimation(ctx, state);
    stopWorkingMessage(ctx, state);
    ctx.ui.setWorkingMessage();
    ctx.ui.setWorkingVisible(false);
    ctx.ui.setWorkingIndicator();
    // Restore built-in footer
    ctx.ui.setFooter(undefined);

    // Queue-row teardown: pi rebuilds its widget container on session switch,
    // so drop the claim heartbeat and the ownership state with it.
    stopQueueAnimTimer(state);
    releaseQueueClaim(state);
    state.queueOwnsRow = false;
    state.queueLine = null;

    state.uiCtx = null;
    state.terminalInputUnsub = null;
    state.awaitingAssistant = false;
    stopGitWatcher();
    stopTtftTimer();
    if (state.gitRefreshTimer) { clearTimeout(state.gitRefreshTimer); state.gitRefreshTimer = null; }
    if (state.renderDebounceTimer) { clearTimeout(state.renderDebounceTimer); state.renderDebounceTimer = null; }
    state.tokenSpeedEngine.stop();
    state.activeTui = undefined;
  });

  // ── Agent lifecycle ──

  pi.on("agent_start", async (_event, ctx) => {
    const wasAlreadyWorking = state.isWorking;
    const isRetryRecovery = state.isRetrying;
    state.isRetrying = false;
    state.awaitingAssistant = false; // consume the retry flag
    state.isWorking = true;
    state.lastAgentDuration = null;
    state.uiCtx = ctx;
    // New run: drop any cached queue line (the provider republishes it) and
    // make sure pi's working loader is on screen — after a retry backoff in
    // which we owned the row, pi will not recreate it on its own.
    state.queueLine = null;
    state.queueReadAt = 0;
    try {
      ctx.ui.setWorkingVisible(true);
    } catch {}
    startTitleAnimation(pi, ctx, state, () => {
      // Reconcile the count against the boolean each tick (100ms), then
      // render the freshest remaining count. Covers hot-reload leftovers.
      if (state.activeCtx) reconcilePendingCount(state.activeCtx, state);
      return { pending: state.pendingCount, unread: showUnread(state) };
    });
    // Only reset the timer on fresh starts; retry/continuation attempts keep
    // the same elapsed-time counter running across attempts.
    if (!wasAlreadyWorking && !isRetryRecovery) {
      startWorkingMessage(ctx, state);
    }
  });

  pi.on("agent_end", async (event, ctx) => {
    state.isWorking = false;
    state.awaitingAssistant = false;
    // A provider request that failed before producing an assistant message
    // leaves the engine in its waiting phase; drop it instead of letting the
    // live TTFT counter run into the retry/backoff window.
    state.tokenSpeedEngine.cancelWaiting();
    stopTtftTimer();
    stopTitleAnimation(ctx, state);
    markUnreadIfUnfocused(state);
    ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));

    // A run ending in error is normally followed by pi's auto-retry or a
    // compaction continuation. Keep the working timer running so the next
    // agent_start continues the same counter; agent_settled finalizes the
    // duration if no continuation ever starts.
    if (endsWithError(event.messages)) {
      state.isRetrying = true;
      return;
    }

    // 正常结束：停止计时器，记录总耗时（从 agent_start 到 agent_end）
    finishWorking(ctx, state);
    immediateUpdate(ctx);
    scheduleGitRefresh(ctx.cwd);
  });

  // 一轮 agent 完全结束（无自动重试/压缩/排队续跑会再启动）。若曾标记重试但
  // 从未有新的 agent_start 消费（重试耗尽、退避被中断、或非可重试错误），
  // 在这里收尾计时器，避免 "Working for" 一直挂起。
  pi.on("agent_settled", async (_event, ctx) => {
    if (!state.isRetrying) return;
    state.isRetrying = false;
    state.awaitingAssistant = false;
    finishWorking(ctx, state);
    immediateUpdate(ctx);
  });

  // ── Turn lifecycle ──

  pi.on("turn_start", async (_event, ctx) => {
    state.awaitingAssistant = true;
    // Enter waiting immediately so providers that skip `onPayload` (e.g. custom
    // streams) still clear the previous turn's metrics and show a live TTFT.
    // `before_provider_request` and `pi.timing:attempt_start` refine the anchor.
    state.tokenSpeedEngine.beginRequest();
    ensureTtftTimer();
    if (state.isWorking) {
      updateTitleFrame(pi, ctx, state, state.pendingCount, showUnread(state));
    }
    // After a retry backoff during which we owned (and hid) the working row,
    // the retried attempt needs the loader back: pi's turn_start cleared the
    // retry indicator, and pi will not recreate the loader while we hold
    // workingVisible=false. A no-op when the loader is already on screen, and
    // skipped while we still own the row (a re-queued attempt).
    if (state.isWorking && !state.queueOwnsRow) {
      try {
        ctx.ui.setWorkingVisible(true);
      } catch {}
    }
  });

  // ── Queued message tracking (steer / followUp → title badge) ──
  //
  // Accounting rules live in reconcilePendingCount above; these handlers
  // keep the count in sync with pi's queue lifecycle.

  pi.on("input", async (event, ctx) => {
    if (!event.streamingBehavior) return;
    // prompt() emits this event right before queueing; streamingBehavior is
    // only set while streaming, in which case the message is always queued.
    state.pendingCount += 1;
    markUnreadIfUnfocused(state);
    // Working: the 100ms title tick picks it up. Idle: refresh immediately
    // (defensive — queueing normally only happens while streaming).
    if (!state.isWorking) ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
  });

  pi.on("message_start", async (event, ctx) => {
    if (event.message?.role !== "user") return;
    // Queue consumption removes the message BEFORE extension events fire, so
    // hasPendingMessages() here is the post-consumption state.
    let hasPending = true;
    try { hasPending = ctx.hasPendingMessages(); } catch { /* session boundary */ }
    if (hasPending) {
      if (state.pendingCount > 0) state.pendingCount -= 1;
    } else {
      state.pendingCount = 0;
    }
    if (!state.isWorking) ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
  });

  // ── Tool execution ──

  pi.on("tool_execution_start", async (_event, ctx) => {
    if (state.isWorking && state.titleTimer) {
      updateTitleFrame(pi, ctx, state, state.pendingCount, showUnread(state));
    }
    // Refresh the elapsed-time text only. Do NOT call setWorkingVisible(true)
    // here: force-recreating pi's status indicator on every tool start fights
    // pi's indicator lifecycle and can freeze the TUI (see startWorkingMessage).
    // setWorkingMessage() is a no-op when pi has no active working loader.
    if (state.isWorking && state.agentStartMs !== null) {
      ctx.ui.setWorkingMessage(formatDuration(Date.now() - state.agentStartMs, "Working for"));
    }
  });

  pi.on("tool_execution_end", async (_event, ctx) => {
    if (state.isWorking && state.titleTimer) {
      updateTitleFrame(pi, ctx, state, state.pendingCount, showUnread(state));
    }
  });

  // ── Message lifecycle (token speed tracking + widget updates) ──

  /** Current text of a content block, used for start/end content that has no delta. */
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
      // Omit empty `{}` placeholder at toolcall_start so subsequent JSON deltas
      // do not double-count `{}`.
      if (rawArgs && typeof rawArgs === "object" && Object.keys(rawArgs as Record<string, unknown>).length > 0) {
        args = JSON.stringify(rawArgs);
      }
    } catch {
      args = "";
    }
    return name + args;
  };

  pi.on("before_provider_request", async () => {
    // Filter background requests (e.g. CacheWarmer) that run outside an active turn
    // and never produce message_start/message_end events.
    if (!state.awaitingAssistant || state.tokenSpeedEngine.hasFirstContent) return;
    state.tokenSpeedEngine.beginRequest();
    // message_start arrives after response headers for built-in providers; the
    // TTFT we want to display begins here, so tick from this point as well.
    ensureTtftTimer();
  });

  pi.on("after_provider_response", async (event) => {
    if (!state.awaitingAssistant) return;
    state.tokenSpeedEngine.recordHttpResponse(event.status);
  });

  pi.on("provider_stream_event", async (event) => {
    // Runs synchronously inside built-in API SSE loops BEFORE EventStream
    // queuing and TUI Markdown rendering, giving jitter-free arrival ticks.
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
    if (state.tokenSpeedEngine.hasFirstContent) stopTtftTimer();
  });

  pi.on("message_start", async (event) => {
    if (event.message?.role === "assistant") {
      state.awaitingAssistant = true;
      state.tokenSpeedEngine.start((event.message as { timestamp?: number }).timestamp);

      // Start a live TTFT timer so the header counts up while waiting for the
      // first token. Paused automatically if a provider signalled a queue wait.
      if (!state.tokenSpeedEngine.isPausedForWait && !state.tokenSpeedEngine.hasFirstContent) {
        ensureTtftTimer();
      }
    }
  });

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

    if (state.tokenSpeedEngine.hasFirstContent) stopTtftTimer();
    debouncedUpdate(ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant") return;
    state.awaitingAssistant = false;
    // Safety: ensure TTFT timer is stopped even if no content arrived.
    stopTtftTimer();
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
    immediateUpdate(ctx);
  });

  // ── Model changes ──

  pi.on("model_select", async (_event, ctx) => {
    if (!state.isWorking) ctx.ui.setTitle(buildIdleTitle(pi, state.pendingCount, showUnread(state)));
    immediateUpdate(ctx);
  });

  // ── Thinking level changes ──

  pi.on("thinking_level_select", async (_event, ctx) => {
    immediateUpdate(ctx);
  });

  // ── /statusline command ──

  registerStatuslineCommand(pi, configRef, (ctx) => immediateUpdate(ctx), () => state.activeTui);
}
