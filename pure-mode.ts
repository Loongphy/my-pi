/**
 * Pure Mode —— /pure 一键进入「纯净对话」
 *
 * 目标：让这次会话回到最光秃的请求体 —— 没有系统提示词、没有 AGENTS.md / skills /
 * tool guidelines、没有任何工具声明，也没有任何工具调用。模型只看得见用户说的话和
 * 自己的回复。
 *
 * 分四层实现，任何一层被别的路径绕过，后面还有兜底：
 *
 * 1. 工具集（可执行 + 可声明）
 *    /pure 开启时记下当时的 active tools，然后 pi.setActiveTools([])。Pi 的
 *    active set 就是请求里声明的工具集合，空集 = 不带任何工具。退出时原样恢复。
 *
 * 2. system prompt
 *    before_agent_start 里清空结构化输入（contextFiles / skills / sections /
 *    appendSystemPrompt / promptGuidelines / toolSnippets / toolGuidelines），
 *    并返回 systemPrompt: ""。返回空串等于 forceSystemPrompt，Pi 会把这一轮请求的
 *    system 消息投影成空内容；OpenAI / Anthropic 等 provider 对空文本直接省略，
 *    于是请求里连 system 字段都不会出现。
 *
 * 3. provider payload（最后一道保险）
 *    before_provider_request 里删掉残留的 system / systemInstruction /
 *    instructions / tools / toolConfig / tool_choice，以及 messages/input/contents
 *    里 role 为 system / developer 的条目。别的插件或 provider 适配层再往里塞东西
 *    也带不出去。唯一的例外是 Anthropic OAuth 必须夹带的 Claude Code 身份串，
 *    删掉会被服务端拒绝，因此原样保留（这是该 provider 的硬约束，不是本插件漏了）。
 *
 * 4. tool_call 拦截
 *    有些模型即使没有工具声明也会硬吐 tool_calls；tool_call 钩子统一 block，
 *    reason 会作为工具结果回给模型。
 *
 * 状态持久化：
 *   开关状态以当前会话分支上的最后一条 appendEntry("pure-mode-state") 为准，
 *   所有钩子每次都从会话分支读取，进程内变量只是缓存。因此切换模型、执行中断、
 *   继续运行、/reload、退出后 --continue/--resume 同一会话都会保持启用；/new 等
 *   新会话不会继承。session_start / session_tree / model_select 时会重新同步工具集
 *   和 footer 状态。/pure off 后会尽量恢复之前记录的工具集；即使进程在下一轮请求
 *   落盘工具恢复之前退出，下次恢复该会话也会把工具恢复回来。
 *
 * 用法：
 *   /pure          切换
 *   /pure on       开启
 *   /pure off      退出并恢复之前的工具
 *   /pure status   查看当前状态
 *
 * 非交互式（print 模式 / 单行命令）：
 *   pi --pure -p "你的问题"          # 启动时直接进入 pure mode
 *   PI_PURE=1 pi -p "你的问题"       # 环境变量方式（PI_PURE_MODE 亦可）
 *   pi -p "/pure on" "你的问题"      # 先执行 /pure 命令，再发问题
 *
 * 注意：Pi 的 CLI 解析会把 `-p --pure "问题"` 里的 "问题" 当成 --pure 的值；
 * 请把 --pure 放在 -p 前面（`pi --pure -p "问题"`），或放到末尾
 * （`pi -p "问题" --pure`），或用环境变量。
 *
 * 已知边界：上下文接近上限时的自动压缩仍会照常发生（压缩请求自带它自己的摘要提示
 * 词，但那不属于本会话的 system prompt）；如果连压缩提示词也不要，请在压缩前退出
 * 纯净模式，或调大上下文余量。
 *
 * 安装位置: ~/.pi/agent/extensions/pure-mode.ts
 * 生效: 重启 pi 或在 TUI 输入 /reload
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

const STATE_TYPE = "pure-mode-state";
const STATUS_KEY = "pure-mode";
/** Anthropic OAuth 请求必须夹带这条身份，删掉会被服务端拒绝。 */
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

interface PureState {
	enabled: boolean;
	/** 进入纯净模式前处于激活状态的工具，退出时原样恢复。 */
	previousTools: string[];
}

const EMPTY_STATE: PureState = { enabled: false, previousTools: [] };

// ── provider payload 清理 ────────────────────────────────────────────────────

function hasClaudeCodeIdentity(system: unknown): boolean {
	const isIdentity = (value: unknown) => typeof value === "string" && value.includes(CLAUDE_CODE_IDENTITY);
	if (isIdentity(system)) return true;
	if (Array.isArray(system)) {
		return system.some(
			(block) =>
				!!block &&
				typeof block === "object" &&
				isIdentity((block as { text?: unknown }).text),
		);
	}
	return false;
}

/**
 * 从 provider payload 里剔掉一切提示词与工具痕迹。payload 形状因 provider 而异：
 * Anthropic/Bedrock 用 `system`，OpenAI Responses 用 `instructions`，Google 用
 * `systemInstruction`，工具统一是 `tools` / `toolConfig`。返回同一个对象，原地改。
 */
function stripPayload(payload: unknown): unknown {
	if (!payload || typeof payload !== "object") return payload;
	const body = payload as Record<string, unknown>;

	if (body.system !== undefined && !hasClaudeCodeIdentity(body.system)) delete body.system;
	delete body.systemInstruction;
	delete body.instructions;
	delete body.toolConfig;
	delete body.tools;
	delete body.tool_choice;

	for (const key of ["messages", "input", "contents"] as const) {
		const list = body[key];
		if (!Array.isArray(list)) continue;
		body[key] = list.filter((item) => {
			const role =
				item && typeof item === "object" ? (item as { role?: unknown; type?: unknown }).role : undefined;
			return role !== "system" && role !== "developer";
		});
	}

	return body;
}

// ── 会话状态读取 ────────────────────────────────────────────────────────────

function normalizeTools(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((name): name is string => typeof name === "string");
}

function normalizeState(data: unknown): PureState | undefined {
	if (!data || typeof data !== "object") return undefined;
	const record = data as { enabled?: unknown; previousTools?: unknown };
	if (typeof record.enabled !== "boolean") return undefined;
	return { enabled: record.enabled, previousTools: normalizeTools(record.previousTools) };
}

/** 从当前会话分支读最后一条 pure-mode-state；没有或读取失败时返回 undefined。 */
function readSessionState(ctx: ExtensionContext | undefined): PureState | undefined {
	try {
		const branch = ctx?.sessionManager?.getBranch?.();
		if (!Array.isArray(branch)) return undefined;
		let found: PureState | undefined;
		for (const entry of branch) {
			if (entry.type === "custom" && entry.customType === STATE_TYPE) {
				const state = normalizeState(entry.data);
				if (state) found = state;
			}
		}
		return found;
	} catch {
		return undefined;
	}
}

function envRequestsPure(): boolean {
	for (const name of ["PI_PURE", "PI_PURE_MODE"]) {
		const raw = process.env[name];
		if (raw === undefined) continue;
		const value = raw.trim().toLowerCase();
		if (value === "" || ["0", "false", "off", "no"].includes(value)) continue;
		return true;
	}
	return false;
}

// ── 扩展本体 ────────────────────────────────────────────────────────────────

export default function pureMode(pi: ExtensionAPI) {
	let enabled = false;
	let previousTools: string[] = [];

	pi.registerFlag("pure", {
		description: "Start in pure mode (no system prompt, tools, or tool calls)",
		type: "boolean",
		default: false,
	});

	function persist(state: PureState = { enabled, previousTools }): void {
		pi.appendEntry<PureState>(STATE_TYPE, {
			enabled: state.enabled,
			previousTools: [...state.previousTools],
		});
	}

	function renderStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus(STATUS_KEY, enabled ? "pure mode" : undefined);
	}

	/** 把持久化状态（或默认状态）载入进程内缓存。 */
	function adopt(state: PureState | undefined): PureState {
		const next = state ?? { ...EMPTY_STATE, previousTools: [] };
		enabled = next.enabled;
		previousTools = [...next.previousTools];
		return { enabled: next.enabled, previousTools: [...next.previousTools] };
	}

	/** 把当前状态套到运行时：开启清空工具；关闭时若工具仍为空则恢复记录的工具。 */
	function applyRuntime(state: PureState = { enabled, previousTools }): void {
		if (state.enabled) {
			pi.setActiveTools([]);
			return;
		}
		if (state.previousTools.length > 0 && pi.getActiveTools().length === 0) {
			pi.setActiveTools(state.previousTools);
		}
	}

	/** 从会话分支重新同步状态（不依赖进程内缓存），可选同时套用运行时和状态栏。 */
	function sync(
		ctx: ExtensionContext,
		options: { applyTools?: boolean; render?: boolean } = {},
	): PureState {
		const state = adopt(readSessionState(ctx));
		if (options.applyTools) applyRuntime(state);
		if (options.render) renderStatus(ctx);
		return state;
	}

	function restoreFromSession(ctx: ExtensionContext, eventReason?: string): void {
		const stored = readSessionState(ctx);
		const startupRequested =
			(eventReason === "startup" || eventReason === undefined) &&
			(pi.getFlag("pure") === true || envRequestsPure());

		if (startupRequested && stored?.enabled !== true) {
			// CLI --pure / 环境变量只接管进程启动；reload / 同进程切换会话时以会话状态为准。
			const active = pi.getActiveTools();
			const baseline = active.length > 0 ? active : (stored?.previousTools ?? []);
			adopt({ enabled: true, previousTools: baseline });
			pi.setActiveTools([]);
			persist();
		} else {
			applyRuntime(adopt(stored));
		}
		renderStatus(ctx);
	}

	// ── /pure ────────────────────────────────────────────────────────────────

	pi.registerCommand("pure", {
		description: "Toggle pure mode: no system prompt, no tools, no tool calls",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items = ["on", "off", "status"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const state = sync(ctx);

			if (arg === "status") {
				ctx.ui.notify(
					state.enabled
						? "Pure mode is on: no system prompt, no tool declarations, tool calls are blocked"
						: "Pure mode is off",
					"info",
				);
				return;
			}

			let next: boolean;
			if (arg === "" || arg === "toggle") next = !state.enabled;
			else if (["on", "enable", "1", "true", "yes"].includes(arg)) next = true;
			else if (["off", "disable", "0", "false", "no"].includes(arg)) next = false;
			else {
				ctx.ui.notify("Usage: /pure [on|off|status]", "warning");
				return;
			}

			if (next === state.enabled) {
				ctx.ui.notify(next ? "Pure mode is already on" : "Pure mode is already off", "info");
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("The current run is still active; switch pure mode after it settles", "warning");
				return;
			}

			if (next) {
				const active = pi.getActiveTools();
				adopt({ enabled: true, previousTools: active });
				pi.setActiveTools([]);
				ctx.ui.notify(
					"Pure mode on: system prompt cleared, all tools disabled, tool calls blocked",
					"info",
				);
			} else {
				adopt({ enabled: false, previousTools: state.previousTools });
				pi.setActiveTools(previousTools);
				ctx.ui.notify("Pure mode off: previous tools restored", "info");
			}

			persist();
			renderStatus(ctx);
		},
	});

	// ── 每次运行前：清空提示词输入并强制空 system prompt ───────────────────

	pi.on("before_agent_start", async (event, ctx) => {
		const state = sync(ctx);
		if (!state.enabled) return;

		const options = event.systemPromptOptions;
		options.selectedTools = [];
		options.toolSnippets = {};
		options.toolGuidelines = {};
		options.promptGuidelines = [];
		options.sections = {};
		options.contextFiles = [];
		options.skills = [];
		options.appendSystemPrompt = "";
		options.customPrompt = undefined;

		// 防止会话恢复/扩展动态注册后工具集又被填满。
		pi.setActiveTools([]);

		// 空字符串 = forceSystemPrompt：Pi 把这一轮的 system 消息投影成空内容，
		// provider 对空文本直接省略，请求里就不会有 system。
		return { systemPrompt: "" };
	});

	// ── 请求发出前的最后保险 ────────────────────────────────────────────────

	pi.on("before_provider_request", async (event, ctx) => {
		if (!sync(ctx).enabled) return;
		return stripPayload(event.payload);
	});

	// ── 工具调用兜底拦截 ────────────────────────────────────────────────────

	pi.on("tool_call", async (_event, ctx) => {
		if (!sync(ctx).enabled) return;
		return { block: true, reason: "Pure mode: tool calls are disabled." };
	});

	// ── 模型切换时重新同步 ──────────────────────────────────────────────────

	pi.on("model_select", async (_event, ctx) => {
		sync(ctx, { applyTools: true, render: true });
	});

	// ── 会话恢复（/new、/resume、/reload、/tree 跳转） ────────────────────

	pi.on("session_start", async (event, ctx) => {
		restoreFromSession(ctx, event.reason);
	});

	pi.on("session_tree", async (_event, ctx) => {
		sync(ctx, { applyTools: true, render: true });
	});
}
