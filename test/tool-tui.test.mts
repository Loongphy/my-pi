// Regression tests for tool-tui.ts group collapsing: consecutive tool rows
// render one summary line; setExpanded toggles the whole run; lone rows keep
// their one-line rendering; grouping is derived structurally (no sibling
// render() calls), including over a resume-style rebuild.
// run: node test/tool-tui.test.mts
import {
	bashSkillScriptOf,
	buildGroupDetailDocument,
	buildLiveDrawerLines,
	countThinkingRuns,
	formatGroupSummary,
	getToolLiveConfig,
	groupCounts,
	isSkippableEmptyAssistant,
	liveGroupTickers,
	parseToolLiveCommandArgs,
	readSkillNameFromArgs,
	readSkillNameOf,
	refreshSkillIndex,
	runAround,
	setRegisteredSkillsForTest,
	setToolLiveConfig,
	setToolLiveConfigPathForTest,
	toolCategory,
	uniqueSkillNamesInRun,
} from "../tool-tui.ts";
import toolTui from "../tool-tui.ts";
import { SkillInvocationMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, TuiAltScreen } from "@earendil-works/pi-tui";

const chatViewportModuleUrl = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js",
	import.meta.url,
).href;
const { createChatViewport }: any = await import(chatViewportModuleUrl);

// ToolExecutionComponent's internal theme singleton must be initialized,
// exactly as pi does at startup.
const themeModuleUrl = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js",
	import.meta.url,
).href;
const t: any = await import(themeModuleUrl);
t.initTheme("system", false);

// Pin live view defaults for deterministic test runs without touching user config.
setToolLiveConfigPathForTest(`/tmp/tool-tui-test-config-${process.pid}.json`);
setToolLiveConfig({ liveMode: "inline", liveMaxLines: undefined }, false);

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

const strip = (s: string) =>
	s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]133;[^\x07]*\x07/g, "");
const visible = (lines: readonly string[]) =>
	lines.map((l) => strip(l).trim()).filter((l) => l !== "");

// ---------- pure helpers ----------
check("category bash/powershell -> commands", toolCategory("bash") === "commands" && toolCategory("powershell") === "commands");
check("category read/edit/write", toolCategory("read") === "reads" && toolCategory("edit") === "edits" && toolCategory("write") === "writes");
check("category skill -> skills", toolCategory("skill") === "skills");
check("category codemode -> codemodes", toolCategory("codemode") === "codemodes");
check("category unknown keeps real name", toolCategory("grep") === "grep" && toolCategory("") === undefined);

const baseCounts = { commands: 0, edits: 0, writes: 0, reads: 0, codemodes: 0, skills: 0, thoughts: 0, errors: 0, partial: false, expanded: 0, others: [] as { name: string; count: number }[] };
check(
	"summary singular/plural + order",
	formatGroupSummary({ ...baseCounts, commands: 1, reads: 1 }, false, 0) === "+ 1 command, 1 read",
	formatGroupSummary({ ...baseCounts, commands: 1, reads: 1 }, false, 0),
);
check(
	"summary screenshot order",
	formatGroupSummary({ ...baseCounts, commands: 4, edits: 2, writes: 1, reads: 3 }, false, 0) ===
		"+ 4 commands, 2 edits, 1 write, 3 reads",
);
check("summary expanded marker", formatGroupSummary({ ...baseCounts, reads: 2 }, true, 0) === "- 2 reads");
const partialMarker = formatGroupSummary({ ...baseCounts, reads: 2, partial: true }, false, 3)[0];
check("summary partial marker is a spinner frame", "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏".includes(partialMarker), partialMarker);
check(
	"summary order incl. skills/thoughts/others",
	formatGroupSummary(
		{ ...baseCounts, commands: 2, reads: 3, codemodes: 1, skills: 1, thoughts: 2, others: [{ name: "grep", count: 1 }] },
		false,
		0,
	) === "+ 2 commands, 3 reads, 1 codemode, grep, 1 skill, 2 thoughts",
	formatGroupSummary({ ...baseCounts, commands: 2, reads: 3, codemodes: 1, skills: 1, thoughts: 2, others: [{ name: "grep", count: 1 }] }, false, 0),
);

// groupCounts: skills deduped by unique skill, other tools keep real names
{
	const skillRow = (name: string) => ({ toolName: "skill", skillBlock: { name }, isPartial: false, result: { isError: false } });
	const counts = groupCounts([skillRow("coss"), skillRow("coss"), skillRow(" wsl ")], { skills: ["coss", "exa"] });
	check("skills counted once per unique skill", counts.skills === 3, `skills=${counts.skills}`);
	const others = groupCounts([{ toolName: "grep", isPartial: false, result: { isError: false } }]);
	check("other tools listed by real name once", JSON.stringify(others.others) === JSON.stringify([{ name: "grep", count: 1 }]), JSON.stringify(others.others));
	const repeated = groupCounts([
		{ toolName: "grep", isPartial: false, result: { isError: false } },
		{ toolName: "grep", isPartial: false, result: { isError: false } },
	]);
	check("other tools keep invocation counts", JSON.stringify(repeated.others) === JSON.stringify([{ name: "grep", count: 2 }]), JSON.stringify(repeated.others));
}

// thinking runs counted like pi renders them
check(
	"countThinkingRuns merges consecutive blocks",
	countThinkingRuns({
		lastMessage: {
			content: [
				{ type: "thinking", thinking: "a" },
				{ type: "thinking", thinking: "b" },
				{ type: "toolCall" },
				{ type: "thinking", thinking: "c" },
			],
		},
	}) === 2,
);

// ---------- structural run detection on fakes ----------
const row = (toolName: string) => ({
	toolName,
	toolDefinition: { __toolTui: true },
	expanded: false,
	isPartial: false,
	result: { isError: false },
});
const assistant = (content: any[], extra: any = {}) => ({
	lastMessage: { role: "assistant", content, stopReason: "toolUse", ...extra.message },
	hideThinkingBlock: extra.hideThinkingBlock ?? true,
	hiddenThinkingLabel: extra.hiddenThinkingLabel ?? "Thinking...",
	thinkingVisibilityOverrides: extra.overrides ?? new Map(),
	render: () => ["(assistant)"],
});
const toolCallOnly = assistant([{ type: "toolCall", name: "bash" }]);
const withText = assistant([{ type: "text", text: "hi" }]);
const withThinking = assistant([{ type: "thinking", thinking: "hmm" }]);
const withThinkingNoLabel = assistant([{ type: "thinking", thinking: "hmm" }], { hiddenThinkingLabel: "" });
const withThinkingShown = assistant([{ type: "thinking", thinking: "hmm" }], { hideThinkingBlock: false });

check("tool-call-only assistant is skippable", isSkippableEmptyAssistant(toolCallOnly) === true);
check("text assistant is a separator", isSkippableEmptyAssistant(withText) === false);
// With the label emptied at registration, hidden thinking renders nothing
// and folds into the group summary instead of splitting it.
check("hidden thinking w/ label is skippable (label emptied)", isSkippableEmptyAssistant(withThinking) === true);
check("hidden thinking w/o label is skippable", isSkippableEmptyAssistant(withThinkingNoLabel) === true);
check("visible thinking is a separator", isSkippableEmptyAssistant(withThinkingShown) === false);
check(
	"error assistant is a separator",
	isSkippableEmptyAssistant(assistant([], { message: { stopReason: "error" } })) === false,
);
check("unknown sibling is a separator", isSkippableEmptyAssistant({ render: () => [] }) === false);

const run1 = runAround([withText, row("bash"), toolCallOnly, row("read"), row("bash"), withText] as any[], 1);
check("run skips empty assistant", run1.members.length === 3 && run1.index === 0, `${run1.members.length}@${run1.index}`);
const run2 = runAround([row("bash"), withThinking, row("read")] as any[], 2);
check("run spans hidden thinking (counted as thought)", run2.members.length === 2 && run2.index === 1 && run2.assistants.length === 1);

// unique skills between run members: repeated invocations counted once
{
	const skillRow = (name: string) => ({ skillBlock: { name } });
	const siblings = [row("bash"), skillRow("coss"), skillRow("coss"), skillRow("exa"), row("read")] as any[];
	check(
		"uniqueSkillNamesInRun dedupes repeats",
		JSON.stringify(uniqueSkillNamesInRun(siblings, [siblings[0], siblings[4]])) === JSON.stringify(["coss", "exa"]),
		uniqueSkillNamesInRun(siblings, [siblings[0], siblings[4]]).join(","),
	);
}
const run3 = runAround([row("bash"), row("read"), row("edit")] as any[], 2);
check("run index from middle", run3.members.length === 3 && run3.index === 2);

// ---------- integration with real ToolExecutionComponent ----------
let registerRenderer: any;
let hiddenLabel: string | undefined;
const eventHandlers: Record<string, Function[]> = {};
toolTui({
	on(event: string, handler: any) {
		(eventHandlers[event] ??= []).push(handler);
	},
	setHiddenThinkingLabel(label?: string) {
		hiddenLabel = label;
	},
	registerToolRenderer(fn: any) {
		registerRenderer = fn;
	},
} as any);
// The current design never rewrites pi's hidden label up front: it silences
// hidden thinking runs right before the grouped row renders, so Ctrl+O's raw
// transcript can restore them. Registration must leave pi's label alone.
check("registration leaves pi's hidden thinking label intact", hiddenLabel === undefined, JSON.stringify(hiddenLabel));
const { createShellRenderers } = await import(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/bash.js"
);
const { readRenderers } = await import(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/read.js"
);
const { writeRenderers } = await import(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/write.js"
);
const { editRenderers } = await import(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/edit.js"
);
const nativeByName: Record<string, any> = {
	bash: () => createShellRenderers("$"),
	powershell: () => createShellRenderers("PS>"),
	read: () => readRenderers,
	write: () => writeRenderers,
	edit: () => editRenderers,
	codemode: () => ({
		renderShell: "default",
		renderCall(args: any, theme: any) {
			return { render: () => [theme.fg("toolTitle", `codemode ${args.code?.slice(0, 20) ?? ""}`)], invalidate() {} };
		},
		renderResult(result: any, options: any, theme: any) {
			const text = result.content.map((c: any) => c.text ?? "").join("\n");
			const lines = options.expanded ? text.split("\n") : text.split("\n").slice(-5);
			return { render: () => lines.map((l: string) => theme.fg("toolOutput", l)), invalidate() {} };
		},
	}),
};
const rendererFor = (name: string) => registerRenderer(name, () => nativeByName[name]?.());
// parentOf() walks from component.ui like it does from pi's TUI root, so the
// fake ui must actually contain the chat container being built.
const fakeUi: any = { requestRender() {}, children: [] };
let seq = 0;

function mkTool(chat: any, name: string, args: any, opts: { error?: boolean; partial?: boolean } = {}) {
	const comp: any = new ToolExecutionComponent(
		name,
		`call-${++seq}`,
		args,
		{},
		rendererFor(name),
		fakeUi,
		"/tmp",
	);
	if (fakeUi.children[0] !== chat) fakeUi.children = [chat];
	chat.addChild(comp);
	if (opts.partial) {
		comp.updateResult({ content: [{ type: "text", text: "running…" }], isError: false }, true);
	} else {
		comp.updateResult({ content: [{ type: "text", text: opts.error ? "boom" : "ok" }], isError: !!opts.error });
	}
	return comp;
}
function fakeAssistant(chat: any, lines: string[], message: any, extra: any = {}) {
	const comp: any = {
		lastMessage: message,
		hideThinkingBlock: extra.hideThinkingBlock ?? true,
		hiddenThinkingLabel: extra.hiddenThinkingLabel ?? "Thinking...",
		thinkingVisibilityOverrides: extra.overrides ?? new Map(),
		// Mimic pi: a hidden thinking run with a non-empty label renders its
		// "Thinking..." row; with an empty label it renders nothing. Other
		// supplied lines (text) always render.
		render() {
			const out: string[] = [];
			for (const l of lines) {
				if (l.trim() === "Thinking..." && this.hiddenThinkingLabel?.trim() === "") continue;
				out.push(l);
			}
			return out;
		},
		invalidate() {},
		setHiddenThinkingLabel(label: string) {
			this.hiddenThinkingLabel = label;
		},
	};
	if (fakeUi.children[0] !== chat) fakeUi.children = [chat];
	chat.addChild(comp);
	return comp;
}
const textAssistant = (chat: any, text: string) =>
	fakeAssistant(chat, [` ${text}`], {
		role: "assistant",
		stopReason: "toolUse",
		content: [{ type: "text", text }],
	});
const emptyAssistant = (chat: any) =>
	fakeAssistant(chat, [], {
		role: "assistant",
		stopReason: "toolUse",
		content: [{ type: "toolCall", name: "bash" }],
	});

// ---------- detail overlay harness ----------
// A summary click opens pi's overlay through the interactive ctx captured on
// lifecycle events. Capture the factory instead of mounting a real TUI.
let toolsExpanded = false;
let closedPanels = 0;
const panelTheme: any = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
};
const panels: { component: any; options: any; close: () => void }[] = [];
const panelCtx: any = {
	hasUI: true,
	ui: {
		getToolsExpanded: () => toolsExpanded,
		custom(factory: any, options: any) {
			let close!: () => void;
			const closed = new Promise<void>((resolve) => {
				close = () => {
					closedPanels++;
					resolve();
				};
			});
			const component = factory({ terminal: { rows: 40 }, requestRender() {} }, panelTheme, undefined, () => close());
			panels.push({ component, options, close });
			return closed;
		},
	},
};
for (const handler of eventHandlers.session_start ?? []) handler({}, panelCtx);
const settle = () => Promise.resolve();
const openPanel = () => panels[panels.length - 1];

// collapsed group between texts
{
	const chat = new Container();
	textAssistant(chat, "hello");
	const a = mkTool(chat, "bash", { command: "ls a" });
	mkTool(chat, "read", { path: "/tmp/x.txt" });
	mkTool(chat, "bash", { command: "ls b" });
	const lines = visible(chat.render(80));
	check("collapsed group is one summary line", JSON.stringify(lines) === JSON.stringify(["hello", "+ 2 commands, 1 read (Click or Ctrl+O to expand)"]), lines.join(" | "));
	check("collapsed group hides tool rows", !lines.some((l) => l.includes("ls a") || l.includes("x.txt")));

	// A summary click opens the chronological detail overlay: the transcript
	// keeps its single summary line and the members stay collapsed.
	(a as any).setExpanded(true);
	const exp = visible(chat.render(80));
	check(
		"summary click keeps the transcript collapsed",
		JSON.stringify(exp) === JSON.stringify(["hello", "+ 2 commands, 1 read (Click or Ctrl+O to expand)"]) && a.expanded === false,
		exp.join(" | "),
	);
	const panel = openPanel();
	check(
		"summary click opens the fullscreen detail overlay",
		panels.length === 1 &&
			panel?.options?.overlay === true &&
			panel?.options?.overlayOptions?.anchor === "top-left" &&
			panel?.options?.overlayOptions?.width === "100%" &&
			panel?.options?.overlayOptions?.maxHeight === "100%",
		panels.length > 0 ? JSON.stringify(panel.options) : "no panel",
	);
	const detail = visible(panel.component.render(80));
	const at = (needle: string) => detail.findIndex((l) => l.includes(needle));
	check(
		"detail rows in chronological order",
		at("ls a") >= 0 && at("ls a") < at("x.txt") && at("x.txt") < at("ls b"),
		detail.join(" | "),
	);
	check("detail carries every member", at("ls a") >= 0 && at("x.txt") >= 0 && at("ls b") >= 0);

	// members never lose their collapsed flag: the panel renders a copy
	(chat.children[2] as any).setExpanded(true);
	check(
		"member click does not move the transcript",
		JSON.stringify(visible(chat.render(80))) === JSON.stringify(["hello", "+ 2 commands, 1 read (Click or Ctrl+O to expand)"]),
	);

	const closedBefore = closedPanels;
	panel.component.handleInput("\x1b");
	await settle();
	check("Esc closes the detail overlay", closedPanels === closedBefore + 1);
}

// detail overlay: full native rows for a long-output command
{
	const { createShellRenderers } = await import(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/bash.js"
	);
	const chat = new Container();
	const nativeShell: any = markNativeShell(createShellRenderers("$"));
	const a: any = new ToolExecutionComponent(
		"bash",
		`call-${++seq}`,
		{ command: "seq 1 20" },
		{ outputPad: 1 },
		nativeShell,
		fakeUi,
		"/tmp",
	);
	if (fakeUi.children[0] !== chat) fakeUi.children = [chat];
	chat.addChild(a);
	const readRow = mkTool(chat, "read", { path: "/tmp/x.txt" });
	const manyLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
	a.updateResult({ content: [{ type: "text", text: manyLines }], isError: false });

	a.setExpanded(true);
	const transcript = visible(chat.render(80));
	check(
		"long output stays collapsed in the transcript",
		a.expanded === false && readRow.expanded === false && transcript.includes("+ 1 command, 1 read (Click or Ctrl+O to expand)"),
		transcript.join(" | "),
	);
	const panel = openPanel();
	const detail = visible(panel.component.render(80));
	check(
		"detail defaults to collapsed tool row (output hidden)",
		detail.some((l) => l.includes("seq 1 20")) &&
			!detail.some((l) => l === "line 1") &&
			detail.some((l) => l.includes("x.txt")),
		detail.join(" | "),
	);
	// Click the collapsed seq 1 20 row (body row 0 => screen y = 2) to expand full output
	const expandClick = panel.component.handleMouse({
		type: "click",
		button: "left",
		clickCount: 1,
		x: 5,
		y: 2,
		screenX: 5,
		screenY: 2,
		width: 80,
		height: 40,
		shift: false,
		alt: false,
		ctrl: false,
	});
	const expandedDetail = visible(panel.component.render(80));
	check(
		"clicking tool row expands full untruncated output",
		expandClick?.handled === true &&
			expandedDetail.some((l) => l === "line 1") &&
			expandedDetail.some((l) => l === "line 20"),
		expandedDetail.join(" | "),
	);
	// Double-click (clickCount: 2) must NOT collapse (preserves word selection)
	panel.component.handleMouse({
		type: "click",
		button: "left",
		clickCount: 2,
		x: 5,
		y: 2,
		screenX: 5,
		screenY: 2,
		width: 80,
		height: 40,
		shift: false,
		alt: false,
		ctrl: false,
	});
	check(
		"double-click on expanded tool preserves expansion",
		visible(panel.component.render(80)).some((l) => l === "line 20"),
	);
	// Single-click on expanded tool collapses it back to 1 line
	panel.component.handleMouse({
		type: "click",
		button: "left",
		clickCount: 1,
		x: 5,
		y: 2,
		screenX: 5,
		screenY: 2,
		width: 80,
		height: 40,
		shift: false,
		alt: false,
		ctrl: false,
	});
	const recollapsed = visible(panel.component.render(80));
	check(
		"single-click on expanded tool collapses it back",
		!recollapsed.some((l) => l === "line 1") && recollapsed.some((l) => l.includes("seq 1 20")),
		recollapsed.join(" | "),
	);

	panel.component.handleInput("\x1b");
	await settle();
	a.setExpanded(false);
	check("collapse keeps the summary", JSON.stringify(visible(chat.render(80))) === JSON.stringify(["+ 1 command, 1 read (Click or Ctrl+O to expand)"]));

	// Ctrl+O raw mode bypasses grouping: pi's native rows with real expansion.
	toolsExpanded = true;
	a.setExpanded(true);
	const raw = visible(chat.render(80));
	check(
		"Ctrl+O raw mode renders native rows",
		a.expanded === true && raw.some((l) => l.includes("seq 1 20")) && raw.some((l) => l === "line 1"),
		raw.join(" | "),
	);
	a.setExpanded(false);
	toolsExpanded = false;
}

// running group: spinner prefix + live counts while a member is partial
{
	const chat = new Container();
	const a = mkTool(chat, "bash", { command: "sleep 5" }, { partial: true });
	mkTool(chat, "bash", { command: "echo done" });
	const running = visible(chat.render(80));
	const marker = running[0]?.[0] ?? "";
	check(
		"running group shows spinner prefix, not +",
		"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏".includes(marker) && running[0].includes("2 commands"),
		running.join(" | "),
	);
	check("running group starts head ticker", liveGroupTickers.has(a as any));

	// a third command streams in: next render must recount (2 -> 3)
	mkTool(chat, "bash", { command: "echo later" });
	const grown = visible(chat.render(80));
	check("running group counts update live", grown[0].includes("3 commands"), grown.join(" | "));

	// finishing the running member stops the ticker and restores +
	(a as any).updateResult({ content: [{ type: "text", text: "done" }], isError: false });
	const settled = visible(chat.render(80));
	check("settled group returns to +", settled[0].startsWith("+") && settled[0].includes("3 commands"), settled.join(" | "));
	check("settled group stops head ticker", !liveGroupTickers.has(a as any));
}

// lone tool keeps one-line row, no summary
{
	const chat = new Container();
	textAssistant(chat, "solo");
	mkTool(chat, "read", { path: "/tmp/y.txt" });
	const lines = visible(chat.render(80));
	check("lone tool renders its row", lines.some((l) => l.includes("read") && l.includes("y.txt")), lines.join(" | "));
	check("lone tool has no summary", !lines.some((l) => l.startsWith("+ ") || l.startsWith("- ")));
}

// two groups separated by visible assistant text
{
	const chat = new Container();
	textAssistant(chat, "one");
	mkTool(chat, "bash", { command: "true" });
	mkTool(chat, "read", { path: "/tmp/a.txt" });
	textAssistant(chat, "two");
	mkTool(chat, "bash", { command: "true" });
	mkTool(chat, "bash", { command: "true" });
	const lines = visible(chat.render(80));
	check(
		"separate groups, separate summaries",
		JSON.stringify(lines) === JSON.stringify(["one", "+ 1 command, 1 read", "two", "+ 2 commands (Click or Ctrl+O to expand)"]),
		lines.join(" | "),
	);
}

// empty (tool-call-only) assistant between rows does not split the group
{
	const chat = new Container();
	mkTool(chat, "bash", { command: "ls" });
	emptyAssistant(chat);
	mkTool(chat, "read", { path: "/tmp/z.txt" });
	const lines = visible(chat.render(80));
	check("empty assistant does not split group", JSON.stringify(lines) === JSON.stringify(["+ 1 command, 1 read (Click or Ctrl+O to expand)"]), lines.join(" | "));
}

// DeepSeek-style: thinking-only assistant between tools folds into the summary
{
	const chat = new Container();
	mkTool(chat, "bash", { command: "ls" });
	fakeAssistant(chat, [], {
		role: "assistant",
		stopReason: "toolUse",
		content: [
			{ type: "thinking", thinking: "analyzing layout" },
			{ type: "toolCall", name: "read" },
		],
	});
	mkTool(chat, "read", { path: "/tmp/z.txt" });
	const lines = visible(chat.render(80));
	check(
		"thinking folds into group summary",
		JSON.stringify(lines) === JSON.stringify(["+ 1 command, 1 read, 1 thought (Click or Ctrl+O to expand)"]),
		lines.join(" | "),
	);
}

// trailing thinking+text folds into the preceding group (screenshot case:
// + 8 commands, 3 thoughts, then Thinking... + text -> 4 thoughts, no row)
{
	const chat = new Container();
	for (let i = 0; i < 8; i++) mkTool(chat, "bash", { command: `echo ${i}` });
	fakeAssistant(chat, [" Thinking...", " final answer text"], {
		role: "assistant",
		stopReason: "stop",
		content: [
			{ type: "thinking", thinking: "wrapping up" },
			{ type: "text", text: "final answer text" },
		],
	});
	const lines = visible(chat.render(80));
	check(
		"trailing thinking folds into preceding group",
		JSON.stringify(lines) === JSON.stringify(["+ 8 commands, 1 thought (Click or Ctrl+O to expand)", "final answer text"]),
		lines.join(" | "),
	);
}

// resume: several consecutive trailing thinking messages all fold in
// (screenshot: + 8 commands, 5 thoughts then 4 stray Thinking... rows)
{
	const chat = new Container();
	for (let i = 0; i < 8; i++) mkTool(chat, "bash", { command: `echo ${i}` });
	const trail = (label: string) =>
		fakeAssistant(chat, [" Thinking...", ` ${label}`], {
			role: "assistant",
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: `thinking ${label}` },
				{ type: "text", text: label },
			],
		});
	trail("first tail");
	trail("second tail");
	trail("third tail");
	trail("fourth tail");
	const lines = visible(chat.render(80));
	check(
		"consecutive trailing thinking all fold into summary",
		lines[0] === "+ 8 commands, 4 thoughts (Click or Ctrl+O to expand)" && !lines.some((l) => l === "Thinking..."),
		lines.join(" | "),
	);
	check(
		"trailing body text still renders",
		lines.includes("first tail") && lines.includes("fourth tail"),
		lines.join(" | "),
	);
}

// user-opened thinking (override) is never absorbed
{
	const chat = new Container();
	mkTool(chat, "bash", { command: "ls" });
	mkTool(chat, "bash", { command: "ls" });
	fakeAssistant(chat, ["visible thinking body"], {
		role: "assistant",
		stopReason: "stop",
		content: [
			{ type: "thinking", thinking: "opened by user" },
			{ type: "text", text: "done" },
		],
	}, { overrides: new Map([[0, false]]) });
	const lines = visible(chat.render(80));
	check(
		"user-opened thinking stays in place",
		lines.some((l) => l === "+ 2 commands (Click or Ctrl+O to expand)") && lines.some((l) => l.includes("visible thinking body")),
		lines.join(" | "),
	);
}

// skills between group members are counted once per unique skill
{
	const chat = new Container();
	const first = mkTool(chat, "bash", { command: "ls" });
	const skillRow = (name: string) =>
		new SkillInvocationMessageComponent(
			{ name, location: `/skills/${name}/SKILL.md`, content: `# ${name}` } as any,
			undefined,
			1,
		);
	if (fakeUi.children[0] !== chat) fakeUi.children = [chat];
	chat.addChild(skillRow("coss"));
	chat.addChild(skillRow("coss"));
	mkTool(chat, "read", { path: "/tmp/z.txt" });
	const lines = visible(chat.render(80));
	check(
		"repeated skill counted once in summary",
		lines.some((l) => l === "+ 1 command, 1 read, 1 skill (Click or Ctrl+O to expand)"),
		lines.join(" | "),
	);
	check("skill rows hidden inside collapsed group", !lines.some((l) => l.includes("[skill]")), lines.join(" | "));

	// opening the group shows the skill rows in the detail panel
	(first as any).setExpanded(true);
	const panel = openPanel();
	const detail = visible(panel.component.render(80));
	check("skill rows return in the detail panel", detail.filter((l) => l.includes("[skill]")).length === 2, detail.join(" | "));
	panel.component.handleInput("\x1b");
	await settle();
}

// expanded shell: native $ call, output aligned by outputPad (not col 0)
{
	const chat = new Container();
	const nativeShell: any = {
		renderShell: "default",
		renderCall(args: any, theme: any) {
			return { render: () => [theme.fg("toolTitle", `$ ${args.command}`)], invalidate() {} };
		},
		renderResult(result: any, _options: any, theme: any) {
			const text = result.content.map((c: any) => c.text ?? "").join("\n");
			return { render: () => text.split("\n").map((l: string) => theme.fg("toolOutput", l)), invalidate() {} };
		},
	};
	const comp: any = new ToolExecutionComponent(
		"bash",
		`call-${++seq}`,
		{ command: "echo aligned" },
		{ outputPad: 1 },
		markNativeShell(nativeShell),
		fakeUi,
		"/tmp",
	);
	if (fakeUi.children[0] !== chat) fakeUi.children = [chat];
	chat.addChild(comp);
	comp.updateResult({ content: [{ type: "text", text: "hello output" }], isError: false });
	comp.setExpanded(true);
	const raw = chat.render(80).map((l) => strip(l));
	const at = (needle: string) => raw.findIndex((l) => l.includes(needle));
	check(
		"expanded shell keeps native $ call",
		at("$ echo aligned") >= 0 && !raw.some((l) => l.trim() === "bash" || l.trim().startsWith("command:")),
		raw.map((l) => l.trim()).filter(Boolean).join(" | "),
	);
	const callLine = raw[at("$ echo aligned")] ?? "";
	const outLine = raw[at("hello output")] ?? "";
	const indent = (s: string) => s.length - s.trimStart().length;
	check(
		"expanded shell output aligns with call",
		indent(outLine) >= indent(callLine) && indent(outLine) > 0,
		`callIndent=${indent(callLine)} outIndent=${indent(outLine)}`,
	);
}

function markNativeShell(shell: any) {
	shell.__toolTui = true;
	return shell;
}

// codemode counts as one tool in the summary and stays grouped
{
	const chat = new Container();
	mkTool(chat, "bash", { command: "ls" });
	const cm = mkTool(chat, "codemode", { code: "await tools.bash({command:'ls'})" });
	(cm as any).updateResult({
		content: [{ type: "text", text: Array.from({ length: 20 }, (_, i) => `cm line ${i + 1}`).join("\n") }],
		isError: false,
	});
	const lines = visible(chat.render(80));
	check(
		"codemode counted once in summary",
		JSON.stringify(lines) === JSON.stringify(["+ 1 command, 1 codemode (Click or Ctrl+O to expand)"]),
		lines.join(" | "),
	);
	// only the summary line is clickable in the transcript (members render nothing)
	(chat.children[0] as any).setExpanded(true);
	const collapsed = visible(chat.render(80));
	check(
		"codemode click keeps the transcript collapsed",
		(cm as any).expanded === false && collapsed.includes("+ 1 command, 1 codemode (Click or Ctrl+O to expand)"),
		collapsed.join(" | "),
	);
	const panel = openPanel();
	const collapsedDetail = visible(panel.component.render(80));
	check(
		"codemode starts collapsed in detail page",
		collapsedDetail.some((l) => l.includes("codemode")) && !collapsedDetail.some((l) => l === "cm line 1"),
		collapsedDetail.join(" | "),
	);
	panel.component.handleInput("e");
	const detail = visible(panel.component.render(80));
	check(
		"codemode detail shows full script output after expand",
		detail.some((l) => l === "cm line 1") && detail.some((l) => l === "cm line 20"),
		detail.join(" | "),
	);
	panel.component.handleInput("\x1b");
	await settle();
}

// long group: every member must be reachable in the detail overlay
{
	const chat = new Container();
	const rows: any[] = [];
	for (let i = 0; i < 22; i++) rows.push(mkTool(chat, "bash", { command: `echo ${i}` }));
	for (const r of rows) {
		r.updateResult({
			content: [{ type: "text", text: Array.from({ length: 20 }, (_: any, j: number) => `out${j + 1}`).join("\n") }],
			isError: false,
		});
		r.invalidate();
	}
	rows[0].setExpanded(true);
	const panel = openPanel();
	try {
		const compactHead = visible(panel.component.render(80));
		check(
			"long group: tools start compactly collapsed",
			compactHead.some((l) => l.includes("echo 0")) && !compactHead.some((l) => l === "out1"),
			compactHead.slice(0, 4).join(" | "),
		);
		panel.component.handleInput("e");
		const head = visible(panel.component.render(80));
		check("long group: expanded detail starts at the first member", head.some((l) => l.startsWith("$ echo 0")), head.slice(0, 4).join(" | "));
		panel.component.handleInput("G");
		const tail = visible(panel.component.render(80));
		check(
			"long group: expanded detail reaches the last member",
			tail.some((l) => l.startsWith("$ echo 21")) && tail.filter((l) => l === "out20").length >= 1,
			tail.slice(-6).join(" | "),
		);
	} finally {
		panel.component.handleInput("\x1b");
		await settle();
	}
}

// error count surfaces on the summary
{
	const chat = new Container();
	mkTool(chat, "bash", { command: "false" }, { error: true });
	mkTool(chat, "read", { path: "/tmp/e.txt" });
	const lines = visible(chat.render(80));
	check("error count on summary", lines.some((l) => l.startsWith("+ 1 command, 1 read") && l.includes("✗1")), lines.join(" | "));
}

// resume-style rebuild: 300 tools in 60 groups render fast and collapsed
{
	const chat = new Container();
	for (let g = 0; g < 60; g++) {
		textAssistant(chat, `turn ${g}`);
		for (let i = 0; i < 5; i++) mkTool(chat, "bash", { command: `echo ${g}-${i}` });
	}
	const started = Date.now();
	const lines = visible(chat.render(80));
	const elapsed = Date.now() - started;
	const historicalSummaries = lines.filter((l) => l === "+ 5 commands");
	const latestSummaries = lines.filter((l) => l === "+ 5 commands (Click or Ctrl+O to expand)");
	check(
		"resume rebuild collapses to summaries",
		historicalSummaries.length === 59 && latestSummaries.length === 1 && lines[lines.length - 1] === "+ 5 commands (Click or Ctrl+O to expand)",
		`hist=${historicalSummaries.length}, latest=${latestSummaries.length}, ${lines.length} lines`,
	);
	check("resume render is fast", elapsed < 1500, `${elapsed}ms for 60 groups`);
}

// ---------- fullscreen detail UX: collapsed tools, expanded thoughts, wheel, click toggle, [× Esc] ----------
{
	const chat = new Container();
	const rows: any[] = [];
	for (let i = 0; i < 6; i++) {
		rows.push(mkTool(chat, "bash", { command: `cmd-${i}` }));
		if (i === 1) {
			fakeAssistant(chat, [" Thinking...", " mid note"], {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinking: "pondering step one\nsecond line" },
					{ type: "toolCall", name: "bash" },
				],
			});
		}
	}
	// Trailing foldable assistant with both thinking and prose: only thinking
	// should appear in the detail page (prose stays in the main transcript).
	fakeAssistant(chat, [" Thinking...", " final prose should stay in transcript"], {
		role: "assistant",
		stopReason: "stop",
		content: [
			{ type: "thinking", thinking: "final thought" },
			{ type: "text", text: "final prose should stay in transcript" },
		],
	});
	for (const r of rows) {
		r.updateResult({
			content: [{ type: "text", text: Array.from({ length: 12 }, (_, j) => `rline-${j + 1}`).join("\n") }],
			isError: false,
		});
		r.invalidate();
	}
	rows[0].setExpanded(true);
	const panel = openPanel();
	try {
		const initial = visible(panel.component.render(80));
		check(
			"default view: tools collapsed, thinking expanded w/ rail, trailing prose excluded",
			initial.some((l) => l.includes("cmd-0")) &&
				!initial.some((l) => l === "rline-1") &&
				initial.some((l) => l.includes("◆ thinking")) &&
				initial.some((l) => l.includes("┃ pondering step one")) &&
				!initial.some((l) => l.includes("final prose should stay in transcript")),
			initial.slice(0, 12).join(" | "),
		);

		// Clicking thought body does NOT collapse the thought
		const rawInitial = panel.component.render(80).map(strip);
		const thoughtBodyScreenRow = rawInitial.findIndex((l) => l.includes("┃ pondering step one"));
		const bodyClick = panel.component.handleMouse({
			type: "click",
			button: "left",
			clickCount: 1,
			x: 10,
			y: thoughtBodyScreenRow,
			screenX: 10,
			screenY: thoughtBodyScreenRow,
			width: 80,
			height: 40,
			shift: false,
			alt: false,
			ctrl: false,
		});
		check(
			"clicking thought body does not collapse it",
			bodyClick === undefined && visible(panel.component.render(80)).some((l) => l.includes("┃ pondering step one")),
		);

		// Clicking thought header collapses it to single line; clicking again re-expands
		const thoughtHeaderScreenRow = rawInitial.findIndex((l) => l.includes("◆ thinking"));
		const hdrClick = panel.component.handleMouse({
			type: "click",
			button: "left",
			clickCount: 1,
			x: 5,
			y: thoughtHeaderScreenRow,
			screenX: 5,
			screenY: thoughtHeaderScreenRow,
			width: 80,
			height: 40,
			shift: false,
			alt: false,
			ctrl: false,
		});
		const afterThoughtFold = visible(panel.component.render(80));
		check(
			"clicking thought header folds thought to 1 line",
			hdrClick?.handled === true &&
				afterThoughtFold.some((l) => l.includes("▸ thinking: pondering step one")) &&
				!afterThoughtFold.some((l) => l.includes("┃ pondering step one")),
			afterThoughtFold.slice(0, 10).join(" | "),
		);
		const rawFolded = panel.component.render(80).map(strip);
		const foldedThoughtRow = rawFolded.findIndex((l) => l.includes("▸ thinking: pondering step one"));
		panel.component.handleMouse({
			type: "click",
			button: "left",
			clickCount: 1,
			x: 5,
			y: foldedThoughtRow,
			screenX: 5,
			screenY: foldedThoughtRow,
			width: 80,
			height: 40,
			shift: false,
			alt: false,
			ctrl: false,
		});
		check(
			"clicking folded thought header re-expands it",
			visible(panel.component.render(80)).some((l) => l.includes("┃ pondering step one")),
		);

		// 't' toggles all thoughts collapsed/expanded
		panel.component.handleInput("t");
		check(
			"'t' collapses all thoughts",
			!visible(panel.component.render(80)).some((l) => l.includes("┃ pondering step one")),
		);
		panel.component.handleInput("t");
		check(
			"'t' again expands all thoughts",
			visible(panel.component.render(80)).some((l) => l.includes("┃ pondering step one")),
		);

		// 'e' expands all tools so we can test scrolling and item jumping
		panel.component.handleInput("e");
		check(
			"'e' expands all tools",
			visible(panel.component.render(80)).some((l) => l.startsWith("$ cmd-0")) &&
				visible(panel.component.render(80)).some((l) => l === "rline-12"),
		);

		// Mouse wheel down scrolls content
		const wheelDown = panel.component.handleMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 10,
			screenX: 10,
			screenY: 10,
			width: 80,
			height: 40,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta: 5,
		});
		const afterDown = visible(panel.component.render(80));
		check(
			"overlay wheel down scrolls content",
			wheelDown?.handled === true && !afterDown.some((l) => l.startsWith("$ cmd-0")),
			afterDown.slice(0, 5).join(" | "),
		);

		// Mouse wheel up returns to top
		const wheelUp = panel.component.handleMouse({
			type: "wheel",
			button: "none",
			x: 10,
			y: 10,
			screenX: 10,
			screenY: 10,
			width: 80,
			height: 40,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta: -5,
		});
		const afterUp = visible(panel.component.render(80));
		check(
			"overlay wheel up scrolls back to top",
			wheelUp?.handled === true && afterUp.some((l) => l.startsWith("$ cmd-0")),
			afterUp.slice(0, 5).join(" | "),
		);

		// ] and [ navigate between items
		panel.component.handleInput("]");
		const afterNext = visible(panel.component.render(80));
		check(
			"']' jumps past first item",
			!afterNext.some((l) => l.startsWith("$ cmd-0")) && afterNext.some((l) => l.startsWith("$ cmd-1")),
			afterNext.slice(0, 5).join(" | "),
		);
		panel.component.handleInput("[");
		const afterPrev = visible(panel.component.render(80));
		check(
			"'[' jumps back to first item",
			afterPrev.some((l) => l.startsWith("$ cmd-0")),
			afterPrev.slice(0, 5).join(" | "),
		);

		// 'e' again collapses all tools back to 1 line each
		panel.component.handleInput("e");
		const collapsedAgain = visible(panel.component.render(80));
		check(
			"'e' again collapses all tools back",
			!collapsedAgain.some((l) => l === "rline-1") && collapsedAgain.some((l) => l.includes("cmd-5")),
		);

		// Header ctrl+o / Esc [×] click closes the overlay
		const closedBefore = closedPanels;
		const closeClick = panel.component.handleMouse({
			type: "click",
			button: "left",
			x: 70,
			y: 0,
			screenX: 70,
			screenY: 0,
			width: 80,
			height: 40,
			shift: false,
			alt: false,
			ctrl: false,
		});
		await settle();
		check(
			"clicking ctrl+o / Esc [×] in header closes detail overlay",
			closeClick?.handled === true && closedPanels === closedBefore + 1,
		);
	} finally {
		if (panels.length > 0) {
			panel.component.handleInput("\x1b");
			await settle();
		}
	}
}

// ---------- live streaming inside overlay detail page ----------
{
	const chat = new Container();
	const c1 = mkTool(chat, "bash", { command: "stream-1" }, { partial: true });
	const streamAssistant = fakeAssistant(chat, [" Thinking..."], {
		role: "assistant",
		stopReason: "toolUse",
		content: [
			{ type: "thinking", thinking: "initial thinking" },
			{ type: "toolCall", name: "bash" },
		],
	});
	streamAssistant.isStreaming = true;
	const c2 = mkTool(chat, "bash", { command: "stream-2" }, { partial: true });
	chat.render(80);
	c1.setExpanded(true);
	const panel = openPanel();
	try {
		// Expand c1 inside the detail page and verify initial streamed chunk
		panel.component.handleMouse({
			type: "click",
			button: "left",
			clickCount: 1,
			x: 5,
			y: 2,
			screenX: 5,
			screenY: 2,
			width: 80,
			height: 40,
			shift: false,
			alt: false,
			ctrl: false,
		});
		const s1 = visible(panel.component.render(80));
		check(
			"overlay live stream: initial partial items shown",
			s1[0]?.includes("2 commands, 1 thought") &&
				s1.some((l) => l.includes("running…")) &&
				s1.some((l) => l.includes("┃ initial thinking")),
			s1.join(" | "),
		);

		// Stream new stdout chunk to c1, new thinking token, and append a 3rd tool
		(c1 as any).updateResult({ content: [{ type: "text", text: "running…\nchunk-2" }], isError: false }, true);
		streamAssistant.lastMessage.content[0].thinking = "initial thinking\nstreamed-thought-delta";
		mkTool(chat, "bash", { command: "stream-3" }, { partial: true });
		const s2 = visible(panel.component.render(80));
		check(
			"overlay live stream: new tool, stdout delta, and thinking delta update live",
			s2[0]?.includes("3 commands, 1 thought") &&
				s2.some((l) => l.includes("chunk-2")) &&
				s2.some((l) => l.includes("streamed-thought-delta")) &&
				s2.some((l) => l.includes("stream-3")),
			s2.join(" | "),
		);

		// Finish all tools -> header settles (no spinner)
		(c1 as any).updateResult({ content: [{ type: "text", text: "done-1" }], isError: false }, false);
		(c2 as any).updateResult({ content: [{ type: "text", text: "done-2" }], isError: false }, false);
		(chat.children[chat.children.length - 1] as any).updateResult({ content: [{ type: "text", text: "done-3" }], isError: false }, false);
		streamAssistant.isStreaming = false;
		const s3 = visible(panel.component.render(80));
		check(
			"overlay live stream: header settles when tools finish",
			s3[0]?.startsWith("3 commands, 1 thought") && !"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏".includes(s3[0]?.[0] ?? ""),
			s3[0],
		);
	} finally {
		panel.component.handleInput("\x1b");
		await settle();
	}
}

// ---------- running group click via handleMouse (before result arrives) ----------
{
	const chat = new Container();
	const a = mkTool(chat, "bash", { command: "sleep 10" }, { partial: true });
	// Simulate a brand-new running tool before its first result chunk arrives.
	(a as any).result = undefined;
	(a as any).isPartial = true;
	mkTool(chat, "bash", { command: "echo second" });
	chat.render(80);
	const beforeCount = panels.length;
	const res = (a as any).handleMouse({
		type: "click",
		button: "left",
		x: 4,
		y: 1,
		screenX: 4,
		screenY: 1,
		width: 80,
		height: 2,
		shift: false,
		alt: false,
		ctrl: false,
	});
	check(
		"clicking running summary (no result yet) opens detail page",
		res?.handled === true && panels.length === beforeCount + 1,
	);
	const panel = openPanel();
	panel.component.handleInput("\x1b");
	await settle();
}

// ---------- native ViewportTUI (setLayoutRoot + VStack + ScrollView) path ----------
{
	const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");
	const VIEWPORT_TUI = Symbol.for("@earendil-works/pi-tui/viewport");
	const originalRoot = new Container();
	let activeLayoutRoot: any = originalRoot;
	let searchClosedCount = 0;
	let selectionResetCount = 0;
	let vpCustomCalls: any[] = [];
	const vpTui: any = {
		[VIEWPORT_TUI]: true,
		mode: "fullscreen",
		terminal: { columns: 80, rows: 24 },
		children: [],
		get layoutRoot() {
			return activeLayoutRoot;
		},
		setLayoutRoot(next: any) {
			activeLayoutRoot = next;
		},
		closeSearch() {
			searchClosedCount++;
		},
		resetTextSelection() {
			selectionResetCount++;
		},
		requestRender() {},
	};
	const vpChat = new Container();
	vpTui.children = [vpChat];

	const makeVpTool = (cmd: string) => {
		const comp: any = new ToolExecutionComponent(
			"bash",
			`call-${++seq}`,
			{ command: cmd },
			{ outputPad: 1 },
			rendererFor("bash"),
			vpTui,
			"/tmp",
		);
		vpChat.addChild(comp);
		comp.updateResult({
			content: [{ type: "text", text: Array.from({ length: 15 }, (_, j) => `${cmd}-out-${j + 1}`).join("\n") }],
			isError: false,
		});
		return comp;
	};

	const t1 = makeVpTool("first-cmd");
	makeVpTool("second-cmd");
	makeVpTool("third-cmd");
	vpChat.render(80);

	// Temporarily swap capturedCtx via session_start to a ViewportTUI-capable ctx
	const vpPanels: { component: any; options: any; close: () => void }[] = [];
	const vpCtx: any = {
		hasUI: true,
		ui: {
			getToolsExpanded: () => false,
			custom(factory: any, options: any) {
				vpCustomCalls.push(options);
				let close!: () => void;
				const closed = new Promise<void>((resolve) => {
					close = () => resolve();
				});
				const component = factory(vpTui, panelTheme, undefined, () => close());
				vpPanels.push({ component, options, close });
				return closed;
			},
		},
	};
	for (const handler of eventHandlers.session_start ?? []) handler({}, vpCtx);

	t1.setExpanded(true);
	check(
		"ViewportTUI path opens via overlay: false",
		vpCustomCalls.length === 1 && vpCustomCalls[0]?.overlay === false,
		JSON.stringify(vpCustomCalls[0]),
	);

	const vstackNode = activeLayoutRoot?.[LAYOUT_NODE]?.();
	const headerEntry = vstackNode?.entries?.[0]?.component;
	const scrollView = vstackNode?.entries?.[1]?.component;
	const footerEntry = vstackNode?.entries?.[2]?.component;
	const scrollNode = scrollView?.[LAYOUT_NODE]?.();
	check(
		"ViewportTUI sets VStack with ScrollView(primary) + clears container handleMouse",
		activeLayoutRoot !== originalRoot &&
			vstackNode?.type === "vstack" &&
			vstackNode?.entries?.length === 3 &&
			scrollNode?.type === "scroll" &&
			scrollView?.primary === true &&
			activeLayoutRoot?.handleMouse === undefined &&
			scrollView?.handleMouse === undefined,
	);

	// Simulate ViewportTUI layout pass: tools start collapsed to 1 line each
	const bodyComp = scrollNode.component;
	const collapsedBodyLines = visible(bodyComp.render(79));
	check(
		"ViewportTUI defaults to collapsed tool rows",
		collapsedBodyLines.some((l) => l.includes("first-cmd")) &&
			!collapsedBodyLines.some((l) => l.includes("first-cmd-out-1")),
		collapsedBodyLines.join(" | "),
	);

	// Click tool 0 in ViewportTUI body to expand full output, then click again to collapse
	const vpExpand = bodyComp.handleMouse({
		type: "click",
		button: "left",
		clickCount: 1,
		x: 4,
		y: 0,
		screenX: 4,
		screenY: 2,
		width: 79,
		height: 3,
		shift: false,
		alt: false,
		ctrl: false,
	});
	const vpExpandedLines = visible(bodyComp.render(79));
	check(
		"ViewportTUI click expands tool to full output",
		vpExpand?.handled === true &&
			vpExpandedLines.some((l) => l === "first-cmd-out-1") &&
			vpExpandedLines.some((l) => l === "first-cmd-out-15"),
		vpExpandedLines.slice(0, 6).join(" | "),
	);
	bodyComp.handleMouse({
		type: "click",
		button: "left",
		clickCount: 1,
		x: 4,
		y: 0,
		screenX: 4,
		screenY: 2,
		width: 79,
		height: 17,
		shift: false,
		alt: false,
		ctrl: false,
	});
	check(
		"ViewportTUI second click collapses tool back",
		!visible(bodyComp.render(79)).some((l) => l === "first-cmd-out-1"),
	);

	// Press 'e' to expand all tools so ScrollView has scrollable overflow
	const vpController = vpPanels[0]!.component;
	vpController.handleInput("e");
	const bodyLines = bodyComp.render(79);
	scrollView.updateLayout(bodyLines.length, 20, () => {});
	const headerLines = visible(headerEntry.render(80));
	const footerLines = visible(footerEntry.render(80));
	check(
		"ViewportTUI header & footer render summary and hints",
		headerLines[0]?.includes("3 commands") &&
			headerLines[0]?.includes("ctrl+o / Esc [×]") &&
			footerLines[1]?.includes("3 items"),
		`${headerLines[0]} | ${footerLines[1]}`,
	);

	// Keyboard navigation drives ScrollView
	vpController.handleInput("j");
	check("ViewportTUI 'j' scrolls ScrollView down", scrollView.scrollTop === 1, `scrollTop=${scrollView.scrollTop}`);
	vpController.handleInput("]");
	check("ViewportTUI ']' jumps to next item", scrollView.scrollTop > 1, `scrollTop=${scrollView.scrollTop}`);
	vpController.handleInput("g");
	check("ViewportTUI 'g' scrolls to top", scrollView.scrollTop === 0, `scrollTop=${scrollView.scrollTop}`);
	vpController.handleInput("G");
	check("ViewportTUI 'G' scrolls to end", scrollView.scrollTop > 10, `scrollTop=${scrollView.scrollTop}`);

	// Esc closes and restores original layoutRoot + clears search/selection
	vpController.handleInput("\x1b");
	await settle();
	check(
		"ViewportTUI Esc restores layoutRoot, closes search, resets selection",
		activeLayoutRoot === originalRoot && searchClosedCount >= 1 && selectionResetCount >= 1,
		`restored=${activeLayoutRoot === originalRoot}, search=${searchClosedCount}, sel=${selectionResetCount}`,
	);

	// Simulate /reload calling dispose() directly while open
	t1.setExpanded(true);
	check("ViewportTUI re-opens after Esc", activeLayoutRoot !== originalRoot);
	const vpController2 = vpPanels[1]!.component;
	vpController2.dispose();
	check("ViewportTUI dispose() restores layoutRoot on reload", activeLayoutRoot === originalRoot);

	// Live streaming in ViewportTUI path when opened on a running group
	const liveVpChat = new Container();
	vpTui.children = [liveVpChat];
	const liveT1: any = new ToolExecutionComponent(
		"bash",
		`call-${++seq}`,
		{ command: "live-vp-1" },
		{ outputPad: 1 },
		rendererFor("bash"),
		vpTui,
		"/tmp",
	);
	liveVpChat.addChild(liveT1);
	liveT1.updateResult({ content: [{ type: "text", text: "vp-chunk-1" }], isError: true }, true);
	liveT1.result.isError = false;
	const liveT2: any = new ToolExecutionComponent(
		"bash",
		`call-${++seq}`,
		{ command: "live-vp-2" },
		{ outputPad: 1 },
		rendererFor("bash"),
		vpTui,
		"/tmp",
	);
	liveVpChat.addChild(liveT2);
	liveT2.updateResult({ content: [{ type: "text", text: "vp-chunk-2" }], isError: false }, true);
	liveVpChat.render(80);
	liveT1.setExpanded(true);

	const liveVstack = activeLayoutRoot?.[LAYOUT_NODE]?.();
	const liveHeader = liveVstack?.entries?.[0]?.component;
	const liveScroll = liveVstack?.entries?.[1]?.component;
	const liveBody = liveScroll?.[LAYOUT_NODE]?.()?.component;
	check("ViewportTUI running group enables follow='end'", liveScroll?.followEnd === true);

	// Append a new running tool while ViewportTUI page is open
	const liveT3: any = new ToolExecutionComponent(
		"bash",
		`call-${++seq}`,
		{ command: "live-vp-3" },
		{ outputPad: 1 },
		rendererFor("bash"),
		vpTui,
		"/tmp",
	);
	liveVpChat.addChild(liveT3);
	liveT3.updateResult({ content: [{ type: "text", text: "vp-chunk-3" }], isError: false }, true);
	const liveHeaderLines = visible(liveHeader.render(80));
	const liveBodyLines = visible(liveBody.render(79));
	check(
		"ViewportTUI streams new tools and header count live",
		liveHeaderLines[0]?.includes("3 commands") && liveBodyLines.some((l) => l.includes("live-vp-3")),
		`${liveHeaderLines[0]} | ${liveBodyLines.join(" | ")}`,
	);
	liveT1.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
	liveT2.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
	liveT3.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
	vpPanels[2]!.component.handleInput("\x1b");
	await settle();

	// Dynamic footer labels + ctrl+shift+F spacing (tools + thoughts, then tools only)
	{
		const footerChat = new Container();
		vpTui.children = [footerChat];
		const ft1: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "ft-1" }, { outputPad: 1 }, rendererFor("bash"), vpTui, "/tmp");
		footerChat.addChild(ft1);
		ft1.updateResult({ content: [{ type: "text", text: "ok-1" }], isError: false });
		fakeAssistant(footerChat, [" Thinking..."], {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{ type: "thinking", thinking: "pondering footer labels" },
				{ type: "toolCall", name: "bash" },
			],
		});
		const ft2: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "ft-2" }, { outputPad: 1 }, rendererFor("bash"), vpTui, "/tmp");
		footerChat.addChild(ft2);
		ft2.updateResult({ content: [{ type: "text", text: "ok-2" }], isError: false });
		footerChat.render(120);
		ft1.setExpanded(true);

		const ftVstack = activeLayoutRoot?.[LAYOUT_NODE]?.();
		const ftFooter = ftVstack?.entries?.[2]?.component;
		const ftPanel = vpPanels[vpPanels.length - 1]!.component;
		const f1 = visible(ftFooter.render(120))[1] ?? "";
		check(
			"ViewportTUI footer renders ctrl+shift+F find without overlap and initial action verbs",
			f1.includes("ctrl+shift+F find") && f1.includes("e expand tools") && f1.includes("t hide thinking"),
			f1,
		);
		ftPanel.handleInput("e");
		const f2 = visible(ftFooter.render(120))[1] ?? "";
		check("ViewportTUI footer updates to e collapse tools after 'e'", f2.includes("e collapse tools") && f2.includes("t hide thinking"), f2);
		ftPanel.handleInput("t");
		const f3 = visible(ftFooter.render(120))[1] ?? "";
		check("ViewportTUI footer updates to t show thoughts after 't'", f3.includes("e collapse tools") && f3.includes("t show thinking"), f3);
		ftPanel.handleInput("\x1b");
		await settle();

		// Tools only (no thoughts) omits 't hide/show thinking' from footer
		const toolsOnlyChat = new Container();
		vpTui.children = [toolsOnlyChat];
		const to1: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "to-1" }, { outputPad: 1 }, rendererFor("bash"), vpTui, "/tmp");
		const to2: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "to-2" }, { outputPad: 1 }, rendererFor("bash"), vpTui, "/tmp");
		toolsOnlyChat.addChild(to1);
		toolsOnlyChat.addChild(to2);
		to1.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		to2.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		toolsOnlyChat.render(120);
		to1.setExpanded(true);
		const toFooter = activeLayoutRoot?.[LAYOUT_NODE]?.()?.entries?.[2]?.component;
		const toLine = visible(toFooter.render(120))[1] ?? "";
		check("ViewportTUI tools-only footer omits thinking hint", toLine.includes("e expand tools") && !toLine.includes("thinking"), toLine);
		vpPanels[vpPanels.length - 1]!.component.handleInput("\x1b");
		await settle();
	}

	// Default scroll to bottom on open for a settled group (ViewportTUI path)
	{
		const bottomVpChat = new Container();
		vpTui.children = [bottomVpChat];
		let firstRow: any;
		for (let i = 0; i < 30; i++) {
			const row: any = new ToolExecutionComponent(
				"bash",
				`call-${++seq}`,
				{ command: `settled-vp-${i}` },
				{ outputPad: 1 },
				rendererFor("bash"),
				vpTui,
				"/tmp",
			);
			bottomVpChat.addChild(row);
			row.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
			if (i === 0) firstRow = row;
		}
		bottomVpChat.render(80);
		firstRow.setExpanded(true);

		const bVstack = activeLayoutRoot?.[LAYOUT_NODE]?.();
		const bScroll = bVstack?.entries?.[1]?.component;
		const bBody = bScroll?.[LAYOUT_NODE]?.()?.component;
		const bLines = bBody.render(79);
		bScroll.updateLayout(bLines.length, 20, () => {});
		check(
			"ViewportTUI settled group defaults to bottom scroll on open",
			bScroll.followEnd === true && bLines.length > 20 && bScroll.scrollTop === bLines.length - 20,
			`followEnd=${bScroll.followEnd}, scrollTop=${bScroll.scrollTop}, lines=${bLines.length}`,
		);
		const bottomController = vpPanels[vpPanels.length - 1]!.component;
		const expectedBefore = bLines.length - 20;
		bottomController.handleInput("k");
		check(
			"ViewportTUI 'k' scrolls up from bottom and disables follow",
			bScroll.scrollTop === expectedBefore - 1 && bScroll.isFollowingEnd === false,
			`scrollTop=${bScroll.scrollTop}, expected=${expectedBefore - 1}, isFollowingEnd=${bScroll.isFollowingEnd}`,
		);
		bottomController.handleInput("\x1b");
		await settle();
	}

	// Restore panelCtx for any subsequent tests
	for (const handler of eventHandlers.session_start ?? []) handler({}, panelCtx);

	// Default scroll to bottom on open for a settled group (GroupPanelComponent overlay path)
	{
		const bottomOverlayChat = new Container();
		if (fakeUi.children[0] !== bottomOverlayChat) fakeUi.children = [bottomOverlayChat];
		let firstOverlayRow: any;
		for (let i = 0; i < 45; i++) {
			const row = mkTool(bottomOverlayChat, "bash", { command: `cmd-${i}` });
			if (i === 0) firstOverlayRow = row;
		}
		bottomOverlayChat.render(80);
		firstOverlayRow.setExpanded(true);
		const overlayPanel = openPanel();
		const firstFrame = visible(overlayPanel.component.render(80));
		check(
			"GroupPanelComponent settled group defaults to bottom on open",
			firstFrame.some((l) => l.includes("cmd-44")) && !firstFrame.some((l) => l.includes("cmd-0")),
			firstFrame.slice(0, 5).join(" | "),
		);
		overlayPanel.component.handleInput("g");
		const topFrame = visible(overlayPanel.component.render(80));
		check(
			"GroupPanelComponent 'g' scrolls back to top",
			topFrame.some((l) => l.includes("cmd-0")),
			topFrame.slice(0, 5).join(" | "),
		);
		overlayPanel.component.handleInput("\x1b");
		await settle();
	}
}

// ---------- Ctrl+O shortcut & summary hint tests ----------
{
	const terminalInputListeners = new Set<(data: string) => any>();
	let hasOverlayFlag = false;
	const scUi: any = {
		requestRender() {},
		hasOverlay: () => hasOverlayFlag,
		children: [],
	};
	const scCtx: any = {
		hasUI: true,
		ui: {
			getToolsExpanded: () => false,
			onTerminalInput(listener: (data: string) => any) {
				terminalInputListeners.add(listener);
				return () => terminalInputListeners.delete(listener);
			},
			custom(factory: any, options: any) {
				let close!: () => void;
				const closed = new Promise<void>((resolve) => {
					close = () => {
						closedPanels++;
						resolve();
					};
				});
				const component = factory({ terminal: { rows: 40, columns: 80 }, requestRender() {} }, panelTheme, undefined, () => close());
				panels.push({ component, options, close });
				return closed;
			},
		},
	};
	for (const handler of eventHandlers.session_start ?? []) handler({}, scCtx);
	const sendTerminal = (data: string) => {
		for (const fn of terminalInputListeners) {
			const res = fn(data);
			if (res?.consume) return res;
		}
		return undefined;
	};

	// When no group exists in knownParents/recent chat, Ctrl+O falls through (undefined)
	const emptyChat = new Container();
	scUi.children = [emptyChat];
	// Lone tool without thinking is NOT a group
	const lone: any = new ToolExecutionComponent("read", `call-${++seq}`, { path: "/tmp/lone.txt" }, {}, rendererFor("read"), scUi, "/tmp");
	emptyChat.addChild(lone);
	lone.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	emptyChat.render(80);
	check("Ctrl+O falls through when no group exists", sendTerminal("\x0f") === undefined);

	// Narrow width summary omits hint without clipping counts
	const chat = new Container();
	scUi.children = [chat];
	const makeScTool = (cmd: string, partial = false) => {
		const comp: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: cmd }, {}, rendererFor("bash"), scUi, "/tmp");
		chat.addChild(comp);
		if (partial) comp.updateResult({ content: [{ type: "text", text: "running…" }], isError: false }, true);
		else comp.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		return comp;
	};
	makeScTool("echo 1");
	makeScTool("echo 2");
	const narrowSummary = visible(chat.render(24))[0] ?? "";
	const wideSummary = visible(chat.render(80))[0] ?? "";
	check(
		"summary shows hint at 80 cols and omits hint cleanly at 24 cols",
		wideSummary === "+ 2 commands (Click or Ctrl+O to expand)" && narrowSummary === "+ 2 commands",
		`wide=${wideSummary} | narrow=${narrowSummary}`,
	);

	// Key release event for Ctrl+O (Kitty protocol release) must be ignored
	const beforeRelease = panels.length;
	check("Ctrl+O key release is ignored", sendTerminal("\x1b[111;5:3u") === undefined && panels.length === beforeRelease);

	// When another overlay is active, Ctrl+O falls through
	hasOverlayFlag = true;
	check("Ctrl+O falls through when another overlay is active", sendTerminal("\x0f") === undefined);
	hasOverlayFlag = false;

	// Ctrl+O opens fullscreen page for latest group and consumes the key
	const beforeOpen = panels.length;
	const openRes = sendTerminal("\x0f");
	check("Ctrl+O opens fullscreen detail page", openRes?.consume === true && panels.length === beforeOpen + 1);
	const scPanel = openPanel();
	const hdrWide = visible(scPanel.component.render(80))[0] ?? "";
	const hdrNarrow = visible(scPanel.component.render(50))[0] ?? "";
	check(
		"header close label adapts at >=60 vs <60 cols",
		hdrWide.includes("ctrl+o / Esc [×]") && hdrNarrow.includes("Esc [×]") && !hdrNarrow.includes("ctrl+o / Esc [×]"),
		`wide=${hdrWide} | narrow=${hdrNarrow}`,
	);

	// Pressing Ctrl+O again closes the open fullscreen detail page
	const closedBeforeCtrlO = closedPanels;
	const closeRes = sendTerminal("\x0f");
	await settle();
	check("Ctrl+O again closes open fullscreen detail page", closeRes?.consume === true && closedPanels === closedBeforeCtrlO + 1);

	// Also verify handleInput("\x0f") directly closes GroupPanelComponent
	sendTerminal("\x0f");
	const scPanel2 = openPanel();
	const closedBeforeInput = closedPanels;
	scPanel2.component.handleInput("\x0f");
	await settle();
	check("handleInput Ctrl+O closes detail component", closedPanels === closedBeforeInput + 1);

	// Running group is preferred over an earlier settled group when pressing Ctrl+O
	textAssistant(chat, "done first");
	makeScTool("echo 3", true);
	makeScTool("echo 4");
	chat.render(80);
	sendTerminal("\x0f");
	const scPanel3 = openPanel();
	const runningHdr = visible(scPanel3.component.render(80))[0] ?? "";
	check("Ctrl+O targets the latest/running group", runningHdr.includes("echo 3") || visible(scPanel3.component.render(80)).some((l) => l.includes("echo 3")), runningHdr);
	scPanel3.component.handleInput("\x1b");
	await settle();

	// Hint cache invalidation, historical clickability, and running earlier group precedence
	{
		const hintChat = new Container();
		scUi.children = [hintChat];
		const g1First = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "g1-a" }, {}, rendererFor("bash"), scUi, "/tmp") as any;
		const g1Second = new ToolExecutionComponent("read", `call-${++seq}`, { path: "/tmp/g1-b.txt" }, {}, rendererFor("read"), scUi, "/tmp") as any;
		hintChat.addChild(g1First);
		hintChat.addChild(g1Second);
		g1First.updateResult({ content: [{ type: "text", text: "ok1" }], isError: false });
		g1Second.updateResult({ content: [{ type: "text", text: "ok2" }], isError: false });

		const firstRender = visible(hintChat.render(80));
		check(
			"single latest group shows Click or Ctrl+O hint initially",
			JSON.stringify(firstRender) === JSON.stringify(["+ 1 command, 1 read (Click or Ctrl+O to expand)"]),
			firstRender.join(" | "),
		);

		// Append a new group after text; Group 1 cache must invalidate and drop its hint
		textAssistant(hintChat, "between groups");
		const g2First = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "g2-a" }, {}, rendererFor("bash"), scUi, "/tmp") as any;
		const g2Second = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "g2-b" }, {}, rendererFor("bash"), scUi, "/tmp") as any;
		hintChat.addChild(g2First);
		hintChat.addChild(g2Second);
		g2First.updateResult({ content: [{ type: "text", text: "ok3" }], isError: false });
		g2Second.updateResult({ content: [{ type: "text", text: "ok4" }], isError: false });

		const afterGroup2 = visible(hintChat.render(80));
		check(
			"appending a newer group removes hint from historical group via cache invalidation",
			JSON.stringify(afterGroup2) === JSON.stringify(["+ 1 command, 1 read", "between groups", "+ 2 commands (Click or Ctrl+O to expand)"]),
			afterGroup2.join(" | "),
		);

		// Historical group (without hint) remains directly clickable
		g1First.setExpanded(true);
		const histPanel = openPanel();
		const histLines = visible(histPanel.component.render(80));
		check(
			"historical group without hint still opens on click",
			histLines.some((l) => l.includes("g1-a")) && histLines.some((l) => l.includes("g1-b.txt")),
			histLines.join(" | "),
		);
		histPanel.component.handleInput("\x1b");
		await settle();

		// Earlier running group takes Ctrl+O target precedence and carries the hint
		g1First.updateResult({ content: [{ type: "text", text: "still running" }], isError: false }, true);
		const withEarlierRunning = visible(hintChat.render(80));
		const g1Summary = withEarlierRunning.find((l) => l.includes("1 command, 1 read")) ?? "";
		const g2Summary = withEarlierRunning.find((l) => l.includes("2 commands")) ?? "";
		check(
			"running earlier group gets hint while later settled group drops hint",
			g1Summary.includes("(Click or Ctrl+O to expand)") && g2Summary === "+ 2 commands",
			withEarlierRunning.join(" | "),
		);
		sendTerminal("\x0f");
		const runningEarlyPanel = openPanel();
		const runningEarlyLines = visible(runningEarlyPanel.component.render(80));
		check(
			"Ctrl+O opens the running earlier group matching the hint",
			runningEarlyLines.some((l) => l.includes("g1-a")),
			runningEarlyLines.join(" | "),
		);
		runningEarlyPanel.component.handleInput("\x1b");
		await settle();
	}

	// Restore panelCtx
	for (const handler of eventHandlers.session_start ?? []) handler({}, panelCtx);
}

// ---------- skill recognition via read & bash ----------
{
	setRegisteredSkillsForTest([
		{ name: "exa", filePath: "/root/.agents/skills/exa/SKILL.md", baseDir: "/root/.agents/skills/exa" },
		{
			name: "custom-skill",
			filePath: "/opt/custom/my-skill/SKILL.md",
			baseDir: "/opt/custom/my-skill",
		},
	]);

	// 1. Strict read detection: ONLY <skillDir>/SKILL.md counts as skill load
	check(
		"read SKILL.md recognized as skill",
		readSkillNameFromArgs({ path: "/root/.agents/skills/exa/SKILL.md" }, "/tmp") === "exa",
	);
	check(
		"read registered custom-path SKILL.md recognized via index",
		readSkillNameFromArgs({ path: "/opt/custom/my-skill/SKILL.md" }, "/tmp") === "custom-skill",
	);
	check(
		"read fallback project-local .agents/skills/foo/SKILL.md recognized",
		readSkillNameFromArgs({ path: ".agents/skills/foo/SKILL.md" }, "/work/repo") === "foo",
	);
	check(
		"read skill subdirectory file (references/api.md) stays normal read",
		readSkillNameFromArgs({ path: "/root/.agents/skills/exa/references/api.md" }, "/tmp") === undefined,
	);
	check(
		"read skill script (wb.py) stays normal read",
		readSkillNameFromArgs({ path: "/root/.agents/skills/bing-rewards/wb.py" }, "/tmp") === undefined,
	);
	check(
		"edit/write on SKILL.md stays edit/write, not skill",
		readSkillNameOf({ toolName: "edit", args: { path: "/root/.agents/skills/exa/SKILL.md" } }) === undefined &&
			readSkillNameOf({ toolName: "write", args: { path: "/root/.agents/skills/exa/SKILL.md" } }) === undefined,
	);

	// 2. Bash reading SKILL.md is NOT a skill load or skill execution
	check(
		"bash cat SKILL.md is not recognized as skill",
		bashSkillScriptOf("cat /root/.agents/skills/exa/SKILL.md", "/tmp") === undefined,
	);
	check(
		"bash rg SKILL.md is not recognized as skill",
		bashSkillScriptOf("rg -n 'search' /root/.agents/skills/exa/SKILL.md", "/tmp") === undefined,
	);

	// 3. Bash executing skill scripts IS recognized (keeps command count + tags skill + simplifies command)
	const exaDirect = bashSkillScriptOf('~/.agents/skills/exa/exa search --num-results 8 "Rex"', "/tmp");
	check(
		"bash direct skill executable detected and simplified",
		exaDirect?.skillName === "exa" && exaDirect.displayCommand === 'search --num-results 8 "Rex"',
		JSON.stringify(exaDirect),
	);
	const exaAlias = bashSkillScriptOf('E=~/.agents/skills/exa/exa; $E contents "https://example.com"', "/tmp");
	check(
		"bash var alias skill executable detected",
		exaAlias?.skillName === "exa",
		JSON.stringify(exaAlias),
	);
	const cdPy = bashSkillScriptOf('cd /root/.agents/skills/bing-rewards && python3 wb.py navigate \'{"url":"https://bing.com"}\'', "/tmp");
	check(
		"bash cd + python3 skill script detected and cd stripped",
		cdPy?.skillName === "bing-rewards" && cdPy.displayCommand.startsWith("python3 wb.py navigate"),
		JSON.stringify(cdPy),
	);
	const projBash = bashSkillScriptOf(
		"bash .agents/skills/codex-upstream-reapply/scripts/start_from_tag.sh --remote upstream",
		"/coding/codex",
	);
	check(
		"bash runner + project skill script detected",
		projBash?.skillName === "codex-upstream-reapply" &&
			projBash.displayCommand === "bash scripts/start_from_tag.sh --remote upstream",
		JSON.stringify(projBash),
	);

	// 4. groupCounts + UI rendering integration
	const chat = new Container();
	if (fakeUi.children[0] !== chat) fakeUi.children = [chat];
	const rExa = mkTool(chat, "read", { path: "/root/.agents/skills/exa/SKILL.md" });
	mkTool(chat, "read", { path: "/root/.agents/skills/exa/references/api.md" });
	const bExa1 = mkTool(chat, "bash", { command: '~/.agents/skills/exa/exa search "foo"' });
	mkTool(chat, "bash", { command: '~/.agents/skills/exa/exa contents "https://example.com"' });
	mkTool(chat, "bash", { command: '~/.agents/skills/exa/exa answer "bar"' });

	const summaryLines = visible(chat.render(80));
	check(
		"read SKILL.md + 3 exa bash + 1 ref read => 3 commands, 1 read, 1 skill",
		summaryLines[0] === "+ 3 commands, 1 read, 1 skill (Click or Ctrl+O to expand)",
		summaryLines.join(" | "),
	);

	// Open detail view to verify `skills:exa` single-line rendering for both read and bash
	(rExa as any).setExpanded(true);
	const panel = openPanel();
	const detailLines = visible(panel.component.render(80));
	check(
		"read SKILL.md renders as skills:exa",
		detailLines.some((l) => l.includes("skills:exa") && !l.includes("/SKILL.md")),
		detailLines.join(" | "),
	);
	check(
		"bash skill script renders with skills:exa $ prefix",
		detailLines.some((l) => l.includes('skills:exa $ search "foo"')),
		detailLines.join(" | "),
	);
	check(
		"read references/api.md still renders as normal read",
		detailLines.some((l) => l.includes("read") && l.includes("api.md")),
		detailLines.join(" | "),
	);
	panel.component.handleInput("\x1b");
	await settle();
	void bExa1;

	// powershell skill script renders with `skills:<name> PS> <command>`
	{
		const psChat = new Container();
		fakeUi.children = [psChat];
		mkTool(psChat, "powershell", { command: "/root/.agents/skills/exa/run.ps1 -Flag" });
		const psLines = visible(psChat.render(80));
		check(
			"powershell skill script renders with skills:exa PS> prefix",
			psLines.some((l) => l.includes("skills:exa PS> run.ps1 -Flag")),
			psLines.join(" | "),
		);
		fakeUi.children = [chat];
	}

	// 5. Real pi.getCommands() shape: shared discovery baseDir (e.g. ~/.agents, ~/.pi/agent) must not hijack sibling skills or non-skill files
	{
		setRegisteredSkillsForTest(undefined);
		toolTui({
			on() {},
			setHiddenThinkingLabel() {},
			registerToolRenderer() {},
			registerCommand() {},
			getCommands: () => [
				{
					name: "skill:bing-rewards",
					source: "skill",
					sourceInfo: { path: "/root/.agents/skills/bing-rewards/SKILL.md", baseDir: "/root/.agents" },
				},
				{
					name: "skill:exa",
					source: "skill",
					sourceInfo: { path: "/root/.agents/skills/exa/SKILL.md", baseDir: "/root/.agents" },
				},
				{
					name: "skill:zcode",
					source: "skill",
					sourceInfo: { path: "/root/.agents/skills/zcode/SKILL.md", baseDir: "/root/.agents" },
				},
				{
					name: "skill:pi-upgrade",
					source: "skill",
					sourceInfo: { path: "/root/.pi/agent/skills/pi-upgrade/SKILL.md", baseDir: "/root/.pi/agent" },
				},
				{
					name: "skill:standalone",
					source: "skill",
					sourceInfo: { path: "/root/.pi/agent/skills/standalone.md", baseDir: "/root/.pi/agent/skills" },
				},
			],
		} as any);
		refreshSkillIndex();

		const watchCmd =
			'cd /root/.agents/skills/bing-rewards && python3 watch.py "$(cat /tmp/br/search.pid)" /tmp/br/search.log 20 2>&1 | tail -60';
		const watchMatch = bashSkillScriptOf(watchCmd, "/tmp");
		check(
			"cd + python3 + pipe skill script attributed to bing-rewards (not zcode) with cd stripped",
			watchMatch?.skillName === "bing-rewards" &&
				watchMatch.displayCommand ===
					'python3 watch.py "$(cat /tmp/br/search.pid)" /tmp/br/search.log 20 2>&1 | tail -60',
			JSON.stringify(watchMatch),
		);
		check(
			"script under ~/.pi/agent/extensions not hijacked by pi-upgrade shared baseDir",
			bashSkillScriptOf("node /root/.pi/agent/extensions/test/tool-tui.test.mts", "/tmp") === undefined,
		);
		check(
			"shared helper script directly in ~/.agents/skills not hijacked by zcode",
			bashSkillScriptOf("bash /root/.agents/skills/check-skills.sh", "/tmp") === undefined,
		);
		check(
			"loose root .md skill does not claim skills/ directory",
			bashSkillScriptOf("python3 /root/.pi/agent/skills/helper.py", "/tmp") === undefined,
		);
		check(
			"read bing-rewards SKILL.md recognized via refreshed command index",
			readSkillNameFromArgs({ path: "/root/.agents/skills/bing-rewards/SKILL.md" }, "/tmp") === "bing-rewards",
		);

		// 6. Bare $PATH verbs after cd <skillDir> are NOT treated as skill scripts
		check(
			"cd <skillDir> && sleep 1 is not recognized as skill",
			bashSkillScriptOf("cd /root/.agents/skills/bing-rewards && sleep 1", "/tmp") === undefined,
		);
		check(
			"cd <skillDir> && echo hi && date is not recognized as skill",
			bashSkillScriptOf("cd /root/.agents/skills/bing-rewards && echo hi && date", "/tmp") === undefined,
		);
		const relExec = bashSkillScriptOf("cd /root/.agents/skills/bing-rewards && ./run.sh --flag", "/tmp");
		check(
			"cd <skillDir> && ./run.sh --flag IS recognized as skill",
			relExec?.skillName === "bing-rewards" && relExec.displayCommand === "run.sh --flag",
			JSON.stringify(relExec),
		);

		// 7. nohup wrapper + env var + standalone & background separator
		const nohupCmd =
			"cd /root/.agents/skills/bing-rewards && WB_SESSION=bing-rewards nohup python3 search_loop.py 45 0 30 > /tmp/br/search.log 2>&1 & echo $! > /tmp/br/search.pid";
		const nohupMatch = bashSkillScriptOf(nohupCmd, "/tmp");
		check(
			"cd + env + nohup + python3 + & background recognized as bing-rewards with cd stripped",
			nohupMatch?.skillName === "bing-rewards" &&
				nohupMatch.displayCommand.startsWith("WB_SESSION=bing-rewards nohup python3 search_loop.py"),
			JSON.stringify(nohupMatch),
		);

		// 8. Cross-skill cd does not strip unrelated cd
		const crossCd = bashSkillScriptOf(
			"cd /root/.agents/skills/exa && python3 /root/.agents/skills/bing-rewards/watch.py",
			"/tmp",
		);
		check(
			"cross-skill cd preserves unrelated cd prefix",
			crossCd?.skillName === "bing-rewards" && crossCd.displayCommand.includes("cd /root/.agents/skills/exa"),
			JSON.stringify(crossCd),
		);

		// 9. Collision guard in buildSkillIndexFromEntries when explicit baseDirs collide
		setRegisteredSkillsForTest([
			{ name: "alpha", filePath: "/opt/shared/a/SKILL.md", baseDir: "/opt/shared" },
			{ name: "beta", filePath: "/opt/shared/b/SKILL.md", baseDir: "/opt/shared" },
		]);
		check(
			"colliding explicit baseDir is rejected rather than claimed by last skill",
			bashSkillScriptOf("python3 /opt/shared/other.py", "/tmp") === undefined,
		);
	}
	setRegisteredSkillsForTest(undefined);
}

// ---------- codemode collapsed call count ----------
{
	const chat = new Container();
	if (fakeUi.children[0] !== chat) fakeUi.children = [chat];
	const cm = mkTool(chat, "codemode", { code: "await tools.read({path:'/tmp/a'})" });
	(cm as any).updateResult({
		content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\nok" }],
		details: {
			calls: [
				{ name: "read", args: "a", status: "ok" },
				{ name: "bash", args: "ls", status: "ok" },
				{ name: "read", args: "b", status: "ok" },
			],
		},
		isError: false,
	});
	const cmLines = visible(chat.render(80));
	check(
		"lone codemode collapsed row shows call count",
		cmLines.some((l) => l.includes("codemode") && l.includes("3 calls")),
		cmLines.join(" | "),
	);
}

// ---------- live progress modes (inline / widget / off) & /tool-live ----------
{
	const widgets = new Map<string, { component: any; options: any }>();
	const notifications: string[] = [];
	const commands: Record<string, { description: string; handler: Function }> = {};
	let selectedPick: string | undefined;
	const liveUi: any = { requestRender() {}, children: [] };
	const liveCtx: any = {
		hasUI: true,
		ui: {
			getToolsExpanded: () => false,
			setWidget(key: string, factory: any, options?: any) {
				if (factory === undefined) {
					widgets.delete(key);
				} else if (typeof factory === "function") {
					widgets.set(key, { component: factory(liveUi, panelTheme), options });
				}
			},
			notify(msg: string) {
				notifications.push(msg);
			},
			select: async () => selectedPick,
		},
	};
	let liveRegisterRenderer: any;
	toolTui({
		on(event: string, handler: any) {
			(eventHandlers[event] ??= []).push(handler);
		},
		setHiddenThinkingLabel() {},
		registerToolRenderer(fn: any) {
			liveRegisterRenderer = fn;
		},
		registerCommand(name: string, def: any) {
			commands[name] = def;
		},
	} as any);
	const liveRendererFor = (name: string) => liveRegisterRenderer(name, () => nativeByName[name]?.());
	for (const handler of eventHandlers.session_start ?? []) handler({}, liveCtx);

	// 1. inline mode: shows summary + capped rolling drawer while running, collapses to 1 line when settled
	setToolLiveConfig({ liveMode: "inline", liveMaxLines: 4 }, false);
	const chat = new Container();
	liveUi.children = [chat];
	const t1: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "step-1" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
	chat.addChild(t1);
	t1.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	const a1 = fakeAssistant(chat, [], {
		role: "assistant",
		stopReason: "toolUse",
		content: [{ type: "thinking", thinking: "evaluating step 2\nstill narrowing down" }],
	});
	a1.isStreaming = true;
	const t2: any = new ToolExecutionComponent("read", `call-${++seq}`, { path: "/tmp/f2.txt" }, {}, liveRendererFor("read"), liveUi, "/tmp");
	chat.addChild(t2);
	t2.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	const t3: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "step-3" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
	chat.addChild(t3);
	t3.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	const t4: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "step-4" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
	chat.addChild(t4);
	t4.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	const t5: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "step-5-live" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
	chat.addChild(t5);
	t5.updateResult({ content: [{ type: "text", text: "running..." }], isError: false }, true);

	const inlineRunning = visible(chat.render(80));
	check(
		"inline live mode caps height to 1 summary + liveMaxLines (4) = 5 lines",
		inlineRunning.length === 5 &&
			inlineRunning[1]!.startsWith("│") &&
			!inlineRunning.some((l) => l.includes("step-1")) &&
			inlineRunning.some((l) => l.includes("step-5-live")),
		inlineRunning.join(" | "),
	);
	check("inline mode does not mount widget", !widgets.has("tool-tui-live"));

	// Verify buildLiveDrawerLines includes streaming thinking lines when within tail
	const liveRun = runAround(chat.children, 0);
	const fullDrawer = visible(buildLiveDrawerLines(liveRun, chat.children, panelTheme, 80, 10));
	check(
		"live drawer shows both thinking and tools chronologically",
		fullDrawer.some((l) => l.includes("evaluating step 2")) && fullDrawer.some((l) => l.includes("step-5-live")),
		fullDrawer.join(" | "),
	);

	// 2. Switch to widget mode while running: transcript collapses to 1 line, widget mounts aboveEditor
	await commands["tool-live"]!.handler("widget", liveCtx);
	const widgetTranscript = visible(chat.render(80));
	const mounted = widgets.get("tool-tui-live");
	const widgetLines = mounted ? visible(mounted.component.render(80)) : [];
	check(
		"widget mode keeps transcript at 1 line and mounts aboveEditor widget",
		widgetTranscript.length === 1 &&
			mounted?.options?.placement === "aboveEditor" &&
			widgetLines.length === 5 &&
			widgetLines[0]!.includes("4 commands, 1 read, 1 thought") &&
			widgetLines.some((l) => l.includes("step-5-live")),
		`tx=${widgetTranscript.length}, w=${widgetLines.join(" | ")}`,
	);

	// 3. Settling the group unmounts widget and returns inline mode to 1 line
	t5.updateResult({ content: [{ type: "text", text: "done" }], isError: false });
	a1.isStreaming = false;
	const settledWidgetTx = visible(chat.render(80));
	check(
		"settling group unmounts widget and keeps 1 summary line",
		settledWidgetTx.length === 1 && settledWidgetTx[0]!.startsWith("+") && !widgets.has("tool-tui-live"),
		settledWidgetTx.join(" | "),
	);

	// 4. off mode: running group stays 1 summary line and does not mount widget
	t5.updateResult({ content: [{ type: "text", text: "running again" }], isError: false }, true);
	await commands["tool-live"]!.handler("off", liveCtx);
	const offRunning = visible(chat.render(80));
	check(
		"off mode hides live drawer and widget while running",
		offRunning.length === 1 && !widgets.has("tool-tui-live"),
		offRunning.join(" | "),
	);

	// 5. /tool-live interactive select + mode defaults + lines parsing
	check(
		"parseToolLiveCommandArgs handles inline/widget/off/lines/auto/status",
		JSON.stringify(parseToolLiveCommandArgs("widget 8")) === JSON.stringify({ kind: "set", patch: { liveMode: "widget", liveMaxLines: 8 } }) &&
			JSON.stringify(parseToolLiveCommandArgs("lines 50")) === JSON.stringify({ kind: "set", patch: { liveMaxLines: 50 } }) &&
			JSON.stringify(parseToolLiveCommandArgs("lines 999")) === JSON.stringify({ kind: "set", patch: { liveMaxLines: 100 } }) &&
			JSON.stringify(parseToolLiveCommandArgs("lines auto")) === JSON.stringify({ kind: "set", patch: { liveMaxLines: undefined } }) &&
			parseToolLiveCommandArgs("status").kind === "status",
	);
	await commands["tool-live"]!.handler("lines auto", liveCtx);
	check(
		"inline default max lines is 12 when override cleared",
		(() => {
			setToolLiveConfig({ liveMode: "inline" }, false);
			return getToolLiveConfig().liveMaxLines === 12;
		})(),
		`inlineMax=${getToolLiveConfig().liveMaxLines}`,
	);
	check(
		"widget default max lines is 6 when override cleared",
		(() => {
			setToolLiveConfig({ liveMode: "widget" }, false);
			return getToolLiveConfig().liveMaxLines === 6;
		})(),
		`widgetMax=${getToolLiveConfig().liveMaxLines}`,
	);
	selectedPick = "inline — live stream below summary line";
	await commands["tool-live"]!.handler("", liveCtx);
	check(
		"/tool-live interactive select switches back to inline and persists to test config path",
		getToolLiveConfig().liveMode === "inline" && getToolLiveConfig().liveMaxLines === 12,
	);
	setToolLiveConfig({ liveMode: "inline", liveMaxLines: undefined }, false);
	t5.updateResult({ content: [{ type: "text", text: "done" }], isError: false });
	chat.render(80);

	// 6. Multi-turn stability across inter-tool gaps, prose collapse, and agent_end collapse
	{
		let idleFlag = false;
		const gapCtx: any = {
			hasUI: true,
			isIdle: () => idleFlag,
			ui: liveCtx.ui,
		};
		for (const handler of eventHandlers.session_start ?? []) handler({}, gapCtx);
		for (const handler of eventHandlers.agent_start ?? []) handler({}, gapCtx);

		const gapChat = new Container();
		liveUi.children = [gapChat];

		// Earlier settled group followed by prose should stay collapsed even while agent is active
		const early1: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "early-1" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		const early2: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "early-2" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		gapChat.addChild(early1);
		gapChat.addChild(early2);
		early1.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		early2.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		textAssistant(gapChat, "earlier prose boundary");

		// Active tail group: Turn 1 thinking + tool 1 finishes, waiting for LLM (all members settled!)
		const turn1A = fakeAssistant(gapChat, [], {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "thinking", thinking: "plan turn 1" }, { type: "toolCall", name: "bash" }],
		});
		turn1A.isStreaming = false;
		const gt1: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "gap-cmd-1" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		gapChat.addChild(gt1);
		gt1.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });

		const gapFrame1 = visible(gapChat.render(80));
		check(
			"inline live drawer stays open after tool 1 completes while waiting for LLM (earlier group stays collapsed)",
			gapFrame1[0] === "+ 2 commands" &&
				gapFrame1.some((l) => l.includes("▸ thinking: plan turn 1")) &&
				gapFrame1.some((l) => l.includes("✓ gap-cmd-1")) &&
				!gapFrame1.some((l) => l.startsWith("+ 1 command, 1 thought")),
			gapFrame1.join(" | "),
		);

		// Widget mode also stays mounted during inter-tool gap
		setToolLiveConfig({ liveMode: "widget", liveMaxLines: 6 }, false);
		gapChat.render(80);
		check("widget mode stays mounted during inter-tool LLM wait", widgets.has("tool-tui-live"));
		setToolLiveConfig({ liveMode: "inline", liveMaxLines: 12 }, false);

		// Turn 2 thinking + tool 2 finishes -> still expanded
		const turn2A = fakeAssistant(gapChat, [], {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "thinking", thinking: "plan turn 2" }, { type: "toolCall", name: "bash" }],
		});
		turn2A.isStreaming = false;
		const gt2: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "gap-cmd-2" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		gapChat.addChild(gt2);
		gt2.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });

		const gapFrame2 = visible(gapChat.render(80));
		check(
			"inline live drawer remains open after tool 2 completes",
			gapFrame2.some((l) => l.includes("✓ gap-cmd-1")) && gapFrame2.some((l) => l.includes("✓ gap-cmd-2")),
			gapFrame2.join(" | "),
		);

		// Turn 3 trailing assistant streams thinking only -> stays open; then streams prose text -> collapses immediately!
		const trailA = fakeAssistant(gapChat, [], {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "thinking", thinking: "synthesizing final answer" }],
		});
		trailA.isStreaming = true;
		const gapFrameThinking = visible(gapChat.render(80));
		check(
			"inline live drawer stays open while trailing assistant only streams thinking",
			gapFrameThinking.some((l) => l.includes("◆ synthesizing final answer")),
			gapFrameThinking.join(" | "),
		);

		trailA.lastMessage.content.push({ type: "text", text: "Here is the final answer." });
		for (const handler of eventHandlers.message_update ?? []) handler({}, gapCtx);
		const gapFrameProse = visible(gapChat.render(80));
		check(
			"inline live drawer collapses immediately when trailing assistant starts prose output (even while streaming)",
			gapFrameProse.some((l) => l.startsWith("+ 2 commands, 3 thoughts")) &&
				!gapFrameProse.some((l) => l.includes("gap-cmd-1")) &&
				!gapFrameProse.some((l) => l.includes("synthesizing final answer")),
			gapFrameProse.join(" | "),
		);

		// Abort / no-prose agent_end immediately collapses active group
		const abortChat = new Container();
		liveUi.children = [abortChat];
		const ab1: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "abort-1" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		const ab2: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "abort-2" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		abortChat.addChild(ab1);
		abortChat.addChild(ab2);
		ab1.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		ab2.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		const beforeAgentEnd = visible(abortChat.render(80));
		check(
			"active run without prose stays open before agent_end",
			beforeAgentEnd.some((l) => l.includes("✓ abort-1")) && beforeAgentEnd.some((l) => l.includes("✓ abort-2")),
			beforeAgentEnd.join(" | "),
		);
		idleFlag = true;
		for (const handler of eventHandlers.agent_end ?? []) handler({}, gapCtx);
		const afterAgentEnd = visible(abortChat.render(80));
		check(
			"agent_end immediately collapses active group with no trailing prose",
			afterAgentEnd.length === 1 && afterAgentEnd[0]!.startsWith("+ 2 commands"),
			afterAgentEnd.join(" | "),
		);
	}

	// 7. Image rendering safety: no Kitty/iTerm2 escape sequences in inline live drawer or collapsed detail,
	//    and Kitty spacer lines preserved when expanded in fullscreen detail panel
	{
		for (const handler of eventHandlers.session_start ?? []) handler({}, panelCtx);
		const imgChat = new Container();
		if (fakeUi.children[0] !== imgChat) fakeUi.children = [imgChat];
		const imgRead: any = new ToolExecutionComponent("read", `call-${++seq}`, { path: "/tmp/shot.png" }, { outputPad: 1 }, rendererFor("read"), fakeUi, "/tmp");
		const imgNext: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "after-img" }, { outputPad: 1 }, rendererFor("bash"), fakeUi, "/tmp");
		imgChat.addChild(imgRead);
		imgChat.addChild(imgNext);
		imgRead.updateResult({
			content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
			isError: false,
		});
		imgNext.updateResult({ content: [{ type: "text", text: "running" }], isError: false }, true);

		// Simulate a Kitty Image component + spacer attached to ToolExecutionComponent
		const kittySeq = "\x1b_Ga=T,f=100,q=2,C=1,c=40,r=5,i=77;AAAA\x1b\\";
		const fakeImgSpacer = { render: () => [""] };
		const fakeImgComp = { render: () => [kittySeq, "", "", "", ""] };
		imgRead.imageSpacers = [fakeImgSpacer];
		imgRead.imageComponents = [fakeImgComp];
		imgRead.children.push(fakeImgSpacer, fakeImgComp);

		const rawInlineImg = imgChat.render(80);
		check(
			"inline live drawer omits image escape sequences and renders clean read image row + running tool",
			!rawInlineImg.some((l) => l.includes("\x1b_G") || l.includes("\x1b]1337;File=")) &&
				visible(rawInlineImg).some((l) => l.includes("read ./shot.png") && l.includes("image")) &&
				visible(rawInlineImg).some((l) => l.includes("after-img")),
			visible(rawInlineImg).join(" | "),
		);

		const imgRun = runAround(imgChat.children, 0);
		const collapsedDetail = buildGroupDetailDocument(imgRun, imgChat.children, panelTheme, 80, {
			expandedTools: new Set(),
			collapsedThoughts: new Set(),
			expandedSkills: new Set(),
		});
		check(
			"fullscreen detail collapsed tool omits image escape sequences",
			!collapsedDetail.lines.some((l) => l.includes("\x1b_G") || l.includes("\x1b]1337;File=")),
		);

		const expandedDetail = buildGroupDetailDocument(imgRun, imgChat.children, panelTheme, 80, {
			expandedTools: new Set([imgRead]),
			collapsedThoughts: new Set(),
			expandedSkills: new Set(),
		});
		const kittyRow = expandedDetail.lines.findIndex((l) => l === kittySeq);
		check(
			"fullscreen detail expanded tool includes Kitty image and preserves all r-1 trailing spacer lines",
			kittyRow >= 0 &&
				expandedDetail.lines[kittyRow + 1] === "" &&
				expandedDetail.lines[kittyRow + 2] === "" &&
				expandedDetail.lines[kittyRow + 3] === "" &&
				expandedDetail.lines[kittyRow + 4] === "",
			`kittyRow=${kittyRow}, slice=${JSON.stringify(expandedDetail.lines.slice(Math.max(0, kittyRow), kittyRow + 6))}`,
		);

		// GroupPanelComponent passes image lines through without truncateToWidth/padding/scrollbar
		imgRead.setExpanded(true);
		const imgPanel = openPanel();
		imgPanel.component.handleInput("e");
		const panelRawLines = imgPanel.component.render(80);
		check(
			"GroupPanelComponent.render passes Kitty image line through untouched",
			panelRawLines.some((l: string) => l === kittySeq),
		);
		imgPanel.component.handleInput("\x1b");
		await settle();

		// 7b. Single isolated (ungrouped) tool suppresses images while collapsed,
		//     renders them when expanded (click or setExpanded), and hides them again on collapse.
		const loneImgChat = new Container();
		fakeUi.children = [loneImgChat];
		const loneImg: any = new ToolExecutionComponent("read", `call-${++seq}`, { path: "/tmp/lone.png" }, { outputPad: 1 }, rendererFor("read"), fakeUi, "/tmp");
		loneImgChat.addChild(loneImg);
		let loneImgRenders = 0;
		const fakeLoneSpacer = { render: () => [""] };
		const fakeLoneImg = {
			render: () => {
				loneImgRenders++;
				return [kittySeq, "", "", "", ""];
			},
		};
		const origLoneUpdateDisplay = loneImg.updateDisplay.bind(loneImg);
		loneImg.updateDisplay = () => {
			origLoneUpdateDisplay();
			if (loneImg.result && loneImg.showImages) {
				loneImg.imageSpacers = [fakeLoneSpacer];
				loneImg.imageComponents = [fakeLoneImg];
				loneImg.children.push(fakeLoneSpacer, fakeLoneImg);
			}
		};
		loneImg.updateResult({
			content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
			isError: false,
		});

		const rawLoneCollapsed = loneImgChat.render(80);
		check(
			"lone collapsed tool omits image escape sequences and keeps clean single row",
			!rawLoneCollapsed.some((l) => l.includes("\x1b_G") || l.includes("\x1b]1337;File=")) &&
				loneImgRenders === 0 &&
				visible(rawLoneCollapsed).some((l) => l.includes("read ./lone.png") && l.includes("image")) &&
				loneImg.imageComponents.length === 1,
			visible(rawLoneCollapsed).join(" | "),
		);

		loneImg.handleMouse({
			type: "click",
			button: "left",
			x: 2,
			y: 1,
			screenX: 2,
			screenY: 1,
			width: 80,
			height: 2,
			shift: false,
			alt: false,
			ctrl: false,
		});
		const rawLoneExpanded = loneImgChat.render(80);
		const loneKittyRow = rawLoneExpanded.findIndex((l) => l === kittySeq);
		check(
			"lone expanded tool after click renders Kitty image and preserves r-1 spacer lines",
			loneImg.expanded === true &&
				loneImgRenders === 1 &&
				loneKittyRow >= 0 &&
				rawLoneExpanded[loneKittyRow + 1] === "" &&
				rawLoneExpanded[loneKittyRow + 2] === "" &&
				rawLoneExpanded[loneKittyRow + 3] === "" &&
				rawLoneExpanded[loneKittyRow + 4] === "",
			`expanded=${loneImg.expanded}, renders=${loneImgRenders}, kittyRow=${loneKittyRow}`,
		);

		loneImg.setExpanded(false);
		const rawLoneReCollapsed = loneImgChat.render(80);
		check(
			"lone re-collapsed tool omits image escape sequences again",
			!rawLoneReCollapsed.some((l) => l.includes("\x1b_G") || l.includes("\x1b]1337;File=")) &&
				loneImgRenders === 1,
		);

		// 7c. argsPending === true flush defense in renderToolWithoutImages (lone + grouped live drawer)
		loneImg.updateArgs({ path: "/tmp/lone-updated.png" });
		const rawLoneArgsPending = loneImgChat.render(80);
		check(
			"lone collapsed tool flushes argsPending before hiding images",
			loneImg.argsPending === false &&
				!rawLoneArgsPending.some((l) => l.includes("\x1b_G") || l.includes("\x1b]1337;File=")) &&
				loneImgRenders === 1 &&
				visible(rawLoneArgsPending).some((l) => l.includes("read ./lone-updated.png")) &&
				loneImg.imageComponents.length === 1,
			visible(rawLoneArgsPending).join(" | "),
		);

		fakeUi.children = [imgChat];
		let groupedImgRenders = 0;
		const trackedGroupedImgComp = {
			render: () => {
				groupedImgRenders++;
				return [kittySeq, "", "", "", ""];
			},
		};
		const origGroupedUpdateDisplay = imgRead.updateDisplay.bind(imgRead);
		imgRead.updateDisplay = () => {
			origGroupedUpdateDisplay();
			if (imgRead.result && imgRead.showImages) {
				imgRead.imageSpacers = [fakeImgSpacer];
				imgRead.imageComponents = [trackedGroupedImgComp];
				imgRead.children.push(fakeImgSpacer, trackedGroupedImgComp);
			}
		};
		imgRead.updateArgs({ path: "/tmp/shot-updated.png" });
		const rawGroupedArgsPending = imgChat.render(80);
		check(
			"grouped live drawer flushes argsPending before hiding images",
			imgRead.argsPending === false &&
				!rawGroupedArgsPending.some((l) => l.includes("\x1b_G") || l.includes("\x1b]1337;File=")) &&
				groupedImgRenders === 0 &&
				visible(rawGroupedArgsPending).some((l) => l.includes("read ./shot-updated.png")),
			visible(rawGroupedArgsPending).join(" | "),
		);

		// Clean up running tool timer
		imgNext.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
		imgChat.render(80);
	}

	// 8. Live drawer thinking height expansion (maxLines - 1 with 1 prior tool) and bottom-up displacement
	{
		let idleFlag = false;
		const thinkCtx: any = {
			hasUI: true,
			isIdle: () => idleFlag,
			ui: liveCtx.ui,
		};
		for (const handler of eventHandlers.session_start ?? []) handler({}, thinkCtx);
		for (const handler of eventHandlers.agent_start ?? []) handler({}, thinkCtx);
		setToolLiveConfig({ liveMode: "inline", liveMaxLines: 6 }, false);

		const tChat = new Container();
		liveUi.children = [tChat];

		// Three completed prior tools
		const pt1: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "prior-1" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		const pt2: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "prior-2" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		const pt3: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "prior-3" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		for (const t of [pt1, pt2, pt3]) {
			tChat.addChild(t);
			t.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		}

		// 8a. Short streaming thinking keeps preceding tools while filling below them
		const streamA = fakeAssistant(tChat, [], {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "thinking", thinking: "thought-1\nthought-2" }],
		});
		streamA.isStreaming = true;
		const shortLines = visible(tChat.render(80));
		check(
			"short streaming thinking shows prior tools + thinking lines without collapsing",
			shortLines.length === 6 && // 1 summary + 3 prior + 2 thinking
				shortLines[1]!.includes("prior-1") &&
				shortLines[3]!.includes("prior-3") &&
				shortLines[4]!.includes("◆ thought-1") &&
				shortLines[5]!.includes("thought-2"),
			shortLines.join(" | "),
		);

		// 8b. Long streaming thinking expands to maxLines - 1 (5 lines) with 1 prior tool row pinned at top
		streamA.lastMessage.content[0].thinking = Array.from({ length: 10 }, (_, i) => `thought-${i + 1}`).join("\n");
		const longLines = visible(tChat.render(80));
		check(
			"long streaming thinking occupies maxLines - 1 rows with 1 prior tool row above",
			longLines.length === 7 && // 1 summary + 6 drawer lines
				longLines[1]!.includes("prior-3") &&
				!longLines.some((l) => l.includes("prior-2")) &&
				longLines[2]!.includes("◆ thought-6") &&
				longLines[6]!.includes("thought-10"),
			longLines.join(" | "),
		);

		// 8c. After thinking finishes, subsequent tool calls displace thinking lines one by one from the bottom up
		streamA.isStreaming = false;
		streamA.lastMessage.content.push({ type: "toolCall", name: "bash" });
		const nt1: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "next-1" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		tChat.addChild(nt1);
		nt1.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		const after1 = visible(tChat.render(80));
		check(
			"first tool after finished thinking shifts prior tool off and occupies bottom row",
			after1.length === 7 &&
				!after1.some((l) => l.includes("prior-3")) &&
				after1[1]!.includes("◆ thought-6") &&
				after1[5]!.includes("thought-10") &&
				after1[6]!.includes("next-1"),
			after1.join(" | "),
		);

		const nt2: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "next-2" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		tChat.addChild(nt2);
		nt2.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		const after2 = visible(tChat.render(80));
		check(
			"second tool displaces top thinking line and moves ◆ marker onto the new topmost visible thinking line",
			after2.length === 7 &&
				!after2.some((l) => l.includes("thought-6")) &&
				after2[1]!.includes("◆ thought-7") &&
				after2[4]!.includes("thought-10") &&
				after2[5]!.includes("next-1") &&
				after2[6]!.includes("next-2"),
			after2.join(" | "),
		);

		// Add tools 3, 4, 5 -> only 1 line remains for thinking, so it folds into 1-line `▸ thinking:` form
		for (const n of [3, 4, 5]) {
			const nt: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: `next-${n}` }, {}, liveRendererFor("bash"), liveUi, "/tmp");
			tChat.addChild(nt);
			nt.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		}
		const after5 = visible(tChat.render(80));
		check(
			"when displaced down to 1 remaining row, finished thinking folds to collapsed ▸ thinking: line",
			after5.length === 7 &&
				after5[1]!.includes("▸ thinking: thought-1") &&
				after5[2]!.includes("next-1") &&
				after5[6]!.includes("next-5"),
			after5.join(" | "),
		);

		// Add tool 6 -> thinking completely displaced out of the 6-line drawer
		const nt6: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "next-6" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		tChat.addChild(nt6);
		nt6.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		const after6 = visible(tChat.render(80));
		check(
			"sixth tool fully displaces the thinking block out of the 6-line drawer",
			after6.length === 7 &&
				!after6.some((l) => l.includes("thinking")) &&
				after6[1]!.includes("next-1") &&
				after6[6]!.includes("next-6"),
			after6.join(" | "),
		);

		// 8d. A new thinking block later in the run takes maxLines - 1 below next-6 (1 prior tool)
		const streamB = fakeAssistant(tChat, [], {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "thinking", thinking: Array.from({ length: 8 }, (_, i) => `second-${i + 1}`).join("\n") }],
		});
		streamB.isStreaming = true;
		const secondThinkLines = visible(tChat.render(80));
		check(
			"new streaming thinking block pins latest tool (next-6) on top and fills remaining maxLines - 1 rows",
			secondThinkLines.length === 7 &&
				secondThinkLines[1]!.includes("next-6") &&
				secondThinkLines[2]!.includes("◆ second-4") &&
				secondThinkLines[6]!.includes("second-8"),
			secondThinkLines.join(" | "),
		);

		// 8e. Settling collapses the whole group back to 1 summary line
		idleFlag = true;
		streamB.isStreaming = false;
		for (const handler of eventHandlers.agent_end ?? []) handler({}, thinkCtx);
		const settledThinkLines = visible(tChat.render(80));
		check(
			"settling collapses the whole group back to 1 summary line",
			settledThinkLines.length === 1 && settledThinkLines[0]!.startsWith("+ 9 commands, 2 thoughts"),
			settledThinkLines.join(" | "),
		);

		// 8f. Single-paragraph long thinking wraps cleanly across full budget (not stuck at 2 lines)
		const wrapChat = new Container();
		const paraA = fakeAssistant(wrapChat, [], {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{
					type: "thinking",
					thinking: Array.from({ length: 40 }, (_, i) => `segment${String(i + 1).padStart(2, "0")}`).join(" "),
				},
			],
		});
		paraA.isStreaming = true;
		const paraT: any = new ToolExecutionComponent("bash", `call-${++seq}`, { command: "wrap-cmd" }, {}, liveRendererFor("bash"), liveUi, "/tmp");
		wrapChat.addChild(paraT);
		paraT.updateResult({ content: [{ type: "text", text: "running" }], isError: false }, true);
		const paraRun = runAround(wrapChat.children, 1);
		const paraDrawer = visible(buildLiveDrawerLines(paraRun, wrapChat.children, panelTheme, 40, 6));
		check(
			"long single-paragraph thinking wraps to fill maxLines - 1 above trailing tool instead of capping at 2 lines",
			paraDrawer.length === 6 &&
				paraDrawer[0]!.includes("◆ ") &&
				paraDrawer[4]!.includes("segment40") &&
				paraDrawer[5]!.includes("wrap-cmd"),
			paraDrawer.join(" | "),
		);

		paraT.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
		setToolLiveConfig({ liveMode: "inline", liveMaxLines: undefined }, false);
	}

	// 9. Fullscreen TuiAltScreen + createChatViewport: unscrolled live drawer grows past remaining blank space up to 50 lines
	{
		const mockTerm: any = {
			columns: 100,
			rows: 30,
			start() {},
			stop() {},
			write() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			moveBy() {},
			setTitle() {},
		};
		const altTui = new TuiAltScreen(mockTerm, false);
		const docContainer = new Container();
		const fsChat = new Container();
		docContainer.addChild(fsChat);

		const pendingMessages = new Container();
		const status = new Container();
		status.addChild(new Text("", 0, 0));
		status.addChild(new Text(" Working for 10s", 0, 0));
		const widgetsAbove = new Container();
		widgetsAbove.addChild(new Spacer(1));
		widgetsAbove.addChild(new Text(" status-header", 0, 0));
		const editor = new Container();
		editor.addChild(new Text("", 0, 0));
		editor.addChild(new Text("> ", 0, 0));
		const footer = new Container();

		const vp = createChatViewport({
			document: docContainer,
			pendingMessages,
			status,
			widgetsAbove,
			editor,
			footer,
		});
		altTui.addChild(docContainer);
		altTui.setLayoutRoot(vp.root);
		altTui.start();

		const fsTools: any[] = [];
		let fsIdle = false;
		const fsCtx: any = {
			hasUI: true,
			isIdle: () => fsIdle,
			ui: liveCtx.ui,
		};
		try {
			for (const handler of eventHandlers.session_start ?? []) handler({}, fsCtx);
			for (const handler of eventHandlers.agent_start ?? []) handler({}, fsCtx);
			setToolLiveConfig({ liveMode: "inline", liveMaxLines: 50 }, false);

			for (let i = 1; i <= 10; i++) {
				fsChat.addChild(new Text(`prior msg ${i}`, 0, 0));
			}
			altTui.renderNow();

			check(
				"fullscreen viewport starts unscrolled with 14 blank rows below prior messages",
				vp.transcript.viewportHeight === 24 &&
					vp.transcript.scrollTop === 0 &&
					vp.transcript.isFollowingEnd === true,
				`vh=${vp.transcript.viewportHeight}, scrollTop=${vp.transcript.scrollTop}, following=${vp.transcript.isFollowingEnd}`,
			);

			const fsAssistant = fakeAssistant(fsChat, [], {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{
						type: "thinking",
						thinking: Array.from({ length: 8 }, (_, i) => `fs-thought-${i + 1}`).join("\n"),
					},
				],
			});
			fsAssistant.isStreaming = false;

			// 10 prior + 1 blank + 1 summary + (8 thinking + 1 tool) = 21 rows <= 24 viewportHeight
			const tFirst: any = new ToolExecutionComponent(
				"bash",
				`call-${++seq}`,
				{ command: "fs-cmd-1" },
				{},
				liveRendererFor("bash"),
				altTui,
				"/tmp",
			);
			fsChat.addChild(tFirst);
			fsTools.push(tFirst);
			altTui.renderNow();
			check(
				"while drawer fits within remaining blank rows, scrollTop stays 0",
				vp.transcript.scrollTop === 0 && vp.transcript.isFollowingEnd === true,
				`scrollTop=${vp.transcript.scrollTop}, contentH=${docContainer.render(100).length}`,
			);

			// Grow drawer to 20 lines (8 thinking + 12 tools), exceeding the 14 remaining blank rows
			for (let i = 2; i <= 12; i++) {
				fsTools[fsTools.length - 1]!.updateResult({ content: [{ type: "text", text: "ok" }], isError: false }, false);
				const nextT: any = new ToolExecutionComponent(
					"bash",
					`call-${++seq}`,
					{ command: `fs-cmd-${i}` },
					{},
					liveRendererFor("bash"),
					altTui,
					"/tmp",
				);
				fsChat.addChild(nextT);
				fsTools.push(nextT);
			}
			altTui.renderNow();
			const contentH20 = docContainer.render(100).length;
			const screen20 = visible(altTui.getScreenLines());
			check(
				"drawer at 20 lines pushes prior messages upward instead of clipping in remaining blank space",
				vp.transcript.isFollowingEnd === true &&
					contentH20 === 10 + 2 + 20 &&
					vp.transcript.scrollTop === contentH20 - vp.transcript.viewportHeight &&
					!screen20.some((l) => l.trim() === "prior msg 1") &&
					screen20.some((l) => l.includes("fs-cmd-12")),
				`contentH=${contentH20}, scrollTop=${vp.transcript.scrollTop}, vh=${vp.transcript.viewportHeight}`,
			);

			// Grow drawer up to full 50 lines (not capped at 30)
			for (let i = 13; i <= 55; i++) {
				fsTools[fsTools.length - 1]!.updateResult({ content: [{ type: "text", text: "ok" }], isError: false }, false);
				const nextT: any = new ToolExecutionComponent(
					"bash",
					`call-${++seq}`,
					{ command: `fs-cmd-${i}` },
					{},
					liveRendererFor("bash"),
					altTui,
					"/tmp",
				);
				fsChat.addChild(nextT);
				fsTools.push(nextT);
			}
			altTui.renderNow();
			const contentH50 = docContainer.render(100).length;
			const screen50 = visible(altTui.getScreenLines());
			check(
				"unscrolled fullscreen drawer reaches full 50-line cap and scrolls transcript cleanly",
				vp.transcript.isFollowingEnd === true &&
					contentH50 === 10 + 2 + 50 &&
					vp.transcript.scrollTop === contentH50 - vp.transcript.viewportHeight &&
					screen50.some((l) => l.includes("fs-cmd-55")) &&
					!screen50.some((l) => l.includes("prior msg")),
				`contentH=${contentH50}, scrollTop=${vp.transcript.scrollTop}, vh=${vp.transcript.viewportHeight}`,
			);
		} finally {
			fsIdle = true;
			for (const t of fsTools) {
				t.updateResult({ content: [{ type: "text", text: "done" }], isError: false }, false);
			}
			for (const handler of eventHandlers.agent_end ?? []) handler({}, fsCtx);
			altTui.renderNow();
			altTui.stop();
			setToolLiveConfig({ liveMode: "inline", liveMaxLines: undefined }, false);
		}
	}

	for (const handler of eventHandlers.session_shutdown ?? []) handler({}, liveCtx);
	// Restore panelCtx
	for (const handler of eventHandlers.session_start ?? []) handler({}, panelCtx);
}

try {
	const { unlinkSync } = await import("node:fs");
	unlinkSync(`/tmp/tool-tui-test-config-${process.pid}.json`);
} catch {
	/* ignore */
}

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILURE(S)`);
process.exit(failed === 0 ? 0 : 1);
