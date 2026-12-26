/**
 * 429 Rate Limit Retry Plugin
 *
 * When the API returns 429 (Too Many Requests), wait a computed amount of
 * time and retry automatically, instead of letting the request fail or hang
 * forever inside the SDK.
 *
 * The default wait sequence grows linearly (5s, 10s, 20s, 30s, 60s, 90s, ...
 * then +30s per retry after 30s) to avoid pointless exponential backoff; a
 * fixed wait can be set with /429-retry <seconds>.
 *
 * Use the /429-retry command to toggle the feature on/off.
 *
 * Cooperation with the request-logger plugin (unified 429 flow):
 * - request-logger only logs/monitors; 429 responses pass through untouched
 * - this plugin retries every non-opencode 429 at the fetch layer (default
 *   sequence 5s,10s,20s,30s,60s,90s... +30s each, up to MAX_RETRIES times)
 * - 429 ownership is decided by URL gating (see RATE_LIMIT_RULES): when a
 *   provider's permanent/hard-limit signature matches, the original response
 *   is handed back and the provider handles it (workbuddy raises a purchase
 *   prompt); unowned/unmatched 429s are always retried by default.
 * - opencode.ai is passed through untouched: the opencode-provider extension
 *   owns all of its 429 handling (free daily quota, paid Go limits, reset-time
 *   display via after_provider_response/message_end, session rotation). This
 *   plugin does no body parsing or annotation for opencode.
 *
 * Reset-time annotation (generic providers):
 * - a terminal non-opencode 429 with a server-provided wait (Retry-After
 *   header / body "Resets in" text) gets a top-level resets_in field before it
 *   is handed back, so the SDK error can show when it will recover.
 *
 * NOTE: this file is intentionally pure ASCII. Older versions mixed in
 * non-ASCII characters (CJK comments, em dashes) that show up as mojibake in
 * some terminals/editors. The Chinese literals below are kept ONLY inside the
 * workbuddy regex patterns, because Tencent's quota-exhausted responses are
 * actually matched in Chinese.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Incremental retry wait sequence (seconds): 5, 10, 20, 30, 60, 90, 120, ...
// After 30s each retry adds a fixed +30s, so pointless waits do not explode.
const RETRY_WAIT_SEQUENCE_SECONDS = [5, 10, 20, 30];

// Maximum retry count (guards against infinite loops). With the default
// sequence 5,10,20,30,60,90...+30s each, 15 retries take ~40 minutes at most;
// ownership rules / the generic hard-limit check (shouldReturnResponse) exit
// early, so the budget is rarely exhausted.
const MAX_RETRIES = 15;

// ============================================================
// 429 ownership rules (URL gating; no global keyword fallback)
//
// One rule per provider: `match` decides "whose request is this", `isTerminal`
// decides "is this provider's 429 permanent/hard-limit" (hit -> hand the
// original response back, no retry). Requests matching no rule -> retry by
// default (5,10,20,30,60,90...+30s, max 15 times). Business handling (purchase
// prompts, error classification, UI output) always stays in the provider's own
// code.
// ============================================================

interface RateLimitRule {
  name: string; // provider name (shown in the status bar)
  match(url: string): boolean;
  isTerminal(body: string): boolean;
}

/** Extract the error code from a 429 body (handles error.data.code / error.code wrappers). */
function extractErrorCode(body: string): number | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const err = (parsed?.error ?? parsed) as Record<string, unknown>;
    const data = (err?.data ?? {}) as Record<string, unknown>;
    return (data?.code ?? err?.code) as number | undefined;
  } catch {
    return undefined;
  }
}

const RATE_LIMIT_RULES: RateLimitRule[] = [
  // workbuddy (CodeBuddy CN): quota exhausted = code 14018 / quota wording.
  // Aligned with workbuddy dist's isQuotaExhausted; under URL gating it is
  // safe to match "usage limit" (that wording only appears on
  // copilot.tencent.com and cannot misfire on other providers).
  // NOTE: keep the Chinese terms below as UTF-8 bytes - Tencent's error
  // bodies are in Chinese and must be matched literally.
  {
    name: "workbuddy",
    match: (url) => url.includes("copilot.tencent.com"),
    isTerminal: (body) => {
      const code = extractErrorCode(body);
      // code 6000 / 6004 = 频率限制（rate limit）。腾讯会在 msg 里给出绝对重置
      // 时间（如“将在 2026-08-31 22:00:03 UTC+8 重置”），通常要等数小时甚至
      // 第二天才恢复，重试毫无意义，且会无效占用 ~40 分钟的退避时间。直接认作
      // terminal 交回 provider，由 provider 把 msg 显示在 TUI 并停止 agent。
      // （实测：hy4-preview 的频率限制 429 是 code 6000，不是 6004——两个都认。）
      if (code === 6000 || code === 6004) return true;
      // code 6020 = 容量排队（capacity queue），请求已被服务端收进队列，需要
      // 轮询 /v2/chat/queue/status 等到 ready 后原样重发（provider 的
      // waitForCapacityQueue 干这件事）；6021/6022 是终态（队列满/排队数超限）。
      // 一律交回 provider，绝不在此盲目重发——重发会回到队尾，且占用 15 次
      // 重试预算。
      if (code === 6020 || code === 6021 || code === 6022) return true;
      // code 14018 = 额度已用尽（quota exhausted），同样不可重试。
      if (code === 14018) return true;
      return /额度已用尽|加量包|quota exhausted|insufficient_quota|usage limit/i.test(body);
    },
  },
  // workbuddy-ai (international build at www.codebuddy.ai / www.workbuddy.ai):
  // shares the same 6000/6004 frequency-limit, 6020/6021/6022 capacity-queue,
  // and 14018 quota-exhaustion codes. Hand all of them back to workbuddy-ai.
  {
    name: "workbuddy-ai",
    match: (url) => url.includes("codebuddy.ai") || url.includes("workbuddy.ai"),
    isTerminal: (body) => {
      const code = extractErrorCode(body);
      if (code === 6000 || code === 6004) return true;
      if (code === 6020 || code === 6021 || code === 6022) return true;
      if (code === 14018) return true;
      return /额度已用尽|加量包|quota exhausted|insufficient_quota|usage limit|frequency limit/i.test(body);
    },
  },
  // devin (server.codeium.com): the provider owns both the rolling
  // 5-requests/60 s `request rate limit` and the free-model 429. Hand every
  // Devin 429 back so the provider's client-side limiter can wait for a slot
  // and retry transparently; the generic fetch-layer backoff would consume
  // the five grace slots and make the reset longer.
  {
    name: "devin",
    match: (url) => url.includes("server.codeium.com"),
    isTerminal: () => true,
  },
  // traecn (Trae CN, formerly "trae-work"): no trustworthy permanent-429
  // signature yet (code 1001 is an auth expiry handled by the trae plugin
  // itself), so no rule -> default retry. Add a rule here once a signature is
  // found.
];

// A server-requested wait longer than this is treated as a hard limit and
// handed back immediately (no retry) - pure HTTP semantics
// (Retry-After / body reset time), applied to any request, independent of
// any provider signature.
const HARD_LIMIT_WAIT_MS = 10 * 60 * 1000; // 10 minutes

export default function (pi: ExtensionAPI) {
  // State
  let enabled = true;
  let isRateLimited = false;
  // Fixed wait time explicitly set by the user via /429-retry <seconds>
  // (null = use the incremental sequence)
  let customWaitMs: number | null = null;
  let _ctx: ExtensionContext | null = null;

  // Ghost re-issue suppression. After the user aborts (Esc/Ctrl+C), the SDK
  // (or pi's own session-level retry) may re-issue the SAME request with a
  // FRESH non-aborted signal. Retrying that request starts a brand-new retry
  // sequence (warnings restart at 1/15) that keeps hammering the API after the
  // user already stopped. Requests to the same URL within this window are
  // forwarded ONCE without retry, so the ghost dies silently.
  let lastAbortAt: number | null = null;
  let lastAbortUrl: string | null = null;
  const GHOST_REISSUE_WINDOW_MS = 30_000;

  // Keep a reference to the current fetch (possibly request-logger's wrapper).
  // `let`: the setter below re-assigns it when someone overrides globalThis.fetch.
  let currentFetch = globalThis.fetch;
  // Outermost wrapper someone else installed with `globalThis.fetch = ...`.
  // See enableWrapper() - it goes ABOVE this interceptor, never underneath it.
  let assignedFetch: typeof fetch | null = null;

  /**
   * Parse the wait time (ms) requested by the response.
   *
   * Prefers the Retry-After / retry-after-ms headers; when both are missing,
   * falls back to parsing the reset time from the body (e.g. opencode.ai's
   * "Usage limit reached: Resets in 1h 2m 3s").
   */
  async function parseWaitTimeFromResponse(response: Response): Promise<number | null> {
    // Check Retry-After headers
    const retryAfter = response.headers.get("Retry-After");
    const retryAfterMs = response.headers.get("retry-after-ms");

    if (retryAfterMs) {
      const ms = parseInt(retryAfterMs, 10);
      if (!isNaN(ms) && ms > 0) return ms;
    }

    if (retryAfter) {
      const seconds = parseInt(retryAfter, 10);
      if (!isNaN(seconds) && seconds >= 0) return seconds * 1000;

      // Try parsing as HTTP-date
      const date = new Date(retryAfter);
      if (!isNaN(date.getTime())) {
        const diffMs = date.getTime() - Date.now();
        if (diffMs > 0) return diffMs;
      }
    }

    // Fallback: extract "Resets in Xh Ym Zs" style reset time from the body
    try {
      const cloned = response.clone();
      const body = await cloned.text();
      const timeMatch = body.match(/Resets? in (\d+[hms](?:\s*\d+[hms])*)/i);
      if (timeMatch) {
        const timeStr = timeMatch[1];
        let totalSeconds = 0;

        const hours = timeStr.match(/(\d+)h/);
        const minutes = timeStr.match(/(\d+)m/);
        const seconds = timeStr.match(/(\d+)s/);

        if (hours) totalSeconds += parseInt(hours[1]) * 3600;
        if (minutes) totalSeconds += parseInt(minutes[1]) * 60;
        if (seconds) totalSeconds += parseInt(seconds[1]);

        if (totalSeconds > 0) return totalSeconds * 1000;
      }
    } catch {
      // Ignore body read/parse errors
    }

    return null;
  }

  /**
   * Compute the wait time (ms) before the `attempt`-th retry.
   *
   * Default: incremental sequence 5s, 10s, 20s, 30s, 60s, 90s, 120s, ...
   * (+30s per retry after 30s) so pointless retries do not drag on too long;
   * if the user explicitly set a fixed wait via /429-retry <seconds>, that
   * fixed value is used instead.
   */
  function getRetryWaitMs(attempt: number): number {
    if (customWaitMs !== null) {
      return customWaitMs;
    }
    if (attempt <= RETRY_WAIT_SEQUENCE_SECONDS.length) {
      return RETRY_WAIT_SEQUENCE_SECONDS[attempt - 1] * 1000;
    }
    const base = RETRY_WAIT_SEQUENCE_SECONDS[RETRY_WAIT_SEQUENCE_SECONDS.length - 1];
    return (base + (attempt - RETRY_WAIT_SEQUENCE_SECONDS.length) * 30) * 1000;
  }

  /**
   * Find the ownership rule for a request URL (no match = undefined -> default retry).
   */
  function findRule(input: RequestInfo | URL): RateLimitRule | undefined {
    return RATE_LIMIT_RULES.find((r) => r.match(urlOf(input)));
  }

  /**
   * Decide whether this 429 should be handed back (no retry):
   * 1. Generic hard limit: server-requested wait exceeds HARD_LIMIT_WAIT_MS
   *    (10 min) - pure HTTP semantics (Retry-After / body reset time), applies
   *    to any request;
   * 2. Ownership rule hit: the provider's isTerminal says permanent/hard limit.
   *    On hit the original response is handed back and the provider handles it
   *    (UI output belongs to the provider).
   */
  async function shouldReturnResponse(
    response: Response,
    rule: RateLimitRule | undefined,
    rawWaitMs: number,
  ): Promise<boolean> {
    if (rawWaitMs > HARD_LIMIT_WAIT_MS) return true;
    if (!rule) return false;
    try {
      const cloned = response.clone();
      const body = await cloned.text();
      return rule.isTerminal(body);
    } catch {
      return false;
    }
  }

  /**
   * Build an AbortError to surface to the SDK when the user aborts
   * (Esc / Ctrl+C) during a retry wait. Prefers the signal's own reason so
   * the abort stays attributable, falling back to a standard DOMException.
   */
  function abortError(signal: AbortSignal | null): Error {
    const reason = signal?.reason;
    if (reason instanceof Error) return reason;
    return new DOMException("The operation was aborted.", "AbortError");
  }

  /**
   * Single live countdown line in the CHAT area (the position the old
   * per-retry warnings used). Consecutive "info" notifies update the SAME
   * line in place (pi's showStatus mechanism), so we get one changing line
   * instead of one line per retry. The "Warning: " prefix keeps it looking
   * like the original warning; the color is dim because warning-type
   * notifications always append a new line and cannot be updated in place.
   */
  function setRateLimitLine(remainingSec: number, attempt: number): void {
    safeNotify(
      `Warning: Received 429 (Too Many Requests) - retry ${attempt}/${MAX_RETRIES} in ${remainingSec}s; disable with /429-retry off`,
      "info"
    );
  }

  /**
   * Clear the "rate limited" state so the status bar does not linger after
   * the user aborted a retry wait.
   */
  function clearRateLimitState(): void {
    isRateLimited = false;
  }

  /**
   * Send a UI notification without letting it break the request it is about.
   *
   * The captured ctx goes stale between `session_shutdown` and the next
   * `session_start` (and for any fetch still in flight across a `/new`,
   * `/resume` or `/fork`), and reading `ctx.ui` on a stale ctx throws. The
   * countdown runs once per second for up to 10 minutes, so an unguarded
   * notify would kill the retry loop - and the request - mid-wait.
   */
  function safeNotify(message: string, level: "info" | "warning" | "error"): void {
    try {
      _ctx?.ui?.notify?.(message, level);
    } catch {
      /* stale ctx: the countdown still runs, only the line is missing */
    }
  }

  /**
   * Abort handling for the retry loop: reject with a real AbortError instead
   * of resolving with the 429 response. Returning the 429 response makes the
   * SDK treat the request as completed-with-a-retryable-error, so it re-issues
   * the request and the user sees a SECOND 429 warning after Esc/Ctrl+C.
   * Also records the abort so ghost re-issues of the same URL are not retried.
   */
  function abortRetry(signal: AbortSignal | null, url: string): never {
    lastAbortAt = Date.now();
    lastAbortUrl = url;
    clearRateLimitState();
    throw abortError(signal);
  }

  /** Normalize a RequestInfo/URL into its string href. */
  function urlOf(input: RequestInfo | URL): string {
    return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  }

  /**
   * Format seconds into a human-readable string
   */
  function formatTime(seconds: number): string {
    if (seconds <= 0) return "now";
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    const parts: string[] = [];
    if (h > 0) parts.push(`${h}h`);
    if (m > 0) parts.push(`${m}m`);
    if (s > 0 || parts.length === 0) parts.push(`${s}s`);
    return parts.join(" ");
  }

  /**
   * Inject the server-provided reset time into a terminal 429 body before it
   * is handed back to the SDK. Generic providers get a top-level resets_in
   * field only; opencode handles its own richer annotation in the provider
   * extension. Only touches JSON bodies and only adds fields, so content and
   * status code are preserved.
   */
  async function annotateResetTime(
    response: Response,
    waitMs: number | null,
  ): Promise<Response> {
    if (!waitMs || waitMs <= 0) return response;
    try {
      const cloned = response.clone();
      const body = await cloned.text();
      if (!body.trim().startsWith("{")) return response; // JSON objects only
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (typeof parsed?.resets_in === "string") return response; // already present
      const headers = new Headers(response.headers);
      headers.delete("content-length"); // new body length differs; avoid header mismatch
      const durationStr = formatTime(Math.ceil(waitMs / 1000));
      return new Response(JSON.stringify({ ...parsed, resets_in: durationStr }), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch {
      return response;
    }
  }

  /**
   * Create the fetch wrapper with retry logic
   */
  async function fetchWithRetry(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    // If disabled, call the current fetch directly
    if (!enabled) {
      return currentFetch.call(globalThis, input, init);
    }

    const signal = init?.signal ?? null;
    const url = urlOf(input);

    // Ghost re-issue right after a user abort (Esc/Ctrl+C): the SDK re-issues
    // the same request with a fresh signal. Forward it ONCE without retrying so
    // the retry countdown does not restart at 1/15 after the user stopped.
    if (lastAbortAt !== null && url === lastAbortUrl && Date.now() - lastAbortAt < GHOST_REISSUE_WINDOW_MS) {
      return currentFetch.call(globalThis, input, init);
    }

    let attempts = 0;
    let response = await currentFetch.call(globalThis, input, init);

    // opencode provider owns ALL of its 429 handling (free daily quota, paid Go
    // limits, reset-time display, session rotation). Pass every opencode.ai 429
    // through untouched: no body parsing, no annotation, no retry.
    if (response.status === 429 && /opencode\.ai/i.test(url)) {
      return response;
    }

    // 429s are retried uniformly at the fetch layer; request-logger no longer
    // rewrites them, responses pass through untouched
    while (response.status === 429 && attempts < MAX_RETRIES) {
      // Parse the server-requested wait time (Retry-After header or body reset
      // time, uncapped); fall back to the incremental sequence when absent
      const serverWaitMs = await parseWaitTimeFromResponse(response);
      const rawWaitMs = serverWaitMs ?? getRetryWaitMs(attempts + 1);

      // Ownership check: generic hard limit (wait > 10min) first, then the URL
      // rule; on hit the original response is handed back without retry - the
      // provider handles it (workbuddy raises a purchase prompt, the SDK
      // reports by error marker); UI output belongs to the provider, so no
      // notify here
      const rule = findRule(input);
      if (await shouldReturnResponse(response, rule, rawWaitMs)) {
        // Inject the server-provided reset time before handing back
        // (Retry-After header / body "Resets in"), so the SDK error shows
        // when it will recover.
        const annotated = await annotateResetTime(response, serverWaitMs);
        isRateLimited = false;
        // If the user aborted while we were annotating / deciding ownership,
        // reject with a real AbortError instead of handing the 429 back.
        if (signal?.aborted) {
          abortRetry(signal, url);
        }
        return annotated;
      }

      // If the user aborted while we were deciding what to do, reject with a
      // real AbortError so the SDK sees a clean abort (and does not re-issue
      // the request, which would print a duplicate 429 warning).
      if (signal?.aborted) {
        abortRetry(signal, url);
      }

      attempts++;
      isRateLimited = true;

      // Ensure the wait is at least 1 second and capped to avoid endless waits
      let actualWaitMs = Math.max(rawWaitMs, 1000);
      actualWaitMs = Math.min(actualWaitMs, HARD_LIMIT_WAIT_MS);

      // Single live countdown line in the chat area: shows the concrete wait
      // for THIS attempt and counts it down in place every second - no
      // per-retry warning lines.
      setRateLimitLine(Math.ceil(actualWaitMs / 1000), attempts);

      const endTime = Date.now() + actualWaitMs;
      while (Date.now() < endTime) {
        const remainingSec = Math.ceil((endTime - Date.now()) / 1000);
        if (remainingSec <= 0) break;
        setRateLimitLine(remainingSec, attempts);
        // Aborted (Esc / Ctrl+C): stop retrying immediately and surface a
        // real abort to the SDK (reject, do NOT resolve with the 429 response).
        if (signal?.aborted) {
          abortRetry(signal, url);
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      // Final abort check right before re-issuing: if the abort landed during
      // the last second of the countdown, do not retry.
      if (signal?.aborted) {
        abortRetry(signal, url);
      }

      // Retry the request
      response = await currentFetch.call(globalThis, input, init);
    }

    // If we were rate limited but now recovered, silently clear the state
    if (isRateLimited && response.status !== 429) {
      isRateLimited = false;
    }

    return response;
  }

  /**
   * Enable the fetch wrapper
   */
  function enableWrapper() {
    Object.defineProperty(globalThis, "fetch", {
      get() {
        return assignedFetch ?? fetchWithRetry;
      },
      set(v) {
        // `const orig = fetch; fetch = wrapper` captures THIS interceptor as
        // `orig`. Storing the wrapper as our underlying fetch put it below its
        // own `orig`, so every request recursed until the stack blew up. Keep
        // the chain acyclic: caller → assigned wrapper → fetchWithRetry →
        // currentFetch. Non-functions are ignored; assigning fetchWithRetry
        // itself is the "unwrap" direction and drops the overlay.
        if (typeof v !== "function") return;
        if (v === fetchWithRetry) {
          assignedFetch = null;
          return;
        }
        if (v === assignedFetch) return;
        assignedFetch = v;
      },
      configurable: true,
      enumerable: true,
    });
  }

  /**
   * Disable the fetch wrapper (restore the original fetch)
   */
  function disableWrapper() {
    // Restore the next layer down (possibly request-logger's wrapper) as a plain
    // writable data property: an accessor here used to swallow every later
    // `globalThis.fetch = ...` (its setter wrote to a dead `_fetch` field), so a
    // plugin that installs itself afterwards silently never ran. A wrapper that
    // was assigned while we were installed stays on top, not dropped.
    const restored = assignedFetch ?? currentFetch;
    Object.defineProperty(globalThis, "fetch", {
      value: restored,
      writable: true,
      configurable: true,
      enumerable: true,
    });

    isRateLimited = false;
    lastAbortAt = null;
    lastAbortUrl = null;
  }

  // Enable the wrapper on init
  enableWrapper();

  // Register the /429-retry command
  pi.registerCommand("429-retry", {
    description: "Toggle 429 retry or set wait time (e.g. /429-retry 30)",
    handler: async (args, ctx) => {
      const arg = args?.trim().toLowerCase();

      // Parse args: a number sets the wait time
      if (arg && /^\d+$/.test(arg)) {
        const seconds = parseInt(arg, 10);
        if (seconds > 0) {
          customWaitMs = seconds * 1000;
          ctx.ui.notify(`429 retry wait time set to ${seconds}s`, "info");
        } else {
          ctx.ui.notify("Wait time must be > 0", "error");
        }
        return;
      }

      // Parse args: on/off/enable/disable
      if (arg === "on" || arg === "enable" || arg === "true") {
        enabled = true;
        enableWrapper();
        ctx.ui.notify("429 retry enabled", "info");
      } else if (arg === "off" || arg === "disable" || arg === "false") {
        enabled = false;
        disableWrapper();
        ctx.ui.notify("429 retry disabled", "info");
      } else if (!arg) {
        // No args: toggle
        enabled = !enabled;
        if (enabled) {
          enableWrapper();
          ctx.ui.notify("429 retry enabled", "info");
        } else {
          disableWrapper();
          ctx.ui.notify("429 retry disabled", "info");
        }
      } else {
        ctx.ui.notify("Usage: /429-retry [on|off|<seconds>]", "warning");
        return;
      }

    },
  });

  // Initialize the context on session start.
  //
  // This is also where the wrapper is (re)installed: pi emits `session_shutdown`
  // for `/new`, `/resume`, `/fork` and `/reload`, not only for quitting, and an
  // extension module is NOT re-imported when the session is merely replaced.
  // Tearing the wrapper down on shutdown without restoring it here silently
  // disabled 429 retries for the rest of the process.
  pi.on("session_start", async (_event, ctx) => {
    _ctx = ctx;
    if (enabled) enableWrapper();
    else disableWrapper();
  });

  // Keep the session ctx fresh during a run (the retry line and the 429 detail
  // line both read it; after_provider_response fires inside the request).
  pi.on("after_provider_response", (_event, ctx) => {
    _ctx = ctx;
  });

  // Cleanup: hand the fetch chain back while this session's UI ctx is gone.
  // `session_start` reinstalls the wrapper (see above).
  pi.on("session_shutdown", async () => {
    disableWrapper();
  });
}