// pure-mode.ts behaviour tests.
// run: node --experimental-strip-types test/pure-mode.test.mts
//
// Focus: the four layers that make "pure" actually pure — empty tool set, empty
// forced system prompt, provider-payload scrubbing (incl. the Claude OAuth
// identity exception), and the tool_call backstop — plus transcript-backed state
// restore across sessions / tree navigation / reload / model switches and the
// non-interactive startup switches (--pure / PI_PURE).

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

type Handler = (event: any, ctx: any) => unknown;

const handlers = new Map<string, Handler[]>();
const commands = new Map<string, { handler: Handler; description?: string; getArgumentCompletions?: unknown }>();
const flags = new Map<string, { description?: string; type?: string; default?: unknown }>();
const entries: Array<{ customType: string; data: unknown }> = [];
const notifications: Array<{ message: string; level?: string }> = [];
let activeTools: string[] = ["read", "bash", "edit"];
let statuses: Array<string | undefined> = [];
let idle = true;
let branchEntries: any[] = [];

const fakePi = {
	on(event: string, handler: Handler) {
		const list = handlers.get(event) ?? [];
		list.push(handler);
		handlers.set(event, list);
	},
	registerCommand(name: string, options: { handler: Handler; description?: string; getArgumentCompletions?: unknown }) {
		commands.set(name, options);
	},
	registerFlag(name: string, options: { description?: string; type?: string; default?: unknown }) {
		flags.set(name, options);
	},
	getFlag(name: string) {
		const flag = flags.get(name);
		return flag ? (flag.default === undefined ? undefined : flag.default) : undefined;
	},
	getActiveTools: () => [...activeTools],
	setActiveTools(names: string[]) {
		activeTools = [...names];
	},
	appendEntry(customType: string, data: unknown) {
		entries.push({ customType, data });
		// Real pi.appendEntry attaches the entry to the current session branch.
		branchEntries.push({ type: "custom", customType, data });
	},
} as any;

const fakeCtx = {
	mode: "tui",
	hasUI: true,
	isIdle: () => idle,
	ui: {
		notify(message: string, level?: string) {
			notifications.push({ message, level });
		},
		setStatus(_key: string, text: string | undefined) {
			statuses.push(text);
		},
	},
	sessionManager: {
		getBranch: () => branchEntries,
	},
} as any;

const mod = await import("../pure-mode.ts");
mod.default(fakePi);

async function emit(event: string, payload: any) {
	const list = handlers.get(event) ?? [];
	let result: unknown;
	for (const handler of list) {
		const value = await handler(payload, fakeCtx);
		if (value !== undefined) result = value;
	}
	return result;
}

function systemPromptOptions() {
	return {
		selectedTools: ["read", "bash", "edit"],
		toolSnippets: { read: "read a file" },
		toolGuidelines: { read: ["read before editing"] },
		promptGuidelines: ["be nice"],
		sections: { preamble: "you are pi" },
		contextFiles: [{ path: "AGENTS.md", content: "rules" }],
		skills: [{ name: "demo" }],
		appendSystemPrompt: "extra",
		customPrompt: "custom",
		cwd: "/tmp",
	};
}

// --- registration -------------------------------------------------------------

check("registers /pure", commands.has("pure"));
check("describes the command", /.+/.test(commands.get("pure")!.description ?? ""));
check("registers --pure flag", flags.get("pure")?.type === "boolean" && /pure/i.test(flags.get("pure")?.description ?? ""));

// --- inactive: hooks must not touch anything --------------------------------

const beforeInactive = await emit("before_agent_start", { systemPromptOptions: systemPromptOptions() });
check("inactive before_agent_start is inert", beforeInactive === undefined);
const strippedInactive = await emit("before_provider_request", { payload: { system: "x", tools: [1] } });
check("inactive payload is untouched", strippedInactive === undefined);
const blockedInactive = await emit("tool_call", { toolName: "bash" });
check("inactive tool_call is allowed", blockedInactive === undefined);

// --- enable -----------------------------------------------------------------

await commands.get("pure")!.handler("on", fakeCtx);
check("enable empties the active tool set", activeTools.length === 0);
check("enable persists state", entries.at(-1)?.customType === "pure-mode-state" && entries.at(-1)?.data?.enabled === true);
check(
	"enable remembers previous tools",
	JSON.stringify((entries.at(-1)?.data as any)?.previousTools) === JSON.stringify(["read", "bash", "edit"]),
);
check("enable sets status", statuses.at(-1) === "pure mode");

// --- active: forced empty system prompt -------------------------------------

const options = systemPromptOptions();
const beforeActive = (await emit("before_agent_start", { systemPromptOptions: options })) as any;
check("active before_agent_start forces an empty prompt", beforeActive?.systemPrompt === "");
check("active clears selectedTools", options.selectedTools.length === 0);
check("active clears contextFiles", options.contextFiles.length === 0);
check("active clears skills", options.skills.length === 0);
check("active clears sections", Object.keys(options.sections).length === 0);
check("active clears appendSystemPrompt", options.appendSystemPrompt === "");
check("active clears customPrompt", options.customPrompt === undefined);
check("active clears promptGuidelines", options.promptGuidelines.length === 0);
check("active clears toolSnippets", Object.keys(options.toolSnippets).length === 0);
check("active clears toolGuidelines", Object.keys(options.toolGuidelines).length === 0);

// --- active: provider payload scrubbing --------------------------------------

const payload = {
	model: "m",
	system: "system prompt",
	tools: [{ name: "read" }],
	tool_choice: "auto",
	messages: [
		{ role: "system", content: "prompt" },
		{ role: "user", content: "hello" },
	],
};
const scrubbed = (await emit("before_provider_request", { payload })) as any;
check("payload drops system", scrubbed.system === undefined);
check("payload drops tools", scrubbed.tools === undefined);
check("payload drops tool_choice", scrubbed.tool_choice === undefined);
check(
	"payload drops leading system message",
	scrubbed.messages.length === 1 && scrubbed.messages[0].role === "user",
);

const responses = (await emit("before_provider_request", {
	payload: {
		instructions: "prompt",
		tools: [{}],
		input: [
			{ type: "message", role: "developer", content: "prompt" },
			{ type: "message", role: "user", content: "hi" },
		],
	},
})) as any;
check("payload drops instructions", responses.instructions === undefined);
check("payload drops input developer message", responses.input.length === 1 && responses.input[0].role === "user");

const google = (await emit("before_provider_request", {
	payload: {
		systemInstruction: { parts: [{ text: "prompt" }] },
		contents: [{ role: "user", parts: [{ text: "hi" }] }],
	},
})) as any;
check("payload drops systemInstruction", google.systemInstruction === undefined);
check("payload keeps google contents", google.contents.length === 1);

const oauth = {
	system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
};
const oauthOut = (await emit("before_provider_request", { payload: oauth })) as any;
check("claude oauth identity is preserved", Array.isArray(oauthOut.system) && oauthOut.system.length === 1);

// --- active: tool_call backstop ---------------------------------------------

const blocked = (await emit("tool_call", { toolName: "bash" })) as any;
check("active tool_call is blocked", blocked?.block === true);
check("active tool_call reason mentions pure mode", /pure mode/i.test(blocked?.reason ?? ""));

// --- status ------------------------------------------------------------------

notifications.length = 0;
await commands.get("pure")!.handler("status", fakeCtx);
check("status reports enabled", /is on/i.test(notifications.at(-1)?.message ?? ""));

// --- disable -----------------------------------------------------------------

await commands.get("pure")!.handler("off", fakeCtx);
check("disable restores previous tools", JSON.stringify(activeTools) === JSON.stringify(["read", "bash", "edit"]));
check("disable persists state", entries.at(-1)?.data?.enabled === false);
check("disable clears status", statuses.at(-1) === undefined);
check("disable lets tool calls through", (await emit("tool_call", { toolName: "bash" })) === undefined);
notifications.length = 0;
await commands.get("pure")!.handler("status", fakeCtx);
check("status reports disabled", /is off/i.test(notifications.at(-1)?.message ?? ""));

// --- toggle while streaming is refused --------------------------------------

idle = false;
await commands.get("pure")!.handler("on", fakeCtx);
check("busy session refuses the switch", activeTools.length === 3 && /still active/i.test(notifications.at(-1)?.message ?? ""));
idle = true;

// --- restore on session_start / session_tree --------------------------------

branchEntries = [
	{ type: "custom", customType: "other", data: {} },
	{ type: "custom", customType: "pure-mode-state", data: { enabled: true, previousTools: ["read"] } },
];
await emit("session_start", { type: "session_start", reason: "resume" });
check("restore re-applies the empty tool set", activeTools.length === 0);
check("restore sets status", statuses.at(-1) === "pure mode");
check(
	"restore keeps the remembered tools",
	JSON.stringify((await (async () => {
		await commands.get("pure")!.handler("off", fakeCtx);
		return activeTools;
	})())) === JSON.stringify(["read"]),
);

branchEntries = [{ type: "custom", customType: "pure-mode-state", data: { enabled: false, previousTools: [] } }];
await emit("session_tree", { type: "session_tree", newLeafId: "x", oldLeafId: null });
check("tree restore turns the mode off", (await emit("tool_call", { toolName: "bash" })) === undefined);

// --- transcript is the source of truth (survives reload without session_start)

activeTools = ["read", "bash"];
branchEntries = [
	{ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
	{ type: "custom", customType: "pure-mode-state", data: { enabled: true, previousTools: ["read", "bash"] } },
];
const fromBranch = (await emit("before_agent_start", { systemPromptOptions: systemPromptOptions() })) as any;
check("hooks read enabled state from the branch even with stale memory", fromBranch?.systemPrompt === "");
check("hooks enforce the empty tool set from branch state", activeTools.length === 0);
const branchBlocked = (await emit("tool_call", { toolName: "bash" })) as any;
check("hooks block tool calls from branch state", branchBlocked?.block === true);

// --- model switch re-applies empty tools and status -------------------------

activeTools = ["read", "bash"];
const statusCount = statuses.length;
await emit("model_select", { type: "model_select", model: { provider: "p", id: "m" }, source: "set" });
check("model switch re-clears tools", activeTools.length === 0);
check("model switch refreshes status", statuses.length > statusCount && statuses.at(-1) === "pure mode");

// --- off state restores tools left empty by the last pure run ---------------

activeTools = [];
branchEntries = [
	{ type: "custom", customType: "pure-mode-state", data: { enabled: false, previousTools: ["read", "bash"] } },
];
await emit("session_start", { type: "session_start", reason: "resume" });
check(
	"resuming after /pure off repairs the tool-less transcript loadout",
	JSON.stringify(activeTools) === JSON.stringify(["read", "bash"]),
);

// --- startup switches: --pure flag / env vars --------------------------------

const savedPure = process.env.PI_PURE;
const savedPureMode = process.env.PI_PURE_MODE;
delete process.env.PI_PURE;
delete process.env.PI_PURE_MODE;

branchEntries = [];
activeTools = ["read", "bash"];
flags.get("pure")!.default = true;
entries.length = 0;
await emit("session_start", { type: "session_start", reason: "startup" });
check("--pure enables on startup", activeTools.length === 0);
check(
	"--pure persists an enabled state entry",
	entries.at(-1)?.customType === "pure-mode-state" &&
		entries.at(-1)?.data?.enabled === true &&
		JSON.stringify((entries.at(-1)?.data as any)?.previousTools) === JSON.stringify(["read", "bash"]),
);
flags.get("pure")!.default = false;

branchEntries = [];
activeTools = ["read", "bash"];
process.env.PI_PURE = "1";
entries.length = 0;
await emit("session_start", { type: "session_start", reason: "startup" });
check("PI_PURE enables on startup", activeTools.length === 0 && entries.at(-1)?.data?.enabled === true);
delete process.env.PI_PURE;

branchEntries = [];
activeTools = ["read", "bash"];
process.env.PI_PURE_MODE = "true";
entries.length = 0;
await emit("session_start", { type: "session_start", reason: "startup" });
check("PI_PURE_MODE enables on startup", activeTools.length === 0 && entries.at(-1)?.data?.enabled === true);
delete process.env.PI_PURE_MODE;

// Reload with --pure set must keep an explicit /pure off from the session.
branchEntries = [
	{ type: "custom", customType: "pure-mode-state", data: { enabled: false, previousTools: ["read"] } },
];
activeTools = ["read"];
flags.get("pure")!.default = true;
await emit("session_start", { type: "session_start", reason: "reload" });
check(
	"reload keeps persisted off state even when --pure was on the command line",
	(await emit("tool_call", { toolName: "bash" })) === undefined && activeTools.length === 1,
);
// Startup on an explicitly-off session: an explicit --pure flag still wins.
activeTools = [];
branchEntries = [
	{ type: "custom", customType: "pure-mode-state", data: { enabled: false, previousTools: ["read"] } },
];
entries.length = 0;
await emit("session_start", { type: "session_start", reason: "startup" });
check(
	"startup --pure overrides persisted off state and keeps previous tools",
	activeTools.length === 0 &&
		entries.at(-1)?.data?.enabled === true &&
		JSON.stringify((entries.at(-1)?.data as any)?.previousTools) === JSON.stringify(["read"]),
);
flags.get("pure")!.default = false;

if (savedPure !== undefined) process.env.PI_PURE = savedPure;
if (savedPureMode !== undefined) process.env.PI_PURE_MODE = savedPureMode;

console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
