// fetch-wrapper lifecycle tests for 429-retry.ts.
// run: node --experimental-strip-types test/429-retry.test.mts
//
// Focus: the pieces that are invisible in a normal session — who owns
// globalThis.fetch after a session replacement, what a later assignment does to
// the restored wrapper, and the two "hand back untouched" 429 paths (owning
// provider / free-model handoff) plus one real retry.

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

interface FakeCtx {
	hasUI: boolean;
	mode: string;
	ui: { notify(message: string, level?: string): void; setTheme(name: string): { success: boolean } };
}

const notifications: Array<{ message: string; level?: string }> = [];
const fakeCtx: FakeCtx = {
	hasUI: true,
	mode: "tui",
	ui: {
		notify(message, level) {
			notifications.push({ message, level });
		},
		setTheme: () => ({ success: true }),
	},
};

type Handler = (event: any, ctx: any) => unknown;
const handlers = new Map<string, Handler>();
const commands = new Map<string, Handler>();

const fakePi = {
	on(event: string, handler: Handler) {
		handlers.set(event, handler);
	},
	registerCommand(name: string, options: { handler: Handler }) {
		commands.set(name, options.handler);
	},
} as any;

// The extension wraps whatever fetch is installed when it loads, so the stub
// has to be in place first.
let calls: string[] = [];
let responder: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
	new Response("{}", { status: 200 });
const stubFetch = (async (input: any, init?: RequestInit) => {
	const url = typeof input === "string" ? input : input.url;
	calls.push(url);
	return responder(url, init);
}) as unknown as typeof fetch;

const realFetch = globalThis.fetch;
globalThis.fetch = stubFetch;

const mod = await import("../429-retry.ts");
mod.default(fakePi);

function wrapState(label: string) {
	check(label, globalThis.fetch !== stubFetch, `fetch is ${globalThis.fetch === stubFetch ? "plain" : "wrapped"}`);
}

wrapState("init installs the wrapper");

// --- session replacement ------------------------------------------------------
// pi emits session_shutdown for /new, /resume and /fork too, and extension
// modules are not re-imported then; the wrapper must come back on session_start.
await handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "new" }, fakeCtx);
check("shutdown restores plain fetch", globalThis.fetch === stubFetch);

await handlers.get("session_start")!({ type: "session_start", reason: "new" }, fakeCtx);
wrapState("session_start reinstalls the wrapper");

// --- /429-retry off restores a normal writable fetch --------------------------
await commands.get("429-retry")!("off", fakeCtx as any);
check("off restores plain fetch", globalThis.fetch === stubFetch);

const laterWrapper = (async () => new Response("later", { status: 200 })) as unknown as typeof fetch;
globalThis.fetch = laterWrapper;
check(
	"a later `globalThis.fetch = ...` is not swallowed",
	globalThis.fetch === laterWrapper,
	`got ${globalThis.fetch === laterWrapper ? "laterWrapper" : "something else"}`,
);

await commands.get("429-retry")!("on", fakeCtx as any);
check("on intercepts again", globalThis.fetch !== laterWrapper);

// --- fixed wait, so the retry test does not sleep 5s --------------------------
await commands.get("429-retry")!("1", fakeCtx as any);
check(
	"fixed wait is accepted",
	notifications.some((n) => n.message === "429 retry wait time set to 1s"),
);

// --- retry an unowned 429, then succeed --------------------------------------
calls = [];
let attempt = 0;
responder = () => {
	attempt++;
	if (attempt === 1) return new Response("{}", { status: 429 });
	return new Response('{"ok":true}', { status: 200 });
};
const started = Date.now();
const retried = await globalThis.fetch("https://api.example.com/v1/chat", { method: "POST" });
check("unowned 429 is retried", retried.status === 200 && calls.length === 2, `${calls.length} calls`);
check("retry waited about the fixed 1s", Date.now() - started >= 900, `${Date.now() - started}ms`);
check(
	"countdown line was published",
	notifications.some((n) => n.message.includes("retry 1/15")),
);

// --- a >10min Retry-After is handed back, annotated (generic provider) ------
notifications.length = 0;
calls = [];
responder = () =>
	new Response(JSON.stringify({ error: { message: "usage limit reached", type: "UsageLimitError" } }), {
		status: 429,
		headers: { "retry-after": "3600", "content-type": "application/json" },
	});
const annotated = await globalThis.fetch("https://api.example.com/v1/chat", { method: "POST" });
const annotatedBody = (await annotated.json()) as any;
check("hard limit is not retried", calls.length === 1 && annotated.status === 429);
check("hard limit gets resets_in", typeof annotatedBody.resets_in === "string", annotatedBody.resets_in);
check("generic hard limit stays generic", annotatedBody.resets_at === undefined);

// --- opencode 429 is passed through untouched, provider owns it --------------
notifications.length = 0;
calls = [];
const rawBody = JSON.stringify({
	type: "error",
	error: { type: "FreeUsageLimitError", message: "Free usage limit reached" },
});
responder = () =>
	new Response(rawBody, {
		status: 429,
		headers: { "content-type": "application/json", "retry-after": "3600" },
	});
const opencodeResponse = await globalThis.fetch("https://opencode.ai/v1/chat", {
	method: "POST",
	body: JSON.stringify({ model: "big-pickle" }),
});
check("opencode 429 is not retried", calls.length === 1 && opencodeResponse.status === 429);
check("opencode 429 body is untouched", (await opencodeResponse.clone().text()) === rawBody);
check("opencode 429 does not notify", notifications.length === 0, JSON.stringify(notifications));

// --- idiomatic wrap pattern must not recurse ---------------------------------
// `const orig = fetch; fetch = w` captures THIS interceptor as `orig`, so `w`
// has to sit on top of it. Storing `w` as our underlying fetch put it below its
// own `orig` and every request recursed (RangeError after ~1200 frames).
calls = [];
attempt = 0;
responder = () => new Response('{"ok":true}', { status: 200 });
const origFetch = globalThis.fetch;
let wrapperCalls = 0;
const thirdPartyWrapper = (async (input: any, init?: RequestInit) => {
	wrapperCalls++;
	return origFetch(input, init);
}) as typeof fetch;
globalThis.fetch = thirdPartyWrapper;
check("assigned wrapper is on top", globalThis.fetch === thirdPartyWrapper);

let wrappedError: unknown;
let wrappedStatus = 0;
try {
	wrappedStatus = (await globalThis.fetch("https://api.example.com/v1/chat-wrap", { method: "POST" })).status;
} catch (error) {
	wrappedError = error;
}
check(
	"wrapped call does not recurse",
	!wrappedError,
	wrappedError instanceof Error ? `${wrappedError.name}: ${wrappedError.message}` : String(wrappedError),
);
check("wrapper ran once", wrapperCalls === 1, `${wrapperCalls} call(s)`);
check("underlying request still happens", wrappedStatus === 200 && calls.length === 1);

// A 429 arriving through a third-party wrapper is still retried by this layer.
calls = [];
wrapperCalls = 0;
attempt = 0;
responder = () => {
	attempt++;
	if (attempt === 1) return new Response("{}", { status: 429 });
	return new Response('{"ok":true}', { status: 200 });
};
const retriedThroughWrapper = await globalThis.fetch("https://api.example.com/v1/chat-wrap-429", {
	method: "POST",
});
// The wrapper stays above the retry loop: it sees one logical request, our
// layer re-issues the underlying fetch inside it.
check(
	"429 through a wrapper is still retried",
	retriedThroughWrapper.status === 200 && calls.length === 2 && wrapperCalls === 1,
	`${calls.length} underlying, ${wrapperCalls} wrapper`,
);

// --- bad assignments are ignored ---------------------------------------------
(globalThis as any).fetch = 42;
check("non-function assignment is ignored", typeof globalThis.fetch === "function");
globalThis.fetch = origFetch;
check("assigning the interceptor back unwraps", globalThis.fetch === origFetch);

// --- a throwing notify must not break the request ----------------------------
notifications.length = 0;
calls = [];
const staleCtx: FakeCtx = {
	hasUI: true,
	mode: "tui",
	ui: {
		notify() {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		},
		setTheme: () => ({ success: false }),
	},
};
await handlers.get("session_start")!({ type: "session_start", reason: "new" }, staleCtx);
attempt = 0;
responder = () => {
	attempt++;
	if (attempt === 1) return new Response("{}", { status: 429 });
	return new Response('{"ok":true}', { status: 200 });
};
const survived = await globalThis.fetch("https://api.example.com/v1/chat", { method: "POST" });
check("stale ctx notify does not break the retry", survived.status === 200 && calls.length === 2);

globalThis.fetch = realFetch;
console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);