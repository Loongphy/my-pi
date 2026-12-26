// thinking-level.ts model-follow behaviour tests.
// run: node --experimental-strip-types test/thinking-level.test.mts
//
// Focus: the PTY-local remembered model that carries across `/new`
// (session_start reason "new") and updates from model_select, resume, reload,
// and fallback paths. Model memory must stay in process memory only; thinking
// level memory continues to use its own file.

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

const agentDir = mkdtempSync(join(tmpdir(), "thinking-level-test-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const PROCESS_MODEL_KEY = Symbol.for("pi.extensions.thinking-level.process-model");
function resetProcessModel() {
	delete (globalThis as any)[PROCESS_MODEL_KEY];
}

type Handler = (event: any, ctx: any) => unknown;
type FakeModel = { provider: string; id: string; name: string; reasoning: boolean };

function model(id: string, provider = "mock"): FakeModel {
	return { provider, id, name: id, reasoning: false };
}

const mod = await import("../thinking-level.ts");

function makePi(available: FakeModel[], options: { allowSetModel?: boolean } = {}) {
	const handlers = new Map<string, Handler[]>();
	const notifications: Array<{ message: string; level?: string }> = [];
	const state = {
		currentModel: available[0] as FakeModel | undefined,
		thinkingLevel: "off",
		setModelCalls: [] as string[],
		setThinkingCalls: [] as string[],
		notifications,
	};
	const ctx: any = {
		get model() {
			return state.currentModel;
		},
		get thinkingLevel() {
			return state.thinkingLevel;
		},
		scopedModels: [],
		modelRegistry: {
			find(provider: string, id: string) {
				return available.find((m) => m.provider === provider && m.id === id);
			},
		},
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
		},
	};
	const pi: any = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		getThinkingLevel: () => state.thinkingLevel,
		setThinkingLevel(level: string) {
			state.thinkingLevel = level;
			state.setThinkingCalls.push(level);
		},
		async setModel(target: FakeModel) {
			state.setModelCalls.push(`${target.provider}/${target.id}`);
			if (options.allowSetModel === false) return false;
			state.currentModel = target;
			return true;
		},
	};
	mod.default(pi);
	async function emit(event: string, payload: any) {
		const list = handlers.get(event) ?? [];
		let result: unknown;
		for (const handler of list) {
			const value = await handler(payload, ctx);
			if (value !== undefined) result = value;
		}
		return result;
	}
	return { state, ctx, pi, emit };
}

const mock1 = model("mock-1");
const mock2 = model("mock-2");
const mock3 = model("mock-3");
const available = [mock1, mock2, mock3];

// Model selection follows into a new conversation.
{
	resetProcessModel();
	const { state, emit } = makePi(available);
	await emit("session_start", { reason: "startup" });
	state.currentModel = mock2;
	await emit("model_select", { source: "set", model: mock2, previousModel: mock1 });
	// /new creates a session starting from the configured default mock-1.
	state.currentModel = mock1;
	state.setModelCalls = [];
	await emit("session_start", { reason: "new" });
	check("new session applies the PTY's selected model", state.currentModel?.id === "mock-2");
	check("new session calls pi.setModel with the remembered model", state.setModelCalls.join(",") === "mock/mock-2");
}

// Cycling models also updates the remembered model, and repeated /new keeps it.
{
	resetProcessModel();
	const { state, emit } = makePi(available);
	await emit("session_start", { reason: "startup" });
	state.currentModel = mock3;
	await emit("model_select", { source: "cycle", model: mock3, previousModel: mock1 });
	state.currentModel = mock1;
	state.setModelCalls = [];
	await emit("session_start", { reason: "new" });
	check("cycle_model updates remembered model", state.currentModel?.id === "mock-3");

	// A subsequent new session also starts from default mock-1 and must follow again.
	state.currentModel = mock1;
	state.setModelCalls = [];
	await emit("session_start", { reason: "new" });
	check("model follows on another new conversation", state.currentModel?.id === "mock-3");
}

// Reload keeps process memory and does not switch the current session's model.
{
	resetProcessModel();
	const { state, emit } = makePi(available);
	await emit("session_start", { reason: "startup" });
	state.currentModel = mock2;
	await emit("model_select", { source: "set", model: mock2, previousModel: mock1 });
	state.currentModel = mock2;
	state.setModelCalls = [];
	await emit("session_start", { reason: "reload" });
	check("reload does not call setModel", state.setModelCalls.length === 0);
	state.currentModel = mock1;
	await emit("session_start", { reason: "new" });
	check("reload preserves remembered model for later new session", state.currentModel?.id === "mock-2");
}

// Resuming a session adopts its model as the PTY's current choice without immediate switching.
{
	resetProcessModel();
	const { state, emit } = makePi(available);
	await emit("session_start", { reason: "startup" });
	state.currentModel = mock3;
	state.setModelCalls = [];
	await emit("session_start", { reason: "resume" });
	check("resume does not force a model switch", state.setModelCalls.length === 0);
	state.currentModel = mock1;
	await emit("session_start", { reason: "new" });
	check("new session after resume follows resumed model", state.currentModel?.id === "mock-3");
}

// Explicit selection of a model that is missing from the registry falls back.
{
	resetProcessModel();
	const { state, emit } = makePi(available);
	await emit("session_start", { reason: "startup" });
	state.currentModel = model("mock-gone");
	await emit("model_select", { source: "set", model: model("mock-gone"), previousModel: mock1 });
	state.currentModel = mock1;
	state.setModelCalls = [];
	await emit("session_start", { reason: "new" });
	check("missing remembered model falls back without setModel", state.setModelCalls.length === 0 && state.currentModel?.id === "mock-1");
	state.currentModel = mock1;
	await emit("session_start", { reason: "new" });
	check("fallback model becomes the new memory", state.setModelCalls.length === 0 && state.currentModel?.id === "mock-1");
}

// pi.setModel returns false (no auth): fallback model is adopted.
{
	resetProcessModel();
	const { state, emit } = makePi(available);
	await emit("session_start", { reason: "startup" });
	state.currentModel = mock2;
	await emit("model_select", { source: "set", model: mock2, previousModel: mock1 });
	// Recreate with setModel failure while carrying remembered model.
	const failedRun = makePi(available, { allowSetModel: false });
	failedRun.state.currentModel = mock1;
	failedRun.state.setModelCalls = [];
	await failedRun.emit("session_start", { reason: "new" });
	check(
		"setModel failure falls back to new session model",
		failedRun.state.setModelCalls.join(",") === "mock/mock-2" && failedRun.state.currentModel?.id === "mock-1",
	);
}

// Model memory is not written to disk; only the existing level-memory file may appear.
{
	const files = readdirSync(agentDir).sort();
	check(
		"no model-selection file written to disk",
		files.every((name) => name === "thinking-level-memory.json"),
		files.join(","),
	);
}

if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
rmSync(agentDir, { recursive: true, force: true });

console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
