// fetch-interceptor tests for request-logger.ts.
// run: node --experimental-strip-types test/request-logger.test.mts
//
// Focus: the shape of the `globalThis.fetch` accessor the extension installs.
// A third-party wrapper written as `const orig = fetch; fetch = w` captures this
// interceptor as `orig`; storing `w` as the underlying fetch put it below its own
// `orig`, so every request recursed (RangeError after ~1200 frames).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

// Keep the log files out of the real agent dir: REQUESTS_DIR is derived from
// os.homedir() when the module is imported.
const tempHome = "/tmp/rl-fetch-test-home";
rmSync(tempHome, { recursive: true, force: true });
process.env.HOME = tempHome;

const SSE_USAGE = [
	'data: {"choices":[{"delta":{"content":"hi"}}]}',
	"",
	'data: {"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}',
	"",
	"data: [DONE]",
	"",
	"",
].join("\n");

let stubCalls = 0;
const stubFetch = (async () => {
	stubCalls++;
	return new Response(SSE_USAGE, { status: 200, headers: { "content-type": "text/event-stream" } });
}) as unknown as typeof fetch;

const realFetch = globalThis.fetch;
globalThis.fetch = stubFetch;

const mod = await import("../request-logger.ts");

const handlers = new Map<string, (event: any, ctx: any) => unknown>();
mod.default({
	on(event: string, handler: (event: any, ctx: any) => unknown) {
		handlers.set(event, handler);
	},
} as any);

const fakeCtx = {
	sessionManager: { getSessionFile: () => undefined, getSessionId: () => "test-session" },
	cwd: "/tmp",
	hasUI: false,
	mode: "print",
	ui: { notify() {} },
};

handlers.get("session_start")!({ type: "session_start", reason: "startup" }, fakeCtx);

function logFiles(): string[] {
	const root = join(tempHome, ".pi", "agent", "requests");
	if (!existsSync(root)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const full = join(root, entry.name);
		if (entry.isDirectory()) {
			for (const file of readdirSync(full)) if (file.endsWith(".log")) out.push(join(full, file));
		} else if (entry.name.endsWith(".log")) {
			out.push(full);
		}
	}
	return out;
}

async function usageBlocks(): Promise<number> {
	await mod.flushRequestLog();
	return logFiles()
		.map((file) => readFileSync(file, "utf8"))
		.join("")
		.split("USAGE test-model")
		.length - 1;
}

/** Read a streamed body the way an SSE client does (via `body`, not `text()`). */
async function drain(body: ReadableStream<Uint8Array> | null): Promise<string> {
	if (!body) return "";
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let out = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		out += decoder.decode(value, { stream: true });
	}
	return out + decoder.decode();
}

/** A provider request: the extension only captures usage when one was announced. */
async function providerRequest(url = "https://api.example.com/v1/chat"): Promise<string> {
	handlers.get("before_provider_request")!({ payload: { model: "test-model" } }, fakeCtx);
	// A distinct URL per call: the logger dedupes identical requests inside the
	// same second (429 auto-retries), and a duplicate skips usage capture.
	const response = await globalThis.fetch(url, {
		method: "POST",
		body: "{}",
	});
	return drain(response.body);
}

// --- accessor shape -----------------------------------------------------------
check("fetch identity is stable", globalThis.fetch === globalThis.fetch);
check("interceptor is installed", globalThis.fetch !== stubFetch);

// --- the interceptor still runs (usage captured into the log) ------------------
const direct = await providerRequest();
check("direct call reaches the stub", direct.includes("hi") && stubCalls === 1, `${stubCalls} stub calls`);
const directBlocks = await usageBlocks();
check("usage was captured for the direct call", directBlocks === 1, `${directBlocks} block(s)`);

// --- a local health probe must not eat the queued provider payload ------------
// opencode's Bun-sidecar availability check does `GET /healthz` between
// before_provider_request and the real POST. The FIFO used to shift() on every
// fetch, so that probe consumed the marker and the real request vanished from
// the log (no REQUEST / USAGE block).
{
	const beforeHealth = await usageBlocks();
	handlers.get("before_provider_request")!({ payload: { model: "test-model" } }, fakeCtx);
	await globalThis.fetch("http://127.0.0.1:18180/healthz");
	await mod.flushRequestLog();
	const afterHealth = await usageBlocks();
	check(
		"health probe does not consume provider payload",
		afterHealth === beforeHealth,
		`${afterHealth} block(s), expected ${beforeHealth}`,
	);

	await providerRequest("https://api.example.com/v1/chat-after-health");
	await mod.flushRequestLog();
	const afterReal = await usageBlocks();
	check(
		"provider POST after health probe is still logged",
		afterReal === beforeHealth + 1,
		`${afterReal} block(s), expected ${beforeHealth + 1}`,
	);
}

// --- idiomatic wrap pattern must not recurse ---------------------------------
const origFetch = globalThis.fetch;
let wrapperCalls = 0;
const thirdPartyWrapper = (async (input: any, init?: RequestInit) => {
	wrapperCalls++;
	return origFetch(input, init);
}) as typeof fetch;

globalThis.fetch = thirdPartyWrapper;
check("assigned wrapper is on top", globalThis.fetch === thirdPartyWrapper);

let wrappedError: unknown;
let wrappedBody = "";
try {
	wrappedBody = await providerRequest("https://api.example.com/v1/chat-wrapped");
} catch (error) {
	wrappedError = error;
}
check(
	"wrapped call does not recurse",
	!wrappedError,
	wrappedError instanceof Error ? `${wrappedError.name}: ${wrappedError.message}` : String(wrappedError),
);
check("wrapper ran once", wrapperCalls === 1, `${wrapperCalls} call(s)`);
check("wrapped call still returns the body", wrappedBody.includes("hi"));
const wrappedBlocks = await usageBlocks();
check(
	"interceptor still runs below the wrapper",
	wrappedBlocks === directBlocks + 2,
	`${wrappedBlocks} block(s)`,
);

// --- opaque / oversized provider bodies stay out of the log --------------------
// A provider body carries the whole conversation: base64 images, or (for a
// sidecar provider) an encrypted `bodyBase64` of the same size. It used to be
// pretty-printed and appended synchronously, stalling the TUI and growing one
// session's log past 1.5 GB.
const logBytes = () =>
	logFiles().reduce((n, file) => n + Buffer.byteLength(readFileSync(file, "utf-8"), "utf-8"), 0);
const logText = () => logFiles().map((file) => readFileSync(file, "utf-8")).join("");

// (a) under the parse limit: parsed, then every opaque string redacted.
const smallOpaque = "QUJD".repeat(100_000); // 400 KB
const secretToken = "tok-" + "9".repeat(200);
const opaqueBody = JSON.stringify({
	url: "https://api.example.com/v1/chat",
	method: "POST",
	headers: [["X-Security-Token", secretToken]],
	bodyBase64: smallOpaque,
});
let before = logBytes();
handlers.get("before_provider_request")!({ payload: { model: "test-model" } }, fakeCtx);
await globalThis.fetch("https://api.example.com/v1/chat-opaque", { method: "POST", body: opaqueBody });
await mod.flushRequestLog();
let delta = logBytes() - before;
check("opaque bodyBase64 is not logged", !logText().includes(smallOpaque.slice(0, 64)));
check("nested security token is redacted", !logText().includes(secretToken));
check("redacted entry stays small", delta < 32 * 1024, `${delta} bytes`);

// (a2) OpenAI-style image_url data URLs: metadata only, never base64 bytes.
const fakePngB64 = "iVBORw0KGgo" + "A".repeat(60_000);
const openAiImageBody = JSON.stringify({
  model: "test-model",
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "what is this screenshot?" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${fakePngB64}` } },
      ],
    },
  ],
});
before = logBytes();
handlers.get("before_provider_request")!({ payload: { model: "test-model" } }, fakeCtx);
await globalThis.fetch("https://api.example.com/v1/chat-image", { method: "POST", body: openAiImageBody });
await mod.flushRequestLog();
delta = logBytes() - before;
check("image_url base64 is fully redacted", !logText().includes(fakePngB64.slice(0, 64)));
check("image_url data URL is not logged", !logText().includes("data:image/png;base64,"));
check("image metadata is preserved", logText().includes('"mimeType": "image/png"') && logText().includes('"bytes"'));
check("image entry stays small", delta < 8 * 1024, `${delta} bytes`);

// (b) over the parse limit: not JSON-parsed at all (no multi-MB stall).
const hugeBody = JSON.stringify({
	url: "https://api.example.com/v1/chat",
	method: "POST",
	bodyBase64: "QUJD".repeat(1_000_000), // 4 MB
});
before = logBytes();
handlers.get("before_provider_request")!({ payload: { model: "test-model" } }, fakeCtx);
await globalThis.fetch("https://api.example.com/v1/chat-huge", { method: "POST", body: hugeBody });
await mod.flushRequestLog();
delta = logBytes() - before;
check("oversized body is not parsed", logText().includes("parse limit"));
check("oversized entry stays small", delta < 32 * 1024, `${delta} bytes`);

// --- bad assignments are ignored ---------------------------------------------
(globalThis as any).fetch = 42;
check("non-function assignment is ignored", typeof globalThis.fetch === "function");
globalThis.fetch = origFetch;
check("reading and writing fetch back is a no-op", globalThis.fetch === origFetch);

// --- after_provider_response notification policy (pi >= 1.6.1) ----------------
// pi now fires this event for HTTP errors and for every retried attempt, so a
// retryable status must not produce a toast per attempt.
const notices: string[] = [];
const notifyCtx = { ...fakeCtx, ui: { notify(message: string) { notices.push(message); } } };
const respond = (status: number, headers: Record<string, string> = {}) =>
	handlers.get("after_provider_response")!({ type: "after_provider_response", status, headers }, notifyCtx);

respond(200);
check("2xx reports no error toast", notices.length === 0);

respond(429, { "retry-after": "30" });
check("429 is left to pi's own retry (no toast)", notices.length === 0);

respond(500);
check("5xx is left to pi's own retry (no toast)", notices.length === 0);

respond(500, { "x-should-retry": "false" });
check("x-should-retry:false is terminal and notified", notices.length === 1, notices[0]);

respond(400);
check("terminal 4xx is notified", notices.length === 2, notices[1]);

respond(400);
check("duplicate terminal error is suppressed", notices.length === 2);

// --- aggregate retention cap: oldest logs are pruned, active logs kept --------
// Sparse files keep this cheap: stat().size is what the cap counts.
const pruneDir = join(tempHome, ".pi", "agent", "requests", "prune-test");
mkdirSync(pruneDir, { recursive: true });
const sparseLog = (name: string, size: number, ageMs: number): string => {
	const file = join(pruneDir, name);
	writeFileSync(file, "");
	truncateSync(file, size);
	const when = new Date(Date.now() - ageMs);
	utimesSync(file, when, when);
	return file;
};
const oldA = sparseLog("requests-old-a.log", 600 * 1024 * 1024, 3 * 3600_000);
const oldB = sparseLog("requests-old-b.log", 600 * 1024 * 1024, 2 * 3600_000);
const recentC = sparseLog("requests-recent-c.log", 100 * 1024 * 1024, 0);
const activeLog = logFiles()[0];
await mod.pruneRequestLogs({ force: true });
check("oldest log over the cap is pruned", !existsSync(oldA));
check("newer old log stays within the cap", existsSync(oldB));
check("recently written log is kept", existsSync(recentC));
check("current session log is kept", !activeLog || existsSync(activeLog));
rmSync(join(tempHome, ".pi", "agent", "requests", "prune-test"), { recursive: true, force: true });

globalThis.fetch = realFetch;
console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
