import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { appendFile, readdir, stat as statAsync, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ============================================================
// Configuration
// ============================================================
const CWD = process.cwd();
const SESSION_DIR_NAME = `--${CWD.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
const REQUESTS_DIR = resolve(getAgentDir(), "requests");

// --- Debug / stall monitoring ---
//
// REQUEST_LOG_DEBUG=1 (or PI_REQUEST_LOG_DEBUG=1) enables a full lifecycle
// timeline in the log, prefixed with [DBG]:
//   - fetch: TTFB, per-chunk stream timing (pause >= 2s logged), stream totals
//   - abort / network-error details (name, code, aborted flag)
//   - pi events: agent_start/end, turn_start/end, message_start/update/end
//     (update throttled to 5s), tool_execution_start/end, input,
//     after_provider_response (status + whether pi will retry it; retryable
//     failures get no toast, terminal ones are deduped)
// This makes it possible to tell WHERE a "Working..." hang is stuck:
//   - [WARN] request stalled ... waiting for response headers
//     => fetch() itself never resolved (network / server never replied)
//   - [WARN] request stalled ... streaming (N chunks, X so far)
//     => headers arrived, but the response stream stopped pushing data
//   - no in-flight request logged but TUI still shows Working...
//     => the stall is inside pi itself (agent retry backoff sleep, compaction,
//        a tool, or another extension) — check the [DBG] pi-event timeline
//
// REQUEST_LOG_STALL_S=<seconds> sets the no-progress threshold for [WARN]
// stall lines (default 30, min 5). Stall monitoring is always on: it is cheap
// and only fires while a provider request is in flight.
const DEBUG = process.env.REQUEST_LOG_DEBUG === "1" || process.env.PI_REQUEST_LOG_DEBUG === "1";
const STALL_WARN_S = Math.max(5, Number(process.env.REQUEST_LOG_STALL_S ?? 30) || 30);

// --- Log size / cost bounds ------------------------------------------------
//
// A provider request body is the whole conversation: with a handful of
// screenshots it reaches 10-20 MB (base64 images, and for encrypted providers
// an opaque `bodyBase64` of the same size). The log used to pretty-print that
// body and append it synchronously on the TUI thread, so every request stalled
// the UI for hundreds of ms and one session's log grew past 1.5 GB. Every
// bound below is env-tunable:
//
//   PI_REQUEST_LOG_MAX_BODY_CHARS  redacted body kept per request (32 KB)
//   PI_REQUEST_LOG_MAX_PARSE_MB    bodies above this are not JSON-parsed (2 MB)
//   PI_REQUEST_LOG_MAX_ENTRY_CHARS hard cap for one log entry (256 KB)
//   PI_REQUEST_LOG_MAX_MB          rotate the session log at this size (32 MB)
//   PI_REQUEST_LOG_TOTAL_MB        cap for all request logs together (1024 MB)
const bodyLimit = Number(process.env.PI_REQUEST_LOG_MAX_BODY_CHARS);
const MAX_LOG_BODY_CHARS = Number.isFinite(bodyLimit) && bodyLimit > 0 ? Math.floor(bodyLimit) : 32 * 1024;
const parseLimitMb = Number(process.env.PI_REQUEST_LOG_MAX_PARSE_MB);
const MAX_PARSE_BODY_CHARS =
  (Number.isFinite(parseLimitMb) && parseLimitMb > 0 ? parseLimitMb : 2) * 1024 * 1024;
const entryLimit = Number(process.env.PI_REQUEST_LOG_MAX_ENTRY_CHARS);
const MAX_LOG_ENTRY_CHARS = Number.isFinite(entryLimit) && entryLimit > 0 ? Math.floor(entryLimit) : 256 * 1024;
const maxLogMb = Number(process.env.PI_REQUEST_LOG_MAX_MB);
const MAX_LOG_FILE_BYTES =
  (Number.isFinite(maxLogMb) && maxLogMb > 0 ? maxLogMb : 32) * 1024 * 1024;
const totalLimitMb = Number(process.env.PI_REQUEST_LOG_TOTAL_MB);
const MAX_TOTAL_LOG_BYTES =
  (Number.isFinite(totalLimitMb) && totalLimitMb > 0 ? totalLimitMb : 1024) * 1024 * 1024;
// Oldest logs are pruned to keep REQUESTS_DIR under MAX_TOTAL_LOG_BYTES. Active sessions and
// files written in the last few minutes are left alone so a concurrent pi instance keeps its log.
const PRUNE_MIN_INTERVAL_MS = 60_000;
const PRUNE_MIN_FILE_AGE_MS = 5 * 60_000;

// Per-session log file (set on session_start)
let currentLogFile = "";
function getLogFile(): string {
  return currentLogFile || join(REQUESTS_DIR, `${SESSION_DIR_NAME}.request.log`);
}

// ============================================================
// 429 handling for opencode.ai (historical)
// See: https://github.com/earendil-works/pi/issues/3671
// See: https://github.com/earendil-works/pi/issues/4666
//
// The original 429→400 rewrite bypassed the SDK's unbounded retry-after
// sleep (the "Working..." hang). pi now calls the SDK with maxRetries: 0
// so the hang is fixed upstream, and the rewrite has been removed: 429
// responses are passed through untouched. Retries are unified in the
// 429-retry plugin (fetch layer, 5s/10s/... up to 15 attempts), and
// providers with their own 429 handling (workbuddy quota exhaustion,
// opencode SDK error classification) receive the raw response.
// We keep a compact log line for opencode.ai 429s (error type + reset time).
// ============================================================

/** Parse retry-after: integer seconds, HTTP-date, or retry-after-ms. */
function parseRetryAfter(
  retryAfter: string | null,
  retryAfterMs: string | null,
): number | null {
  if (retryAfterMs) {
    const ms = Number(retryAfterMs);
    if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms / 1000);
  }
  if (!retryAfter) return null;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = new Date(retryAfter);
  if (!Number.isNaN(date.getTime())) {
    const diffMs = date.getTime() - Date.now();
    return diffMs > 0 ? Math.ceil(diffMs / 1000) : 0;
  }
  return null;
}

/** Format seconds → "3h 59m", "2m 30s", "45s". */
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
 * Codex-style reset timestamp, port of the codex TUI's
 * format_reset_timestamp (tui/src/status/helpers.rs): same-day resets render
 * as "14:30", resets on a later day as "14:30 5 Mar". Local time,
 * zero-padded HH:MM, unpadded day-of-month, English month. Kept in sync
 * with 429-retry.ts's formatResetAt.
 */
const RESET_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function formatResetAt(resetAt: Date, now: Date = new Date()): string {
  const time = `${String(resetAt.getHours()).padStart(2, "0")}:${String(resetAt.getMinutes()).padStart(2, "0")}`;
  const sameDay =
    resetAt.getFullYear() === now.getFullYear() &&
    resetAt.getMonth() === now.getMonth() &&
    resetAt.getDate() === now.getDate();
  return sameDay ? time : `${time} ${resetAt.getDate()} ${RESET_MONTHS[resetAt.getMonth()]}`;
}

// ============================================================
// Helpers
// ============================================================

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function sanitizeUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.search) {
      const params = new URLSearchParams(u.search);
      let changed = false;
      for (const key of params.keys()) {
        const kl = key.toLowerCase();
        if (kl.includes("key") || kl.includes("token") || kl.includes("secret") || kl.includes("auth") || kl.includes("pass")) {
          params.set(key, "***");
          changed = true;
        }
      }
      if (changed) {
        u.search = params.toString();
        return u.toString();
      }
    }
  } catch { /* ignore */ }
  return url;
}

function sanitizeError(msg: string): string {
  return msg.replace(/(sk-|tp-)[a-zA-Z0-9_-]{10,}/g, "$1***");
}

/**
 * Decode a provider request body for logging.
 *
 * Many providers (e.g. workbuddy-cn) send gzip-compressed JSON in fetch's
 * `body`, so we need to decompress before we can log the full request body.
 * Returns a UTF-8 string when the body can be decoded, otherwise null.
 */
function decodeProviderBody(
  body: unknown,
  headers: Record<string, string>,
): string | null {
  if (body == null) return null;
  try {
    let buf: Buffer;
    if (typeof body === "string") {
      buf = Buffer.from(body, "utf-8");
    } else if (body instanceof ArrayBuffer) {
      buf = Buffer.from(body);
    } else if (ArrayBuffer.isView(body)) {
      buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    } else {
      return null;
    }

    const encoding = (headers["Content-Encoding"] ?? headers["content-encoding"] ?? "").toLowerCase();
    if (encoding.includes("gzip")) {
      buf = gunzipSync(buf);
    } else if (encoding.includes("br")) {
      buf = brotliDecompressSync(buf);
    } else if (encoding.includes("deflate")) {
      buf = inflateSync(buf);
    }

    return buf.toString("utf-8");
  } catch {
    return null;
  }
}

// ============================================================
// Redaction: strip dialogue content, keep structure/sizes
// ============================================================
/**
 * Keys whose string value is an opaque payload rather than dialogue: request
 * bodies (the encrypted `bodyBase64` a provider sidecar sends), inline images,
 * signatures. Redacted by key even when the value is small, because the bytes
 * are useful to nobody and can be megabytes.
 */
const OPAQUE_STRING_KEYS = new Set([
  "bodybase64",
  "body_base64",
  "base64",
  "body",
  "data",
  "raw",
  "rawbody",
  "raw_body",
  "ciphertext",
  "signature",
]);
/** Header names whose value must never reach the log (nested header arrays too). */
const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "api-key",
  "x-api-key",
  "cookie",
  "set-cookie",
  "x-security-token",
  "x-sidecar-token",
]);
/** Any other string longer than this is replaced by its length. */
const MAX_LOGGED_STRING_CHARS = 2048;

/** Inline images/screenshots are sent as data: URLs or base64 blobs — never log their bytes. */
function isDataUrl(value: string): boolean {
  return /^data:[^,]*,/i.test(value);
}

/** Approximate decoded byte size and mime type of a data: URL (no decode/copy). */
function describeDataUrl(value: string): { mimeType?: string; bytes?: number } {
  const match = /^data:([^;,]*)(;base64)?,/i.exec(value);
  if (!match) return {};
  const payload = value.slice(match[0].length);
  return {
    mimeType: match[1] || undefined,
    bytes: match[2] ? Math.floor((payload.replace(/=+$/, "").length * 3) / 4) : payload.length,
  };
}

/**
 * Summarize an image-bearing content item from any provider dialect
 * (pi transcript `{type:"image", mimeType, data}`, OpenAI `{type:"image_url", image_url:{url}}`,
 * Anthropic `{type:"image", source:{type:"base64", media_type, data}}`, Responses
 * `{type:"input_image", image_url}`). Keep only type/mime/size (and a non-data URL if any).
 */
function redactImageContentItem(item: any): any | undefined {
  if (!item || typeof item !== "object") return undefined;
  const type = typeof item.type === "string" ? item.type : "";
  const source = item.source && typeof item.source === "object" ? (item.source as any) : undefined;
  const imageUrl = item.image_url;
  const url =
    typeof imageUrl === "string"
      ? imageUrl
      : typeof imageUrl?.url === "string"
        ? imageUrl.url
        : typeof item.url === "string"
          ? item.url
          : undefined;
  const looksLikeImage =
    /image/i.test(type) ||
    item.image_url !== undefined ||
    item.input_image !== undefined ||
    item.mimeType !== undefined ||
    (source !== undefined && (source.type === "base64" || typeof source.media_type === "string" || typeof source.data === "string"));
  if (!looksLikeImage) return undefined;

  let mimeType: string | undefined =
    typeof item.mimeType === "string"
      ? item.mimeType
      : typeof item.mime_type === "string"
        ? item.mime_type
        : typeof source?.media_type === "string"
          ? source.media_type
          : undefined;
  let bytes: number | undefined;
  if (url && isDataUrl(url)) {
    const described = describeDataUrl(url);
    mimeType ??= described.mimeType;
    bytes = described.bytes;
  } else if (typeof source?.data === "string") {
    bytes = Math.floor((source.data.replace(/=+$/, "").length * 3) / 4);
  } else if (typeof item.data === "string") {
    bytes = Math.floor((item.data.replace(/=+$/, "").length * 3) / 4);
  }
  const out: any = { type: type || "image", mimeType, bytes, data: "[REDACTED image]" };
  if (url && !isDataUrl(url) && url.length <= MAX_LOGGED_STRING_CHARS) out.url = url;
  return out;
}

/** Redact one content-array entry while preserving image metadata (never image bytes). */
function redactGenericContentItem(item: any): any {
  if (typeof item === "string") return redactLeafString("", item);
  if (!item || typeof item !== "object") return item;
  if (typeof item.text === "string") return { type: item.type, len: item.text.length, text: "[REDACTED]" };
  const image = redactImageContentItem(item);
  if (image) return image;
  return redactGeneric(item, 0);
}

/** Redact one string value of a generic JSON body (never returns the value). */
function redactLeafString(key: string, value: string): string {
  const lk = key.toLowerCase();
  if (OPAQUE_STRING_KEYS.has(lk) || value.length > MAX_LOGGED_STRING_CHARS || isDataUrl(value)) {
    return `[REDACTED ${lk || "value"} len=${value.length}]`;
  }
  return value;
}

function redactMessage(m: any): any {
  if (!m || typeof m !== "object") return m;
  const role = m.role;
  // pi >= 0.86 transcript: system messages carry the prompt (`content`,
  // `sections`) and tool declarations (`toolsAdded`/`toolsRemoved`).
  if (role === "system") {
    const c = m.content;
    const contentChars = typeof c === "string"
      ? c.length
      : Array.isArray(c)
        ? c.reduce((sum: number, x: any) => sum + (typeof x?.text === "string" ? x.text.length : 0), 0)
        : 0;
    const out: any = {
      role,
      content: `[REDACTED system len=${contentChars}]`,
      timestamp: m.timestamp,
    };
    if (m.sections && typeof m.sections === "object") {
      out.sections = Object.fromEntries(
        Object.keys(m.sections).map((k) => [k, `[REDACTED len=${typeof m.sections[k] === "string" ? m.sections[k].length : 0}]`]),
      );
    }
    if (Array.isArray(m.toolsAdded)) out.toolsAdded = m.toolsAdded.map((t: any) => ({ name: t?.name }));
    if (Array.isArray(m.toolsRemoved)) out.toolsRemoved = m.toolsRemoved.map((t: any) => ({ name: t?.name }));
    return out;
  }
  if (role === "user") {
    const c = m.content;
    if (typeof c === "string") {
      return { role, content: `[REDACTED user len=${c.length}]`, timestamp: m.timestamp, _meta: { contentChars: c.length } };
    }
    if (Array.isArray(c)) {
      let total = 0;
      const redacted = c.map((item: any) => {
        if (item?.type === "text" && typeof item.text === "string") { total += item.text.length; return { type: "text", len: item.text.length, text: "[REDACTED]" }; }
        if (item?.type === "image") return { type: "image", mimeType: item.mimeType, bytes: item.data?.length ?? 0, data: "[REDACTED]" };
        return redactImageContentItem(item) ?? redactGenericContentItem(item);
      });
      return { role, content: redacted, timestamp: m.timestamp, _meta: { contentChars: total } };
    }
    return { role, content: "[REDACTED]", timestamp: m.timestamp };
  }
  if (role === "assistant") {
    const c = Array.isArray(m.content) ? m.content : [];
    const redacted = c.map((item: any) => {
      if (item?.type === "text" && typeof item.text === "string") return { type: "text", len: item.text.length, text: "[REDACTED]" };
      if (item?.type === "thinking" && typeof item.thinking === "string") return { type: "thinking", len: item.thinking.length, thinking: "[REDACTED]" };
      if (item?.type === "toolCall") {
        const args = item.arguments;
        const keys = args && typeof args === "object" ? Object.keys(args) : [];
        const bytes = args ? Buffer.byteLength(JSON.stringify(args), "utf-8") : 0;
        return { type: "toolCall", id: item.id, name: item.name, arguments: `[REDACTED keys=[${keys.join(",")}] bytes=${bytes}]` };
      }
      return { type: item?.type, _redacted: true };
    });
    return { role, content: redacted, api: m.api, provider: m.provider, model: m.model, timestamp: m.timestamp };
  }
  if (role === "toolResult") {
    const cont = Array.isArray(m.content) ? m.content : [];
    const totalChars = cont.reduce((sum: number, x: any) => sum + (typeof x?.text === "string" ? x.text.length : 0), 0);
    const details = m.details ? `[REDACTED keys=${m.details && typeof m.details === "object" ? Object.keys(m.details).join(",") : typeof m.details}]` : undefined;
    const out: any = { role, toolCallId: m.toolCallId, toolName: m.toolName, isError: m.isError, content: `[REDACTED toolResult len=${totalChars} items=${cont.length}]`, timestamp: m.timestamp };
    if (details) out.details = details;
    return out;
  }
  return { role: role ? `${role}_redacted` : "unknown", _redacted: true };
}

function redactGenericMessage(m: any): any {
  if (!m || typeof m !== "object") return m;
  const out: any = { ...m };
  if (typeof m.content === "string") out.content = `[REDACTED len=${m.content.length}]`;
  else if (Array.isArray(m.content)) out.content = m.content.map(redactGenericContentItem);
  if (Array.isArray(m.tool_calls)) out.tool_calls = `[REDACTED count=${m.tool_calls.length}]`;
  return out;
}

function redactGeneric(obj: any, depth = 0): any {
  if (depth > 4) return "[REDACTED depth]";
  if (typeof obj === "string") return redactLeafString("", obj);
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    // Header pairs arrive as [name, value]; redact sensitive ones in place.
    // (The outer fetch headers already went through `sanitizeHeaders`, but a
    // sidecar body carries the provider's own header list.)
    if (
      obj.length === 2 &&
      typeof obj[0] === "string" &&
      typeof obj[1] === "string" &&
      SENSITIVE_HEADER_NAMES.has(obj[0].toLowerCase())
    ) {
      const value = obj[1] as string;
      return [obj[0], value.length > 12 ? `${value.slice(0, 8)}...${value.slice(-4)}` : "***"];
    }
    return obj.map((v) => redactGeneric(v, depth + 1));
  }
  const out: any = {};
  for (const [k, v] of Object.entries(obj)) {
    const lk = k.toLowerCase();
    if (["text", "thinking", "content", "arguments", "details", "input", "output", "prompt"].includes(lk) && typeof v === "string") {
      out[k] = `[REDACTED ${lk} len=${(v as string).length}]`;
    } else if (lk === "content" && Array.isArray(v)) {
      out[k] = `[REDACTED content items=${(v as any[]).length}]`;
    } else if (typeof v === "string") {
      out[k] = redactLeafString(k, v);
    } else if (typeof v === "object" && v !== null) {
      out[k] = redactGeneric(v, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function redactPayload(parsed: any): any {
  if (!parsed || typeof parsed !== "object") return parsed;
  if (parsed.context && typeof parsed.context === "object") {
    const redacted: any = { ...parsed };
    const ctx: any = { ...parsed.context };
    // TranscriptContext (pi >= 0.86): prompt and tool declarations live in
    // `messages` as role:"system" entries — redactMessage covers them.
    if (Array.isArray(ctx.messages)) {
      ctx.messages = ctx.messages.map(redactMessage);
      ctx._meta = { messageCount: ctx.messages.length };
    }
    redacted.context = ctx;
    redacted._meta = { redacted: true };
    return redacted;
  }
  if (Array.isArray(parsed.messages)) {
    const redacted: any = { ...parsed };
    redacted.messages = parsed.messages.map(redactGenericMessage);
    redacted._meta = { redacted: true, messageCount: parsed.messages.length };
    if (Array.isArray(parsed.tools)) {
      redacted.tools = parsed.tools.map((t: any) => ({ name: t?.function?.name ?? t?.name, description: t?.function?.description?.slice(0, 80) }));
    }
    return redacted;
  }
  return redactGeneric(parsed);
}

// ============================================================
// Per-session request log path builder
//
// Derives the request-log filename from the pi session file so it stays
// in lockstep with the session (same timestamp/id). Used by session_start
// to create currentLogFile before any provider request is logged.
// ============================================================

function buildRequestLogPath(sessionFile: string | undefined, sessionId: string | undefined): string {
  const base = sessionFile
    ? basename(sessionFile, ".jsonl")
    : `${new Date().toISOString().replace(/[:.]/g, "-")}_${sessionId ?? "unknown"}`;
  return join(REQUESTS_DIR, SESSION_DIR_NAME, `requests-${base}.log`);
}

// ============================================================
// Network error detail extraction
//
// Node's fetch throws `TypeError: fetch failed` whose real cause
// (ECONNREFUSED / ENOTFOUND / ETIMEDOUT / TLS cert errors, ...) is
// hidden in `err.cause`. The OpenAI-style SDKs then wrap it into
// `APIConnectionError` with a generic "Connection error." message.
// Walk the cause chain so TUI notifications and logs show the
// specific failure instead of the generic wrapper message.
// ============================================================

interface CodedError extends Error {
  code?: string | number;
  errno?: string;
  syscall?: string;
  address?: string;
  port?: number | string;
  hostname?: string;
  cause?: unknown;
}

/** Messages that carry no diagnostic value; the real cause is in `cause`. */
const GENERIC_NETWORK_MESSAGES = new Set([
  "fetch failed",
  "Failed to fetch",
  "failed to fetch",
  "Connection error.",
  "connection error",
  "Request failed",
  "request failed",
  "Network Error",
  "network error",
  "NetworkError",
  "socket hang up",
]);

/** Format one error level into a short diagnostic string, or null when generic. */
function formatErrorDetail(e: CodedError): string | null {
  const code = e.code != null ? String(e.code) : e.errno;
  // Numeric codes are DOMException status codes (0/20 = abort), not network diagnostics
  const hasCode = !!code && code !== "ERR_FETCH_FAILED" && code !== "UND_ERR_REQ_INIT" && !/^\d+$/.test(code);
  const msg = (e.message || "").trim();

  if (msg && !GENERIC_NETWORK_MESSAGES.has(msg)) {
    // Messages like "connect ETIMEDOUT 1.2.3.4:443" / "getaddrinfo ENOTFOUND host"
    // already carry full detail; otherwise prepend the code for context
    // (e.g. TLS: "DEPTH_ZERO_SELF_SIGNED_CERT: unable to verify the first certificate").
    if (hasCode && !msg.includes(code as string)) return `${code}: ${msg}`;
    return msg;
  }
  if (hasCode) {
    const bits: string[] = [code as string];
    if (e.syscall) bits.push(e.syscall);
    const host = e.hostname || e.address;
    if (host) bits.push(e.address && e.port != null ? `${e.address}:${e.port}` : String(host));
    return bits.join(" ");
  }
  return null;
}

/**
 * Walk the `cause` chain and return the root-most specific description,
 * or null when every level is generic (e.g. a bare AbortError).
 */
function rootCauseDetail(err: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = err;
  let detail: string | null = null;
  while (current != null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string") {
      if (!GENERIC_NETWORK_MESSAGES.has(current)) detail = current;
      break;
    }
    if (typeof current !== "object") break;
    const d = formatErrorDetail(current as CodedError);
    if (d) detail = d; // keep walking: the root-most cause wins
    const next = (current as CodedError).cause;
    if (next === current) break;
    current = next;
  }
  return detail;
}

/** Full description for logs: "fetch failed → connect ETIMEDOUT 1.2.3.4:443". */
function describeNetworkError(err: unknown): string {
  const top = err instanceof Error && err.message ? err.message.trim() : "";
  const detail = rootCauseDetail(err);
  if (detail) {
    // "Error" is Node's default placeholder for empty messages — skip it
    if (!top || detail === top || top === "Error") return detail;
    return `${top} → ${detail}`;
  }
  return top || (err instanceof Error ? err.message : String(err));
}

function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const l = k.toLowerCase();
    if (l === "authorization" || l === "api-key" || l === "x-api-key" || l === "cookie") {
      out[k] = v.length > 12 ? v.slice(0, 8) + "..." + v.slice(-4) : "***";
    } else if (l === "set-cookie") {
      out[k] = v.replace(/([^=]+)=([^;]+)/g, "$1=***");
    } else if (l.startsWith("x-stainless")) {
      continue;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Serialized log writes. Appends used to be `appendFileSync`, which blocked the
 * TUI thread for every entry — and one provider request can be many megabytes.
 * Queue them instead and preserve order.
 */
let appendQueue: Promise<void> = Promise.resolve();
let nextSizeCheckAt = 0;

interface QueuedLogLine {
  file: string;
  line: string;
}

/** Entries pushed onto `appendQueue` but not written yet. */
const queuedLogLines: QueuedLogLine[] = [];

/**
 * Last-resort flush for a hard exit: async writes still in flight would
 * otherwise be lost, and the last request before a crash is exactly what the
 * log is for. `process.on("exit")` may only do synchronous work.
 */
function flushQueuedLogLinesSync(): void {
  if (queuedLogLines.length === 0) return;
  // `appendFileSync` is fine here: the process is already going away and there
  // is no TUI left to block.
  for (const item of queuedLogLines.splice(0)) {
    try {
      appendFileSync(item.file, item.line, "utf-8");
    } catch {
      /* best effort */
    }
  }
}
let exitFlushInstalled = false;

/**
 * Move the session log aside once it reaches `MAX_LOG_FILE_BYTES`, keeping one
 * previous generation (`<file>.1`). Runs on the write queue, so it never races
 * an in-flight append.
 */
function rotateLogIfNeeded(file: string): void {
  const now = Date.now();
  if (now < nextSizeCheckAt) return;
  nextSizeCheckAt = now + 5000;
  try {
    if (!existsSync(file) || statSync(file).size < MAX_LOG_FILE_BYTES) return;
    const rotated = `${file}.1`;
    rmSync(rotated, { force: true });
    renameSync(file, rotated);
    void pruneRequestLogs();
  } catch {
    /* best effort: a failed rotation only leaves the log large */
  }
}

interface LogFileInfo {
  path: string;
  size: number;
  mtimeMs: number;
}

let pruneInFlight: Promise<void> | undefined;
let lastPruneAt = 0;

async function collectLogFiles(dir: string, depth: number, out: LogFileInfo[]): Promise<void> {
  if (depth > 2) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectLogFiles(full, depth + 1, out);
    } else if (entry.isFile() && /\.log(?:\.1)?$/.test(entry.name)) {
      try {
        const st = await statAsync(full);
        out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        /* removed by another process while scanning */
      }
    }
  }
}

/**
 * Keep the whole requests directory under PI_REQUEST_LOG_TOTAL_MB (default 1024 MB).
 * Runs in the background so session_start never blocks the TUI; the oldest logs go first, and
 * logs of active sessions (current file or modified in the last five minutes) are kept.
 * Exported for tests and one-off cleanup.
 */
export async function pruneRequestLogs(options: { force?: boolean } = {}): Promise<void> {
  if (pruneInFlight) return pruneInFlight;
  if (!options.force && Date.now() - lastPruneAt < PRUNE_MIN_INTERVAL_MS) return;
  const run = (async () => {
    const files: LogFileInfo[] = [];
    await collectLogFiles(REQUESTS_DIR, 0, files);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    if (total <= MAX_TOTAL_LOG_BYTES) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const protectedFiles = new Set<string>();
    if (currentLogFile) {
      protectedFiles.add(currentLogFile);
      protectedFiles.add(`${currentLogFile}.1`);
    }
    const cutoff = Date.now() - PRUNE_MIN_FILE_AGE_MS;
    for (const file of files) {
      if (total <= MAX_TOTAL_LOG_BYTES) break;
      if (protectedFiles.has(file.path) || file.mtimeMs > cutoff) continue;
      try {
        await unlink(file.path);
        total -= file.size;
      } catch {
        /* already removed or inaccessible: try the next oldest */
      }
    }
  })();
  pruneInFlight = run;
  try {
    await run;
  } finally {
    if (pruneInFlight === run) pruneInFlight = undefined;
    lastPruneAt = Date.now();
  }
}

function appendLog(text: string): void {
  let file: string;
  let line: string;
  try {
    file = getLogFile();
    line = text.endsWith("\n") ? text : text + "\n";
    if (line.length > MAX_LOG_ENTRY_CHARS) {
      // Last line of defense: nothing the logger emits should dwarf an entry.
      const total = fmtBytes(Buffer.byteLength(line, "utf-8"));
      line = `${line.slice(0, MAX_LOG_ENTRY_CHARS)}\n... (entry truncated by request-logger, ${total} total)\n`;
    }
  } catch {
    return;
  }
  if (!exitFlushInstalled) {
    exitFlushInstalled = true;
    process.once("exit", flushQueuedLogLinesSync);
  }
  queuedLogLines.push({ file, line });
  appendQueue = appendQueue
    .then(async () => {
      const item = queuedLogLines.shift();
      if (!item) return;
      rotateLogIfNeeded(item.file);
      await appendFile(item.file, item.line, "utf-8");
    })
    .catch(() => {
      /* silent: a debug log must never break a request */
    });
}

/** Wait for queued log writes (tests, and shutdown). */
export function flushRequestLog(): Promise<void> {
  return appendQueue;
}

/** True if `err` is a user/SDK-initiated fetch abort — skip noisy TUI notifications. */
function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: number; message?: string };
  if (e.name === "AbortError") return true;
  // DOMException.ABORT_ERR === 20
  if (e.code === 20) return true;
  // Some Node fetch impls use these messages
  if (typeof e.message === "string" && /aborted/i.test(e.message)) {
    // Make sure it's not a network error that happens to contain "aborted"
    if (e.name === "Error" && /aborted/i.test(e.message)) return true;
  }
  return false;
}

// ============================================================
// FIFO queue: correlate before_provider_request → next fetch
// ============================================================
const pendingPayloads: { model: string }[] = [];

// ============================================================
// In-flight request tracking + stall warnings
// ============================================================
interface InflightEntry {
  url: string;
  model: string;
  start: number;        // fetch() call time
  headersAt: number;    // when response headers arrived (0 = not yet)
  phase: "awaiting_response" | "streaming";
  lastProgress: number; // last activity (headers arrived / chunk received)
  chunks: number;
  bytes: number;
  lastWarnAt: number;
}
const inflight = new Map<number, InflightEntry>();
let inflightSeq = 0;

// --- 自动重试检测（429-retry 插件在 fetch 层重试同一 URL） ---
let _lastProviderUrl: string | null = null;
let _retryCount = 0;
let _lastRetryAt = 0;

/** Periodically warn about provider requests that make no progress. */
function startStallMonitor(): void {
  const intervalMs = Math.max(5, Math.min(30, Math.floor(STALL_WARN_S / 2))) * 1000;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const e of inflight.values()) {
      const idle = (now - e.lastProgress) / 1000;
      if (idle >= STALL_WARN_S && now - e.lastWarnAt >= STALL_WARN_S * 1000) {
        e.lastWarnAt = now;
        const total = ((now - e.start) / 1000).toFixed(1);
        const phaseDesc = e.phase === "awaiting_response"
          ? "waiting for response headers (fetch not resolved)"
          : `streaming (${e.chunks} chunks, ${fmtBytes(e.bytes)} so far)`;
        appendLog(
          `[${new Date(now).toISOString()}] [WARN] request stalled: ${e.model} — ${e.url}` +
          `\n│ ${phaseDesc}, no progress for ${Math.floor(idle)}s, total ${total}s` +
          `\n│ last progress: ${e.phase === "awaiting_response" ? "request sent" : new Date(e.headersAt).toISOString()} (headers)` +
          (_retryCount > 0 && now - _lastRetryAt < STALL_WARN_S * 1000 * 2
            ? `\n│ NOTE: ${_retryCount} auto-retry(ies) of the same URL are in progress` +
              ` (likely 429-retry plugin waiting between retries — NOT a stuck stream)`
            : "") +
          `\n└─`
        );
      }
    }
  }, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
}

function dbgLog(line: string): void {
  if (!DEBUG) return;
  appendLog(`[${new Date().toISOString()}] [DBG] ${line}`);
}

let _lastMsgUpdateLog = 0;

function textLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    return content.reduce((sum: number, c: unknown) => {
      if (typeof c === "string") return sum + c.length;
      const t = (c as { text?: string })?.text;
      return sum + (typeof t === "string" ? t.length : 0);
    }, 0);
  }
  return 0;
}

/**
 * Debug-only: wrap the response body stream to record chunk timing.
 * A long gap between chunks means the server stopped pushing data.
 *
 * Uses a Proxy so only `response.body` property access is intercepted
 * (streaming SDK paths). Methods like text()/json()/clone() are bound to
 * the original response and keep working untouched. The underlying stream
 * is only locked (getReader) on the first read of the wrapped stream, so
 * non-streaming consumers never see a "Body has already been read" error.
 * Falls back to the original response on any error.
 */
function wrapStreamForDebug(response: Response, seq: number): Response {
  try {
    if (!response.body) return response;
    const entry = inflight.get(seq);
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let chunks = 0;
    let bytes = 0;
    // highWaterMark: 0 is critical: without it the stream spec calls pull()
    // once right after construction (desiredSize > 0) even with NO reader,
    // which would lock + drain the original response body and break the
    // SDK's text()/json() paths ("Body is unusable: Body has already been read").
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const t0 = Date.now();
        try {
          reader ??= response.body!.getReader();
          const { done, value } = await reader.read();
          const now = Date.now();
          if (done) {
            if (entry) {
              const total = ((now - entry.start) / 1000).toFixed(1);
              dbgLog(`stream_done: ${chunks} chunks, ${fmtBytes(bytes)}, total ${total}s`);
              inflight.delete(seq);
            }
            controller.close();
            return;
          }
          chunks++;
          bytes += value.byteLength;
          if (entry) entry.lastProgress = now;
          const gap = (now - t0) / 1000;
          if (gap >= 2) {
            // only log pauses >= 2s to keep the log readable
            dbgLog(`stream_chunk #${chunks} +${fmtBytes(value.byteLength)} after ${gap.toFixed(1)}s pause`);
          }
          controller.enqueue(value);
        } catch (err) {
          dbgLog(`stream_error: ${err instanceof Error ? err.message : String(err)}`);
          if (entry) inflight.delete(seq);
          controller.error(err);
        }
      },
      cancel(reason) {
        // A cancelled body (SDK stops at [DONE] or the user pressed Esc) never
        // reaches the `done` branch, so drop the in-flight entry here too -
        // otherwise the stall monitor keeps reporting a request that is gone.
        if (entry) inflight.delete(seq);
        reader?.cancel(reason).catch(() => {});
      },
    }, { highWaterMark: 0 });
    return new Proxy(response, {
      get(target, prop) {
        if (prop === "body") return wrapped;
        // Note: deliberately NO receiver — undici's getters (status, headers,
        // ok, url, ...) access private fields and would throw "Cannot read
        // private member #state" if invoked with the Proxy as `this`.
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  } catch { /* keep original response */ }
  return response;
}

// ============================================================
// Response usage / cache capture (always on)
//
// For 2xx streaming responses (SSE) the body is consumed by the provider
// SDK, so we can't read it without breaking the stream. Instead we tee the
// stream via a wrapping ReadableStream (same pattern as wrapStreamForDebug):
// each chunk is forwarded byte-identical while we scan complete SSE lines
// for usage/cache fields. The captured usage is appended to the request's
// RESPONSE log block after the stream closes, recording only token/cache
// counts — never dialogue content (matches the request-side redaction).
//
// Disabled with REQUEST_LOG_USAGE=0. Covers any provider whose responses
// pass through globalThis.fetch with Content-Type text/event-stream or a
// JSON body (OpenAI Responses/Completions, Anthropic, Mistral, WorkBuddy,
// Google via its SDK's fetch, ...). Providers that bypass fetch (e.g. AWS
// Bedrock SDK) won't be captured here — their usage still reaches pi via the
// provider's own stream and is recorded in the session file.
// ============================================================
const CAPTURE_USAGE = process.env.REQUEST_LOG_USAGE !== "0";

// Known token/cache field names across providers (union; we record whichever
// the backend actually returns, so missing-field diagnostics are visible).
// OpenAI Responses: usage.{input_tokens,output_tokens,total_tokens,
//   input_tokens_details.{cached_tokens,cache_write_tokens},
//   output_tokens_details.reasoning_tokens}
// OpenAI Completions: usage.{prompt_tokens,completion_tokens,total_tokens,
//   cached_tokens,prompt_cache_hit_tokens,
//   prompt_tokens_details.{cached_tokens,cache_write_tokens},
//   completion_tokens_details.reasoning_tokens}
// Anthropic: usage.{input_tokens,output_tokens,cache_read_input_tokens,
//   cache_creation_input_tokens,cache_creation.ephemeral_1h_input_tokens,
//   output_tokens_details.thinking_tokens}
// Mistral: usage.{prompt_tokens,completion_tokens,prompt_tokens_details.cachedTokens}
// Google: usageMetadata.{promptTokenCount,candidatesTokenCount,
//   cachedContentTokenCount,thoughtsTokenCount,totalTokenCount}
// Bedrock: usage.{inputTokens,outputTokens,totalTokens,
//   cacheReadInputTokens,cacheWriteInputTokens}
// WorkBuddy: usage.{prompt_tokens,completion_tokens,total_tokens,
//   prompt_cache_hit_tokens,prompt_cache_write_tokens,
//   cache_creation_input_tokens}
const USAGE_FIELD_KEYS = new Set([
  // raw token totals
  "prompt_tokens", "completion_tokens", "total_tokens",
  "input_tokens", "output_tokens", "inputTokens", "outputTokens", "totalTokens",
  "promptTokenCount", "candidatesTokenCount", "thoughtsTokenCount", "totalTokenCount",
  // cache read (hits)
  "cached_tokens", "prompt_cache_hit_tokens", "cache_read_input_tokens",
  "cacheReadInputTokens", "cachedContentTokenCount",
  // cache write (creation)
  "cache_write_tokens", "prompt_cache_write_tokens", "cache_creation_input_tokens",
  "cacheWriteInputTokens",
  // cache write split (Anthropic 1h)
  "cache_creation",
  "ephemeral_1h_input_tokens",
  // reasoning/thinking
  "reasoning_tokens", "thinking_tokens",
  // nested detail containers (kept so the raw dump shows their presence)
  "input_tokens_details", "output_tokens_details", "prompt_tokens_details",
  "completion_tokens_details", "promptTokensDetails",
  // cache miss split (WorkBuddy/DeepSeek report hit+miss explicitly)
  "prompt_cache_miss_tokens", "prompt_cache_write_tokens",
  // thinking split (WorkBuddy spells it completion_thinking_tokens)
  "completion_thinking_tokens",
  // billing meter (WorkBuddy: credit + quota{percent,reset_at,shared_models})
  // — the only place the upstream exposes what the request actually cost.
  "credit", "quota", "percent", "reset_at", "shared_models",
]);

/** True if a parsed SSE data object plausibly carries usage/cache info. */
function hasUsageSignal(obj: unknown): boolean {
  if (!obj || typeof obj !== "object") return false;
  // Direct usage block: { usage: {...} } (OpenAI/Anthropic/Mistral/WorkBuddy)
  const usage = (obj as { usage?: unknown }).usage;
  if (usage && typeof usage === "object") return true;
  // Google: top-level usageMetadata
  if ((obj as { usageMetadata?: unknown }).usageMetadata) return true;
  // Bedrock: top-level metadata.usage
  const meta = (obj as { metadata?: { usage?: unknown } }).metadata;
  if (meta && typeof meta === "object" && (meta as { usage?: unknown }).usage) return true;
  // OpenAI Responses response.completed carries response.usage
  const resp = (obj as { response?: { usage?: unknown } }).response;
  if (resp && typeof resp === "object" && (resp as { usage?: unknown }).usage) return true;
  return false;
}

/**
 * Flatten an object's numeric/leaf fields into {path: value} pairs, limited
 * to usage/cache-relevant keys. Returns the minimal projection so the log
 * line stays compact and content-free (only counts, never text).
 */
function flattenUsage(obj: unknown, prefix = "", out: Record<string, number | string> = {}): Record<string, number | string> {
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v != null && typeof v === "object") {
      // Only descend into known detail containers (avoid dumping arbitrary
      // nested content — keeps the projection to token counts only).
      if (USAGE_FIELD_KEYS.has(k) || k === "usage" || k === "usageMetadata" || k === "metadata" || k === "response") {
        flattenUsage(v, path, out);
      }
      continue;
    }
    if (USAGE_FIELD_KEYS.has(k) && (typeof v === "number" || typeof v === "string")) {
      out[path] = v;
    }
  }
  return out;
}

/** Format the captured usage projection as compact `key=value` log lines. */
function formatCapturedUsage(flat: Record<string, number | string>): string {
  if (Object.keys(flat).length === 0) return "";
  const entries = Object.entries(flat)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`);
  return entries.join(", ");
}

/**
 * Wrap a 2xx response so its SSE/JSON body is teed for usage capture without
 * breaking the consumer's stream. Mirrors wrapStreamForDebug's pull-based
 * ReadableStream + Proxy pattern (highWaterMark:0 so the body is only locked
 * on first read). Scans complete `data:` lines; on stream close, appends a
 * `USAGE` log block with the last seen usage projection + raw JSON dump.
 */
function wrapStreamForUsage(response: Response, requestTs: string, model: string): Response {
  try {
    if (!response.body) return response;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    // One persistent decoder across chunks: decode(..., { stream: true }) carries
    // unfinished multi-byte UTF-8 sequences between reads, so non-ASCII content
    // (e.g. CJK dialogue) survives chunk boundaries in the scanned text. The
    // forwarded bytes are untouched — only the scan path sees decoded text.
    const decoder = new TextDecoder();
    let buffer = "";
    let lastFlat: Record<string, number | string> = {};
    let lastRaw: unknown = null;       // last usage-bearing chunk (raw)
    let rawBytes = 0;
    let sawUsage = false;
    let flushed = false;

    // The consumer (OpenAI SDK) stops iterating at `[DONE]` and CANCELS the
    // stream without ever reaching our `done` branch — so a flush that lives
    // only in `pull()` never runs and the RESPONSE block keeps its
    // "capturing from stream" placeholder forever. Flush from every terminal
    // path (done / cancel / error), once.
    function flushUsage(): void {
      if (flushed || !sawUsage) return;
      flushed = true;
      try {
        appendUsageLog(requestTs, model, lastFlat, lastRaw, rawBytes);
      } catch { /* logging must never break the stream */ }
    }

    const wrapped = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            reader ??= response.body!.getReader();
            const { done, value } = await reader.read();
            if (done) {
              // Flush any trailing buffered line.
              if (buffer.trim()) scanLine(buffer);
              buffer = "";
              flushUsage();
              controller.close();
              return;
            }
            rawBytes += value.byteLength;
            buffer += decoder.decode(value, { stream: true });
            // Process complete lines, keep the trailing partial in buffer.
            let nl: number;
            while ((nl = buffer.indexOf("\n")) !== -1) {
              const line = buffer.slice(0, nl);
              buffer = buffer.slice(nl + 1);
              scanLine(line);
            }
            controller.enqueue(value);
          } catch (err) {
            // Still try to log what we captured before the error.
            flushUsage();
            controller.error(err);
          }
        },
        cancel(reason) {
          // Normal end of an SSE stream: the SDK got `[DONE]` and cancelled.
          flushUsage();
          reader?.cancel(reason).catch(() => {});
        },
      },
      { highWaterMark: 0 },
    );

    function scanLine(line: string): void {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        return; // not JSON SSE (some providers send plain frames)
      }
      if (!hasUsageSignal(parsed)) return;
      sawUsage = true;
      lastRaw = parsed;
      lastFlat = flattenUsage(parsed);
    }

    return new Proxy(response, {
      get(target, prop) {
        if (prop === "body") return wrapped;
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  } catch {
    return response;
  }
}

/** Append the captured usage block to the log (compact, content-free). */
function appendUsageLog(requestTs: string, model: string, flat: Record<string, number | string>, raw: unknown, rawBytes: number): void {
  const usageLine = formatCapturedUsage(flat);
  // Dump the raw usage-bearing chunk too, so field-name mismatches (e.g. a
  // backend returning an undocumented cache-write field) are visible. Truncate
  // the JSON to keep the log bounded; usage chunks are tiny (<2KB typically).
  let rawDump = "";
  try {
    rawDump = JSON.stringify(raw);
  } catch {
    rawDump = "(unserializable)";
  }
  if (rawDump.length > 4096) rawDump = rawDump.slice(0, 4096) + "\u2026";
  appendLog(
    `[${requestTs}] USAGE ${model} (stream ${fmtBytes(rawBytes)}, ${usageLine ? "captured" : "no-usage-field"})` +
    (usageLine ? `\n│ ${usageLine}` : "") +
    `\n│ raw: ${rawDump}` +
    `\n└─`,
  );
}

// ============================================================
// TUI notification for non-2xx provider errors
// ============================================================
let _tuiCtx: ExtensionContext | null = null;
let _lastErrorBody = "";

function formatErrorForTui(status: number, body: string, maxLen = 200): string {
  if (!body) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(body);
    const msg = parsed.error?.message || parsed.error || parsed.message || "";
    if (msg && typeof msg === "string") {
      const cleaned = sanitizeError(msg);
      if (cleaned.length <= maxLen) return `HTTP ${status}: ${cleaned}`;
      return `HTTP ${status}: ${cleaned.slice(0, maxLen)}…`;
    }
  } catch { /* not JSON */ }
  const cleaned = sanitizeError(body.trim());
  if (cleaned.length <= maxLen) return `HTTP ${status}: ${cleaned}`;
  return `HTTP ${status}: ${cleaned.slice(0, maxLen)}…`;
}

/**
 * pi retries these HTTP statuses itself (packages/ai/src/utils/provider-retry.ts):
 * 408, 409, 429 and 5xx, unless the server sets `x-should-retry`.
 *
 * Since pi 1.6.1 `after_provider_response` also fires for HTTP errors and for every
 * retried attempt, so one failing request can report the same status several times.
 * Retried failures get no toast: pi shows the retry and, if it stays broken, the final
 * provider error in the chat. Only terminal errors are worth an immediate notification.
 */
function willBeRetried(status: number, headers: Record<string, string> | undefined): boolean {
  const hint = headers?.["x-should-retry"];
  if (hint === "true") return true;
  if (hint === "false") return false;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** Show the same terminal provider error at most once per minute (duplicate events are possible). */
const ERROR_NOTICE_DEDUPE_MS = 60_000;
const recentErrorNotices = new Map<string, number>();
function markErrorNotified(status: number, body: string): boolean {
  const now = Date.now();
  for (const [key, at] of recentErrorNotices) {
    if (now - at >= ERROR_NOTICE_DEDUPE_MS) recentErrorNotices.delete(key);
  }
  const key = `${status}|${body.slice(0, 512)}`;
  if (recentErrorNotices.has(key)) return false;
  recentErrorNotices.set(key, now);
  return true;
}

const recentLogs = new Set<string>();
function markLogged(key: string): boolean {
  if (recentLogs.has(key)) return false;
  recentLogs.add(key);
  if (recentLogs.size > 20) {
    const first = recentLogs.values().next().value;
    if (first) recentLogs.delete(first);
  }
  return true;
}

// ============================================================
// Intercept fetch via Object.defineProperty
// ============================================================

/** The real fetch this interceptor bottoms out at; never replaced. */
const _underlyingFetch = globalThis.fetch;
/**
 * Outermost wrapper somebody else installed with `globalThis.fetch = ...`.
 *
 * The idiomatic wrap pattern is `const orig = fetch; fetch = (…a) => orig(…a)`,
 * which captures THIS interceptor as `orig`. Such a wrapper therefore belongs
 * ABOVE us: assigning it to `_underlyingFetch` put it underneath its own `orig`
 * and every request recursed until the stack blew up (RangeError after ~1200
 * frames). Keep the chain acyclic instead: caller → assigned wrapper →
 * interceptedFetch → the real fetch.
 */
let _assignedFetch: typeof fetch | null = null;
/** Single interceptor instance, so `fetch === fetch` and identity checks hold. */
let _interceptedFetch: typeof fetch | null = null;

if (typeof _underlyingFetch === "function") {
  Object.defineProperty(globalThis, "fetch", {
    get() {
      if (_assignedFetch) return _assignedFetch;
      if (_interceptedFetch) return _interceptedFetch;
      _interceptedFetch = async function interceptedFetch(
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> {
        const ts = new Date().toISOString();
        const url = (typeof input === "string" ? input : input instanceof URL ? input.href : input.url) as string;
        const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();

        // Provider inference is a POST/PUT/PATCH, but other fetches can run between
        // `before_provider_request` and the real request. In particular the opencode
        // provider probes its Bun sidecar with GET /healthz before every request when
        // the 30s availability cache expires. The queue is only a marker, not tied to
        // a URL, so an unconditional shift() lets that probe consume the provider
        // payload and hides the following real request from the log. Only a body-
        // carrying method may claim a queued provider payload.
        const isHealthProbe = /\/healthz?(?:[?#]|$)/i.test(url);
        const canCarryProviderBody = method === "POST" || method === "PUT" || method === "PATCH";
        const payload = canCarryProviderBody && !isHealthProbe ? (pendingPayloads.shift() ?? null) : null;
        const isProviderReq = payload !== null;

        let bodySize = 0;
        // String bodies are measured in UTF-16 code units, which is O(1) and a
        // lower bound for the UTF-8 byte length. That is enough to decide
        // whether a body is small enough to decode; measuring 16 MB of UTF-8
        // exactly would itself be a per-request stall.
        let bodySizeIsLowerBound = false;
        if (init?.body) {
          if (typeof init.body === "string") {
            bodySize = init.body.length;
            bodySizeIsLowerBound = true;
          } else if (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)) {
            bodySize = (init.body as ArrayBufferView).byteLength || (init.body as ArrayBuffer).byteLength;
          }
        }

        let headers: Record<string, string> = {};
        if (init?.headers) {
          if (typeof (init.headers as Headers).forEach === "function") {
            (init.headers as Headers).forEach((v, k) => { headers[k] = v; });
          } else if (Array.isArray(init.headers)) {
            for (const [k, v] of init.headers) headers[k] = v;
          } else {
            headers = { ...(init.headers as Record<string, string>) };
          }
        }
        if (input instanceof Request) {
          input.headers.forEach((v, k) => { if (!headers[k]) headers[k] = v; });
        }
        headers = sanitizeHeaders(headers);

        const dedupKey = `${method} ${url} @ ${ts.slice(0, 19)}`;
        const isDuplicate = !markLogged(dedupKey);

        const safeUrl = sanitizeUrl(url);
        const fetchStartAt = Date.now();
        const seq = ++inflightSeq;

        // 自动重试检测：非 provider 请求但 URL 与最近一次 provider 请求相同，
        // 说明是 429-retry 等插件在 fetch 层重试（SDK 感知不到，TUI 无提示）。
        if (!isProviderReq && !isDuplicate && _lastProviderUrl && url === _lastProviderUrl) {
          _retryCount++;
          _lastRetryAt = Date.now();
          appendLog(
            `[${ts}] [WARN] auto-retry #${_retryCount}: ${method} ${safeUrl}` +
            ` (same URL as last provider request — 429-retry plugin retrying; SDK is still waiting)`
          );
        }

        if (isProviderReq && !isDuplicate) {
          _lastProviderUrl = url;
          _retryCount = 0;
          inflight.set(seq, {
            url: safeUrl,
            model: payload?.model ?? "?",
            start: fetchStartAt,
            headersAt: 0,
            phase: "awaiting_response",
            lastProgress: fetchStartAt,
            chunks: 0,
            bytes: 0,
            lastWarnAt: 0,
          });
          const headerLines = Object.entries(headers)
            .map(([k, v]) => `    ${k.padEnd(24)} ${v}`)
            .join("\n");

          // Build request-body section: REDACTED — strip dialogue, keep counts/sizes.
          let bodySection = "";
          // Decoding a multi-megabyte body (Buffer copy + string round trip) is
          // itself a TUI-thread stall, so skip it once the sent size is already
          // over the parse limit. Redaction below only ever needed the size.
          const skipDecode = bodySize > MAX_PARSE_BODY_CHARS;
          const rawBody = skipDecode ? null : decodeProviderBody(init?.body, headers);
          if (rawBody) {
            const decodedSize = Buffer.byteLength(rawBody, "utf-8");
            let formatted: string;
            let redactedSize = decodedSize;
            let metaNote = "";
            if (decodedSize > MAX_PARSE_BODY_CHARS) {
              // Parsing (and then pretty-printing) a multi-megabyte body blocks
              // the TUI thread for hundreds of ms per request. The payload is
              // nearly all image/ciphertext bytes, so keep only its size.
              formatted = `[body not parsed: ${fmtBytes(decodedSize)} exceeds the ${fmtBytes(MAX_PARSE_BODY_CHARS)} parse limit]`;
              redactedSize = formatted.length;
              metaNote = ", raise PI_REQUEST_LOG_MAX_PARSE_MB to inspect";
            } else {
              try {
                const parsed = JSON.parse(rawBody);
                const redacted = redactPayload(parsed);
                formatted = JSON.stringify(redacted, null, 2);
                const msgCount = (redacted as any)?.context?.messages?.length ?? (redacted as any)?.messages?.length;
                const toolCount = (redacted as any)?.context?.tools?.length ?? (redacted as any)?.tools?.length;
                const parts: string[] = [];
                if (msgCount !== undefined) parts.push(`${msgCount} msgs`);
                if (toolCount !== undefined) parts.push(`${toolCount} tools`);
                if (parts.length) metaNote = `, ${parts.join(", ")}`;
              } catch {
                formatted = `[REDACTED non-JSON body ${fmtBytes(decodedSize)}]`;
              }
            }
            if (formatted.length > MAX_LOG_BODY_CHARS) {
              formatted =
                `${formatted.slice(0, MAX_LOG_BODY_CHARS)}\n... (truncated, ${fmtBytes(Buffer.byteLength(formatted, "utf-8"))} total)`;
            }
            redactedSize = Buffer.byteLength(formatted, "utf-8");
            bodySection = `│ body (redacted, ${fmtBytes(decodedSize)} -> ${fmtBytes(redactedSize)}${metaNote}):\n` +
              formatted.split("\n").map((l) => `    ${l}`).join("\n");
          } else if (bodySize > 0) {
            const size = `${fmtBytes(bodySize)}${bodySizeIsLowerBound ? "+" : ""}`;
            const note = skipDecode ? ` (not decoded: over the ${fmtBytes(MAX_PARSE_BODY_CHARS)} parse limit)` : "";
            bodySection = `│ body:\n    body_size                ${size}${note}`;
          }

          const block = [
            `[${ts}] REQUEST ${method} ${safeUrl}`,
            `│ header:`,
            headerLines,
            bodySection,
            `└─`,
          ].filter(Boolean).join("\n");

          appendLog(block);
          dbgLog(`fetch_start: ${method} ${safeUrl} model=${payload?.model ?? "?"} body=${bodySize ? fmtBytes(bodySize) : "none"}`);
        }

        try {
          let response = await _underlyingFetch.call(globalThis, input, init);

          const headersAt = Date.now();
          const ttfbStr = ((headersAt - fetchStartAt) / 1000).toFixed(2);
          if (isProviderReq && !isDuplicate) {
            const entry = inflight.get(seq);
            if (entry) {
              entry.headersAt = headersAt;
              entry.lastProgress = headersAt;
              entry.phase = "streaming";
              // Non-debug: only monitor the "no headers yet" phase — without
              // chunk tracking a long but healthy stream would false-positive.
              if (!DEBUG) inflight.delete(seq);
            }
            dbgLog(`response_headers: status=${response.status} ttfb=${ttfbStr}s`);
          }

          // Log original 429 (opencode.ai) — response is passed through untouched
          const isRateLimited = response.status === 429 && url.includes("opencode.ai");
          if (isRateLimited) {
            const seconds = parseRetryAfter(
              response.headers.get("retry-after"),
              response.headers.get("retry-after-ms"),
            );
            const limitMs = seconds != null && seconds > 0 ? seconds * 1000 : 60_000;
            const timeStr = formatTime(Math.ceil(limitMs / 1000));
            // codex-style wall clock: "resets at 14:30 (in 8h 7m 17s)"
            const resetNote =
              seconds != null && seconds > 0
                ? `resets at ${formatResetAt(new Date(Date.now() + seconds * 1000))} (in ${timeStr})`
                : `resets in ${timeStr}`;

            // Extract the provider's error type (e.g. FreeUsageLimitError / GoUsageLimitError)
            // for the log summary. The SDK classifies these markers as non-retryable limits.
            let errType = "unknown";
            try {
              const cloned = response.clone();
              const txt = await cloned.text();
              const m = txt.match(/\b([A-Za-z]*UsageLimitError|insufficient_quota)\b/);
              if (m) errType = m[1];
            } catch { /* ignore unreadable body */ }

            if (isProviderReq && !isDuplicate) {
              const respHeaders: Record<string, string> = {};
              response.headers.forEach((v, k) => { respHeaders[k] = v; });
              const rhLines = Object.entries(respHeaders)
                .map(([k, v]) => `    ${k.padEnd(24)} ${v}`)
                .join("\n");
              appendLog(
                `[${ts}] RESPONSE 429 ttfb ${ttfbStr}s (${errType}, ${resetNote}; passed through — 429-retry plugin handles retries)` +
                `\n│ header:\n${rhLines}\n└─`
              );
            }
          }

          // Log all provider responses (429 included — body cached for TUI notification)
          if (isProviderReq && !isDuplicate) {
            const respHeaders: Record<string, string> = {};
            response.headers.forEach((v, k) => { respHeaders[k] = v; });

            const rhLines = Object.entries(respHeaders).length > 0
              ? Object.entries(respHeaders).map(([k, v]) => `    ${k.padEnd(24)} ${v}`).join("\n")
              : "    (none)";

            // For non-2xx responses, clone and read the response body for diagnostics
            let bodySection = "";
            if (response.status < 200 || response.status >= 300) {
              try {
                const cloned = response.clone();
                const bodyText = await cloned.text();
                const MAX_BODY_CHARS = 8192;

                // Try to pretty-print JSON first (parse full body, then truncate formatted output)
                let display: string;
                try {
                  const parsed = JSON.parse(bodyText);
                  display = JSON.stringify(parsed, null, 2);
                } catch {
                  // Not valid JSON — use raw text directly
                  display = bodyText;
                }

                // Truncate the final display string
                if (display.length > MAX_BODY_CHARS) {
                  display = display.slice(0, MAX_BODY_CHARS) + `\n... (truncated, ${fmtBytes(display.length)} total)`;
                }

                bodySection = `\n│ body:\n` + display.split("\n").map(l => `    ${l}`).join("\n");

                // Cache body for after_provider_response TUI notification
                _lastErrorBody = bodyText;
              } catch (bodyErr) {
                bodySection = `\n│ body: (failed to read: ${bodyErr instanceof Error ? bodyErr.message : String(bodyErr)})`;
              }
            }

            // For 2xx streaming responses, hint that usage will be captured
            // when the stream closes (the USAGE block is appended later).
            let usageHint = "";
            if (response.status >= 200 && response.status < 300 && CAPTURE_USAGE) {
              const ct = respHeaders["content-type"] || respHeaders["Content-Type"] || "";
              if (ct.includes("event-stream") || ct.includes("json") || ct.includes("text/")) {
                usageHint = `\n│ usage: (capturing from stream — appended on close)`;
              }
            }

            appendLog(
              `[${ts}] RESPONSE ${response.status} (ttfb ${ttfbStr}s)` +
              `\n│ header:\n${rhLines}` +
              bodySection +
              usageHint +
              `\n└─`
            );
          }

          // Wrap the response stream for in-flight diagnostics / usage capture.
          // Both wrappers are pull-based tees (highWaterMark:0) that forward
          // every byte untouched, so they compose safely when chained:
          //   2xx non-DEBUG:  wrapStreamForUsage   (usage/cache capture, always on)
          //   2xx DEBUG:      wrapStreamForUsage → wrapStreamForDebug (usage + timing)
          //   non-2xx DEBUG:  wrapStreamForDebug  (timing only)
          // The always-on stall monitor only needs headers, so it works either way.
          if (isProviderReq && !isDuplicate && response.status >= 200 && response.status < 300) {
            if (CAPTURE_USAGE && response.body) {
              response = wrapStreamForUsage(response, ts, payload?.model ?? "?");
            }
            if (DEBUG) {
              response = wrapStreamForDebug(response, seq);
            }
          } else if (DEBUG && isProviderReq && !isDuplicate) {
            response = wrapStreamForDebug(response, seq);
          }

          return response;
        } catch (err) {
          if (isProviderReq && !isDuplicate) {
            // Include the root cause (err.cause chain) instead of the generic
            // "fetch failed"/"Connection error." wrapper messages.
            const elapsed = ((Date.now() - fetchStartAt) / 1000).toFixed(1);
            const errMsg = describeNetworkError(err);
            appendLog(`[${ts}] FETCH ERROR after ${elapsed}s: ${sanitizeError(errMsg)}`);
            inflight.delete(seq);
            const aborted = isAbortError(err);
            if (DEBUG) {
              const e = err as { name?: string; code?: string };
              dbgLog(`fetch_error: name=${e?.name ?? ""} code=${e?.code ?? ""} aborted=${aborted} elapsed=${elapsed}s`);
              if (aborted) dbgLog("fetch aborted by user (AbortError / Esc / Ctrl+C)");
            }
            // Skip TUI notification for user-initiated aborts (Esc/Ctrl+C).
            // The error is still written to the log file for diagnostics.
            if (!aborted) {
              try {
                _tuiCtx?.ui.notify(sanitizeError(errMsg), "error");
              } catch {
                /* ctx went stale (session replaced while the fetch was in
                   flight) - never let the notification mask the real error */
              }
            }
          }
          throw err;
        }
      };
      return _interceptedFetch;
    },
    set(v) {
      // Rebasing (see `_assignedFetch`): a wrapper that captured this interceptor
      // as its `orig` goes on top of it. Non-functions are ignored so a bad
      // assignment cannot break every later request; assigning the interceptor
      // itself is the "unwrap" direction and drops the overlay.
      if (typeof v !== "function") return;
      if (v === _interceptedFetch) {
        _assignedFetch = null;
        return;
      }
      if (v === _assignedFetch) return;
      _assignedFetch = v;
    },
    configurable: true,
    enumerable: true,
  });
}

// ============================================================
// Extension entry point
// ============================================================
export default function (pi: ExtensionAPI): void {
  // Ensure base requests directory exists
  try {
    if (!existsSync(REQUESTS_DIR)) mkdirSync(REQUESTS_DIR, { recursive: true });
  } catch { /* ignore */ }

  // Warn about provider requests that make no progress (always on, cheap)
  startStallMonitor();

  // Track ctx for TUI notifications
  pi.on("before_provider_request", (event, ctx) => {
    _tuiCtx = ctx;

    let model = "";
    try {
      const body = event.payload as Record<string, unknown>;
      if (body?.model) model = String(body.model);
    } catch { /* ignore */ }
    pendingPayloads.push({ model: model || "?" });
    dbgLog(`provider_request queued: model=${model || "?"} pending=${pendingPayloads.length}`);
  });

  // after_provider_response: show TUI notification for non-2xx provider HTTP responses
  // Fires after HTTP response received, before stream consumed — body already cached by fetch interceptor.
  // Since pi 1.6.1 it also fires for error responses and for each retried attempt (see willBeRetried).
  pi.on("after_provider_response", (event, ctx) => {
    _tuiCtx = ctx;
    dbgLog(`after_provider_response: status=${event.status} (handler fired)`);

    if (event.status >= 200 && event.status < 300) {
      _lastErrorBody = "";
      return;
    }

    const body = _lastErrorBody;
    _lastErrorBody = "";

    if (willBeRetried(event.status, event.headers)) {
      dbgLog(`after_provider_response: status=${event.status} will be retried — no toast`);
      return;
    }

    const message = formatErrorForTui(event.status, body);
    if (!markErrorNotified(event.status, message)) {
      dbgLog(`after_provider_response: duplicate error toast suppressed (${event.status})`);
      return;
    }
    ctx.ui.notify(message, "error");
  });

  // Log session start — create per-session file.
  // 命名与 pi session 文件完全一致（<ts>_<sessionId>.jsonl），保留 requests- 前缀：
  // requests-<ts>_<sessionId>.log。直接用 session 文件 basename 派生，
  // 保证时间戳/id 与 session 文件零偏差。
  pi.on("session_start", (_event, ctx) => {
    _tuiCtx = ctx;
    const sessionDir = join(REQUESTS_DIR, SESSION_DIR_NAME);
    if (!existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true });

    // 优先从 session 文件派生；临时/内存会话无文件时回退为手工拼接
    currentLogFile = buildRequestLogPath(
      ctx.sessionManager.getSessionFile(),
      ctx.sessionManager.getSessionId(),
    );

    appendLog(`[${new Date().toISOString()}] SESSION START (session_id=${ctx.sessionManager.getSessionId()}, cwd=${CWD})`);
    void pruneRequestLogs();
    if (DEBUG) {
      appendLog(`[${new Date().toISOString()}] [DBG] request-logger debug mode ON (REQUEST_LOG_DEBUG=1)`);
      appendLog(`[${new Date().toISOString()}] [DBG] stall warning threshold: ${STALL_WARN_S}s (REQUEST_LOG_STALL_S)`);
    }
  });

  // --- Debug-only: pi lifecycle timeline -------------------------
  // Helps distinguish "stuck waiting on the network" from "stuck inside pi"
  // (retry backoff sleep, compaction, tool execution, another extension).
  if (DEBUG) {
    pi.on("input", (event) => {
      dbgLog(`input: "${(event.text ?? "").slice(0, 100)}" (source=${event.source})`);
    });
    pi.on("before_agent_start", (event) => {
      // 1.2.0: BeforeAgentStartEvent 是按 messageType 判别的 union。custom 分支是
      // pi.sendMessage(..., { triggerTurn: true }) 触发的 run，没有 prompt 字段。
      if (event.messageType === "user") {
        dbgLog(`agent_start: prompt="${(event.prompt ?? "").slice(0, 100)}"`);
      } else {
        dbgLog(`agent_start: custom message (customType=${event.message.customType})`);
      }
    });
    pi.on("agent_end", (event) => {
      const last: any = event.messages[event.messages.length - 1];
      dbgLog(`agent_end: last=${last?.role} stopReason=${last?.stopReason ?? ""} error=${last?.errorMessage ?? ""}`);
    });
    pi.on("agent_settled", () => dbgLog("agent_settled"));
    pi.on("turn_start", (event) => dbgLog(`turn_start: #${event.turnIndex}`));
    pi.on("turn_end", (event) => {
      const m: any = event.message;
      dbgLog(`turn_end: #${event.turnIndex} stopReason=${m?.stopReason ?? ""} error=${m?.errorMessage ?? ""}`);
    });
    pi.on("message_start", (event) => dbgLog(`message_start: role=${event.message.role}`));
    pi.on("message_update", (event) => {
      // Throttled to 5s so token-by-token streaming doesn't flood the log.
      const now = Date.now();
      if (now - _lastMsgUpdateLog >= 5000) {
        _lastMsgUpdateLog = now;
        const m: any = event.message;
        dbgLog(`message_update: content=${textLength(m.content)} chars${m.usage ? ` usage=${JSON.stringify(m.usage)}` : ""}`);
      }
    });
    pi.on("message_end", (event) => {
      const m: any = event.message;
      dbgLog(`message_end: role=${m.role} stopReason=${m.stopReason ?? ""} error=${m.errorMessage ?? ""}`);
    });
    pi.on("tool_execution_start", (event) => dbgLog(`tool_start: ${event.toolName}`));
    pi.on("tool_execution_end", (event) => dbgLog(`tool_end: ${event.toolName} isError=${event.isError}`));
  }

  // Log model switches
  pi.on("model_select", (event, ctx) => {
    _tuiCtx = ctx;
    const modelStr = `${event.model.provider}/${event.model.id}`;
    appendLog(`[${new Date().toISOString()}] MODEL ${modelStr} (${event.source})`);
  });
}

