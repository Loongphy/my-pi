/**
 * tool-tui - compact tool rendering inspired by Devin CLI / ZCode.
 *
 * Supported tools: read, write, edit, bash (and powershell).
 * Consecutive tool rows between assistant messages collapse into a single
 * summary line (`⠸ 2 commands, 1 thought, 3 reads` — the spinner frame is the
 * executing prefix; `-` when expanded). Clicking the summary (or Ctrl+O)
 * expands the whole group back to pi's normal per-tool output, in
 * chronological order. A lone tool without thinking keeps its one-line row.
 * Thinking runs of
 * grouped assistant messages are folded into the summary line and their
 * in-place rows suppressed (the hidden thinking label is emptied at
 * registration — see HIDE_THINKING_IN_GROUP); visible thinking
 * (hideThinkingBlock=false) is still shown in place. Skill invocations
 * between group members are counted once per unique skill.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
	SkillInvocationMessageComponent,
	ToolExecutionComponent,
	type ExtensionAPI,
	type Theme,
	type ToolRenderers,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	Container,
	isKeyRelease,
	isViewportTUI,
	matchesKey,
	ScrollView,
	truncateToWidth,
	visibleWidth,
	VStack,
	wrapTextWithAnsi,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	type ViewportTUI,
} from "@earendil-works/pi-tui";

const TOOL_TUI_MARKER = "__toolTui";

function markToolTui<T extends ToolRenderers>(renderers: T): T {
	(renderers as any)[TOOL_TUI_MARKER] = true;
	return renderers;
}

function findParent(root: any, target: any): any {
	const children = root?.children;
	if (!Array.isArray(children)) return undefined;
	if (children.includes(target)) return root;
	for (const child of children) {
		const parent = findParent(child, target);
		if (parent) return parent;
	}
	return undefined;
}

/** Chat containers seen so far (newest first); tool rows are appended to one of these. */
const knownParents: any[] = [];

function rememberParent(component: any, parent: any, index: number): any {
	component.__toolTuiParent = parent;
	component.__toolTuiParentIndex = index;
	const at = knownParents.indexOf(parent);
	if (at > 0) knownParents.splice(at, 1);
	if (at !== 0) knownParents.unshift(parent);
	if (knownParents.length > 4) knownParents.length = 4;
	return parent;
}

function parentOf(component: any): any {
	const cached = component.__toolTuiParent;
	if (cached && Array.isArray(cached.children)) {
		// O(1) validation via the cached index; the scan below only runs after
		// siblings were inserted/removed (which shifts indices). A stale index
		// after appends is the common case, so fall through to the tail check
		// before paying for a full indexOf over a long transcript.
		if (cached.children[component.__toolTuiParentIndex] === component) return cached;
		if (cached.children[cached.children.length - 1] === component) {
			return rememberParent(component, cached, cached.children.length - 1);
		}
		const at = cached.children.indexOf(component);
		if (at >= 0) return rememberParent(component, cached, at);
	}
	for (const parent of knownParents) {
		const children = parent.children;
		if (!Array.isArray(children)) continue;
		// Resume/streaming appends rows at the end, so check the tail first.
		if (children[children.length - 1] === component) {
			return rememberParent(component, parent, children.length - 1);
		}
		const at = children.indexOf(component);
		if (at >= 0) return rememberParent(component, parent, at);
	}
	const parent = findParent(component.ui, component);
	if (parent) return rememberParent(component, parent, parent.children.indexOf(component));
	return parent;
}

function isToolTuiRow(component: any): boolean {
	return !!component?.toolDefinition?.[TOOL_TUI_MARKER];
}

/**
 * Suppress the in-place "Thinking..." rows of grouped assistant messages
 * (their runs are counted into the group summary instead). Only honoured
 * when pi's hidden-thinking label is empty: with a non-empty label, pi
 * renders one row per hidden run and those rows stay as separators.
 */
export const HIDE_THINKING_IN_GROUP = true;

// ═══════════════════════════════════════════════════════════════
// Detail panel + raw mode
// ═══════════════════════════════════════════════════════════════

/** Latest interactive context (from lifecycle events); opens the detail page. */
let capturedCtx: ExtensionContext | undefined;
let capturedPi: ExtensionAPI | undefined;
let agentRunning = false;
const activeLiveHeads = new Set<any>();
let groupPanelOpen = false;
let activeGroupPanelRestore: (() => void) | undefined;
let activeGroupPanelClose: (() => void) | undefined;
let unsubscribeCtrlO: (() => void) | undefined;
let subscribedCtrlOCtx: ExtensionContext | undefined;

export type ToolLiveMode = "inline" | "widget" | "off";
export interface ToolLiveConfig {
	liveMode: ToolLiveMode;
	liveMaxLines: number;
}

const DEFAULT_LIVE_MODE: ToolLiveMode = "inline";
const DEFAULT_INLINE_MAX_LINES = 12;
const DEFAULT_WIDGET_MAX_LINES = 6;
const MIN_LIVE_MAX_LINES = 2;
const MAX_LIVE_MAX_LINES = 100;
const LIVE_WIDGET_KEY = "tool-tui-live";
let toolTuiConfigPath = process.env.PI_TOOL_TUI_CONFIG_PATH || join(homedir(), ".pi", "agent", "tool-tui-config.json");

export function setToolLiveConfigPathForTest(path: string | undefined): void {
	toolTuiConfigPath = path || join(homedir(), ".pi", "agent", "tool-tui-config.json");
}

let liveConfigLoaded = false;
let liveConfigMode: ToolLiveMode = DEFAULT_LIVE_MODE;
let liveMaxLinesOverride: number | undefined;
let liveConfigVersion = 0;
let liveWidgetMounted = false;
let liveWidgetCtx: ExtensionContext | undefined;

function defaultLiveMaxLinesFor(mode: ToolLiveMode): number {
	return mode === "widget" ? DEFAULT_WIDGET_MAX_LINES : DEFAULT_INLINE_MAX_LINES;
}

function clampLiveMaxLines(value: unknown, mode: ToolLiveMode = liveConfigMode): number {
	const num = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(num)) return defaultLiveMaxLinesFor(mode);
	return Math.max(MIN_LIVE_MAX_LINES, Math.min(MAX_LIVE_MAX_LINES, Math.round(num)));
}

function normalizeLiveMode(value: unknown): ToolLiveMode | undefined {
	return value === "inline" || value === "widget" || value === "off" ? value : undefined;
}

function loadToolLiveConfig(): ToolLiveConfig {
	if (!liveConfigLoaded) {
		liveConfigLoaded = true;
		let liveMode: ToolLiveMode = DEFAULT_LIVE_MODE;
		let maxOverride: number | undefined;
		try {
			if (existsSync(toolTuiConfigPath)) {
				const raw = JSON.parse(readFileSync(toolTuiConfigPath, "utf8"));
				const fileMode = normalizeLiveMode(raw?.liveMode);
				if (fileMode) liveMode = fileMode;
				if (raw?.liveMaxLines !== undefined && raw?.liveMaxLines !== null) {
					maxOverride = clampLiveMaxLines(raw.liveMaxLines, liveMode);
				}
			}
		} catch {
			/* fall back to defaults */
		}
		const envMode = normalizeLiveMode(process.env.PI_TOOL_TUI_LIVE_MODE?.trim().toLowerCase());
		if (envMode) liveMode = envMode;
		if (process.env.PI_TOOL_TUI_LIVE_MAX_LINES !== undefined) {
			const envLines = process.env.PI_TOOL_TUI_LIVE_MAX_LINES.trim().toLowerCase();
			if (envLines === "auto" || envLines === "default" || envLines === "") {
				maxOverride = undefined;
			} else {
				maxOverride = clampLiveMaxLines(envLines, liveMode);
			}
		}
		liveConfigMode = liveMode;
		liveMaxLinesOverride = maxOverride;
	}
	return {
		liveMode: liveConfigMode,
		liveMaxLines: liveMaxLinesOverride ?? defaultLiveMaxLinesFor(liveConfigMode),
	};
}

function saveToolLiveConfig(liveMode: ToolLiveMode, maxOverride: number | undefined): void {
	try {
		mkdirSync(dirname(toolTuiConfigPath), { recursive: true });
		const payload = maxOverride !== undefined ? { liveMode, liveMaxLines: maxOverride } : { liveMode };
		writeFileSync(toolTuiConfigPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
	} catch {
		/* ignore write errors */
	}
}

export function getToolLiveConfig(): ToolLiveConfig {
	return { ...loadToolLiveConfig() };
}

export function setToolLiveConfig(patch: Partial<ToolLiveConfig>, persist = false): ToolLiveConfig {
	const current = loadToolLiveConfig();
	const nextMode = patch.liveMode ? normalizeLiveMode(patch.liveMode) ?? current.liveMode : current.liveMode;
	let nextOverride = liveMaxLinesOverride;
	if ("liveMaxLines" in patch) {
		nextOverride = patch.liveMaxLines === undefined ? undefined : clampLiveMaxLines(patch.liveMaxLines, nextMode);
	}
	liveConfigLoaded = true;
	liveConfigMode = nextMode;
	liveMaxLinesOverride = nextOverride;
	liveConfigVersion++;
	(groupRenderCache as any).clear?.();
	if (persist) saveToolLiveConfig(nextMode, nextOverride);
	syncLiveWidget();
	for (const parent of knownParents) {
		const children = parent?.children;
		if (Array.isArray(children)) {
			for (const c of children) {
				if (isToolTuiRow(c)) {
					try {
						c.invalidate?.();
					} catch {
						/* ignore */
					}
				}
			}
		}
	}
	try {
		knownParents[0]?.ui?.requestRender?.();
	} catch {
		/* ignore */
	}
	return {
		liveMode: nextMode,
		liveMaxLines: nextOverride ?? defaultLiveMaxLinesFor(nextMode),
	};
}

export type ToolLiveCommandAction =
	| { kind: "select" }
	| { kind: "status" }
	| { kind: "set"; patch: Partial<ToolLiveConfig> }
	| { kind: "invalid" };

function isAutoLinesToken(token: string): boolean {
	const lower = token.toLowerCase();
	return lower === "auto" || lower === "default";
}

export function parseToolLiveCommandArgs(rawArgs: string | undefined): ToolLiveCommandAction {
	const trimmed = (rawArgs ?? "").trim();
	if (!trimmed) return { kind: "select" };
	const parts = trimmed.split(/\s+/);
	const first = parts[0]!.toLowerCase();
	if (first === "status") return { kind: "status" };
	const mode = normalizeLiveMode(first);
	if (mode) {
		if (parts.length === 1) return { kind: "set", patch: { liveMode: mode } };
		if (parts.length === 2) {
			if (isAutoLinesToken(parts[1]!)) return { kind: "set", patch: { liveMode: mode, liveMaxLines: undefined } };
			if (/^\d+$/.test(parts[1]!)) {
				return { kind: "set", patch: { liveMode: mode, liveMaxLines: clampLiveMaxLines(parts[1], mode) } };
			}
		}
		if (parts.length === 3 && parts[1]!.toLowerCase() === "lines") {
			if (isAutoLinesToken(parts[2]!)) return { kind: "set", patch: { liveMode: mode, liveMaxLines: undefined } };
			if (/^\d+$/.test(parts[2]!)) {
				return { kind: "set", patch: { liveMode: mode, liveMaxLines: clampLiveMaxLines(parts[2], mode) } };
			}
		}
		return { kind: "invalid" };
	}
	if (first === "lines" && parts.length === 2) {
		if (isAutoLinesToken(parts[1]!)) return { kind: "set", patch: { liveMaxLines: undefined } };
		if (/^\d+$/.test(parts[1]!)) {
			return { kind: "set", patch: { liveMaxLines: clampLiveMaxLines(parts[1]) } };
		}
	}
	if (/^\d+$/.test(first) && parts.length === 1) {
		return { kind: "set", patch: { liveMaxLines: clampLiveMaxLines(first) } };
	}
	if (isAutoLinesToken(first) && parts.length === 1) {
		return { kind: "set", patch: { liveMaxLines: undefined } };
	}
	return { kind: "invalid" };
}

/** Whether pi's global Ctrl+O tool expansion is on (raw native transcript). */
function toolsExpandedGlobally(): boolean {
	try {
		return capturedCtx?.ui?.getToolsExpanded?.() === true;
	} catch {
		return false;
	}
}

function themeFg(theme: Theme | undefined, color: string, text: string): string {
	const fn = (theme as any)?.fg;
	return typeof fn === "function" ? fn.call(theme, color, text) : text;
}

function themeBg(theme: Theme | undefined, color: string, text: string): string {
	const fn = (theme as any)?.bg;
	return typeof fn === "function" ? fn.call(theme, color, text) : `\x1b[7m${text}\x1b[27m`;
}

function themeBold(theme: Theme | undefined, text: string): string {
	const fn = (theme as any)?.bold;
	return typeof fn === "function" ? fn.call(theme, text) : text;
}

function themeItalic(theme: Theme | undefined, text: string): string {
	const fn = (theme as any)?.italic;
	return typeof fn === "function" ? fn.call(theme, text) : text;
}

export interface GroupDetailRange {
	entryIndex: number;
	start: number;
	end: number;
	toggleEnd: number;
	kind: "tool" | "skill" | "thought";
	key: any;
}

export interface GroupDetailState {
	expandedTools: ReadonlySet<any>;
	collapsedThoughts: ReadonlySet<string>;
	expandedSkills: ReadonlySet<any>;
}

export type EntryRenderCache = Map<any, { sig: string; lines: string[] }>;

export interface GroupDetailDocument {
	lines: string[];
	sectionOffsets: number[];
	ranges: GroupDetailRange[];
	itemCount: number;
	toolKeys: any[];
	thoughtKeys: string[];
}

function stripAnsiForLabel(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]133;[^\x07]*\x07/g, "");
}

const assistantIds = new WeakMap<object, number>();
let nextAssistantId = 1;

function assistantIdOf(assistant: any): number {
	if (!assistant || typeof assistant !== "object") return 0;
	let id = assistantIds.get(assistant);
	if (id === undefined) {
		id = nextAssistantId++;
		assistantIds.set(assistant, id);
	}
	return id;
}

function isAgentActive(): boolean {
	if (!agentRunning) return false;
	if (typeof capturedCtx?.isIdle === "function") {
		try {
			if (capturedCtx.isIdle()) {
				agentRunning = false;
				return false;
			}
		} catch {
			/* ignore */
		}
	}
	return true;
}

function hasVisibleAssistantText(component: any): boolean {
	const content = component?.lastMessage?.content;
	if (!Array.isArray(content)) return false;
	for (const block of content) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
			return true;
		}
	}
	return false;
}

function isRunAtTail(run: RunInfo, siblings: readonly any[]): boolean {
	if (siblings.length === 0) return false;
	const last = siblings[siblings.length - 1];
	return run.members[run.members.length - 1] === last || run.assistants.includes(last);
}

function hasPartialMember(run: RunInfo): boolean {
	return run.members.some((m: any) => m?.isPartial === true || (m?.isPartial === undefined && m?.result == null));
}

function isRunPartial(run: RunInfo): boolean {
	return (
		hasPartialMember(run) ||
		run.assistants.some(
			(a: any) => (a?.isStreaming === true || a?.isPartial === true) && !hasVisibleAssistantText(a),
		)
	);
}

function isRunLive(run: RunInfo, siblings: readonly any[]): boolean {
	if (hasPartialMember(run)) return true;
	if (run.assistants.some((a: any) => hasVisibleAssistantText(a))) return false;
	if (isRunPartial(run)) return true;
	return isAgentActive() && isRunAtTail(run, siblings);
}

const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File=";

function isTerminalImageLine(line: string): boolean {
	return line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX);
}

function kittyImageRowSpan(line: string): number {
	const kittyStart = line.indexOf(KITTY_IMAGE_PREFIX);
	if (kittyStart === -1) return 1;
	const semi = line.indexOf(";", kittyStart + KITTY_IMAGE_PREFIX.length);
	const controls = semi >= 0 ? line.slice(kittyStart + KITTY_IMAGE_PREFIX.length, semi) : "";
	const match = /(?:^|,)r=(\d+)(?:,|$)/.exec(controls);
	if (!match) return 1;
	const rows = Number.parseInt(match[1]!, 10);
	return Number.isFinite(rows) && rows > 0 ? rows : 1;
}

function renderToolWithoutImages(item: any, width: number): readonly string[] {
	const render = item?.__toolTuiOriginalRender;
	if (typeof render !== "function") return [];
	if (item.argsPending && typeof item.updateDisplay === "function") {
		item.updateDisplay();
	}
	const hasImg = Array.isArray(item.imageComponents) && item.imageComponents.length > 0;
	const hasSpacers = Array.isArray(item.imageSpacers) && item.imageSpacers.length > 0;
	if (!hasImg && !hasSpacers) {
		return render.call(item, width) as readonly string[];
	}
	const savedImages = item.imageComponents;
	const savedSpacers = item.imageSpacers;
	const savedChildren = item.children;
	try {
		if (hasImg) item.imageComponents = [];
		if (hasSpacers) item.imageSpacers = [];
		if (Array.isArray(savedChildren)) {
			item.children = savedChildren.filter(
				(c: any) => !(hasImg && savedImages.includes(c)) && !(hasSpacers && savedSpacers.includes(c)),
			);
		}
		return render.call(item, width) as readonly string[];
	} finally {
		item.imageComponents = savedImages;
		item.imageSpacers = savedSpacers;
		if (Array.isArray(savedChildren)) item.children = savedChildren;
	}
}

function toolItemSignature(item: any): string {
	const isPartial = item?.isPartial === true || (item?.isPartial === undefined && item?.result == null) ? 1 : 0;
	const isError = item?.result?.isError ? 1 : 0;
	const argsPending = item?.argsPending ? 1 : 0;
	const argsComplete = item?.argsComplete ? 1 : 0;
	const executionStarted = item?.executionStarted ? 1 : 0;
	const content = item?.result?.content;
	let textLen = 0;
	let imageCount = 0;
	let lastTail = "";
	if (Array.isArray(content)) {
		for (const b of content) {
			if (typeof b?.text === "string") {
				textLen += b.text.length;
				if (b.text.length > 0) lastTail = b.text.slice(-16);
			} else if (b?.type === "image") {
				imageCount++;
			}
		}
	}
	const diffLen = typeof item?.result?.details?.diff === "string" ? item.result.details.diff.length : 0;
	const args = item?.args;
	const argsLen =
		typeof args?.command === "string"
			? args.command.length
			: typeof args?.path === "string"
				? args.path.length
				: typeof args?.file_path === "string"
					? args.file_path.length
					: typeof args?.code === "string"
						? args.code.length
						: typeof args?.content === "string"
							? args.content.length
							: 0;
	return `${isPartial}:${isError}:${argsPending}:${argsComplete}:${executionStarted}:${textLen}:${imageCount}:${diffLen}:${argsLen}:${lastTail}`;
}

function renderToolItemLines(
	item: any,
	isExpanded: boolean,
	width: number,
	entryCache?: EntryRenderCache,
): string[] {
	const isPartial = item?.isPartial === true || (item?.isPartial === undefined && item?.result == null);
	const tick = isPartial ? groupSpinnerTick() : 0;
	const sig = `${width}|${isExpanded ? 1 : 0}|${toolItemSignature(item)}|${tick}`;
	const cached = entryCache?.get(item);
	if (cached && cached.sig === sig) return cached.lines;

	// `expanded` alone is not enough: pi rebuilds the call/result components in
	// its setExpanded() (updateDisplay), so flipping the field leaves the old
	// preview children in place. Use the raw host setter, then restore.
	const saved = item.expanded === true;
	const setExpanded = item.__toolTuiOriginalSetExpanded;
	let rawLines: readonly string[] = [];
	try {
		if (saved !== isExpanded) {
			if (typeof setExpanded === "function") setExpanded.call(item, isExpanded);
			else item.expanded = isExpanded;
		}
		if (isExpanded) {
			const render = item.__toolTuiOriginalRender;
			if (typeof render === "function") rawLines = render.call(item, width) as readonly string[];
		} else {
			rawLines = renderToolWithoutImages(item, width);
		}
	} catch {
		rawLines = [];
	} finally {
		if (saved !== isExpanded) {
			if (typeof setExpanded === "function") setExpanded.call(item, saved);
			else item.expanded = saved;
		}
	}
	let lines = [...rawLines];
	if (lines.length > 0 && lines[0] === "") lines = lines.slice(1);
	if (!isExpanded) {
		lines = lines.filter((line) => !isTerminalImageLine(line));
		while (lines.length > 0 && lines[lines.length - 1] === "") lines = lines.slice(0, -1);
	} else {
		let minLength = 0;
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			if (line.includes(KITTY_IMAGE_PREFIX)) {
				minLength = Math.max(minLength, i + kittyImageRowSpan(line));
			}
		}
		while (lines.length > minLength && lines[lines.length - 1] === "") {
			lines = lines.slice(0, -1);
		}
	}
	entryCache?.set(item, { sig, lines });
	return lines;
}

function renderSkillItemLines(
	item: any,
	isExpanded: boolean,
	width: number,
	entryCache?: EntryRenderCache,
): string[] {
	const sig = `skill|${width}|${isExpanded ? 1 : 0}`;
	const cached = entryCache?.get(item);
	if (cached && cached.sig === sig) return cached.lines;

	const saved = item.expanded === true;
	let rawLines: readonly string[] = [];
	try {
		if (saved !== isExpanded && typeof item.setExpanded === "function") {
			item.setExpanded(isExpanded);
		}
		const render = item.__toolTuiOriginalSkillRender;
		if (typeof render === "function") rawLines = render.call(item, width) as readonly string[];
	} catch {
		rawLines = [];
	} finally {
		if (saved !== isExpanded && typeof item.setExpanded === "function") {
			try {
				item.setExpanded(saved);
			} catch {
				/* ignore */
			}
		}
	}
	let lines = [...rawLines];
	while (lines.length > 0 && stripAnsiForLabel(lines[0]!).trim() === "") lines.shift();
	while (lines.length > 0 && stripAnsiForLabel(lines[lines.length - 1]!).trim() === "") lines.pop();
	entryCache?.set(item, { sig, lines });
	return lines;
}

/**
 * Build chronological detail entries + toggleable ranges for a run, in real
 * sibling order. By default tools start collapsed (1-line summary) and
 * thinking blocks start expanded (with a quiet `┃` rail); clicking toggles
 * individual tools to their full native untruncated output or folds thoughts.
 */
export function buildGroupDetailDocument(
	run: RunInfo,
	siblings: readonly any[],
	theme: Theme,
	width: number,
	state: GroupDetailState = {
		expandedTools: new Set(),
		collapsedThoughts: new Set(),
		expandedSkills: new Set(),
	},
	entryCache?: EntryRenderCache,
): GroupDetailDocument {
	const items = [...run.assistants, ...run.members]
		.map((c) => ({ c, i: siblings.indexOf(c) }))
		.filter((x) => x.i >= 0)
		.sort((a, b) => a.i - b.i)
		.map((x) => x.c);

	const safeWidth = Math.max(20, width);
	const renderedItems: Array<{
		kind: "tool" | "skill" | "thought";
		key: any;
		lines: string[];
		compact: boolean;
		headerOnlyToggle: boolean;
	}> = [];
	const toolKeys: any[] = [];
	const thoughtKeys: string[] = [];

	for (const item of items) {
		if (isToolTuiRow(item)) {
			const isExpanded = state.expandedTools.has(item);
			const lines = renderToolItemLines(item, isExpanded, safeWidth, entryCache);
			toolKeys.push(item);
			renderedItems.push({
				kind: "tool",
				key: item,
				lines,
				compact: !isExpanded && lines.length <= 1,
				headerOnlyToggle: false,
			});
		} else if (isSkillInvocation(item)) {
			// Skill rows never join a run as members, but the summary counts them:
			// the detail page shows each invocation in place (the summary counts unique names).
			const isExpanded = state.expandedSkills.has(item);
			const lines = renderSkillItemLines(item, isExpanded, safeWidth, entryCache);
			renderedItems.push({
				kind: "skill",
				key: item,
				lines,
				compact: !isExpanded && lines.length <= 1,
				headerOnlyToggle: false,
			});
		} else {
			const content = item?.lastMessage?.content;
			const aid = assistantIdOf(item);
			if (Array.isArray(content)) {
				for (let bi = 0; bi < content.length; bi++) {
					const block = content[bi];
					if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
						const thoughtKey = `t:${aid}:${bi}`;
						thoughtKeys.push(thoughtKey);
						const isCollapsed = state.collapsedThoughts.has(thoughtKey);
						const trimmed = block.thinking.trim();
						if (isCollapsed) {
							const snippet = trimmed.split("\n")[0]?.trim() ?? "";
							const line = truncateToWidth(
								themeFg(theme, "muted", snippet ? ` ▸ thinking: ${snippet}` : " ▸ thinking"),
								safeWidth,
								"",
							);
							renderedItems.push({
								kind: "thought",
								key: thoughtKey,
								lines: [line],
								compact: true,
								headerOnlyToggle: true,
							});
						} else {
							const header = themeFg(theme, "muted", " ◆ thinking");
							const rail = themeFg(theme, "borderMuted", "┃");
							const bodyLines = wrapTextWithAnsi(trimmed, Math.max(10, safeWidth - 3)).map(
								(line) => ` ${rail} ${themeItalic(theme, themeFg(theme, "thinkingText", line))}`,
							);
							renderedItems.push({
								kind: "thought",
								key: thoughtKey,
								lines: [header, ...bodyLines],
								compact: false,
								headerOnlyToggle: true,
							});
						}
					}
					// Assistant final prose (`block.type === "text"`) stays in the main
					// transcript below the summary and is intentionally not duplicated here.
				}
			}
		}
	}

	const lines: string[] = [];
	const sectionOffsets: number[] = [];
	const ranges: GroupDetailRange[] = [];
	for (let i = 0; i < renderedItems.length; i++) {
		const curr = renderedItems[i]!;
		if (i > 0) {
			const prev = renderedItems[i - 1]!;
			if (!(prev.compact && curr.compact) && lines.length > 0 && lines[lines.length - 1] !== "") {
				lines.push("");
			}
		}
		const start = lines.length;
		sectionOffsets.push(start);
		lines.push(...curr.lines);
		const end = lines.length;
		const toggleEnd = curr.headerOnlyToggle ? Math.min(end, start + 1) : end;
		ranges.push({
			entryIndex: i,
			start,
			end,
			toggleEnd,
			kind: curr.kind,
			key: curr.key,
		});
	}

	return {
		lines,
		sectionOffsets,
		ranges,
		itemCount: renderedItems.length,
		toolKeys,
		thoughtKeys,
	};
}

/**
 * One detail-page content set for a run, in real sibling order.
 */
function panelLinesForRun(run: RunInfo, siblings: readonly any[], theme: Theme, width: number): string[] {
	return buildGroupDetailDocument(run, siblings, theme, width).lines;
}

function resolveLiveRun(
	initialRun: RunInfo,
	initialSiblings: readonly any[],
	head: any,
): { run: RunInfo; siblings: readonly any[] } {
	const parent = head ? parentOf(head) : undefined;
	const siblings = Array.isArray(parent?.children) ? parent.children : initialSiblings;
	const headIdx = head ? siblings.indexOf(head) : -1;
	if (headIdx >= 0) {
		return { run: runAround(siblings, headIdx), siblings };
	}
	return { run: initialRun, siblings: initialSiblings };
}

function runContentSignature(
	run: RunInfo,
	siblings: readonly any[],
	state: GroupDetailState,
): string {
	let h = (siblings.length * 131 + run.members.length * 31 + run.assistants.length * 17) >>> 0;
	const parts: string[] = [];
	for (const m of run.members) {
		parts.push(`${state.expandedTools.has(m) ? 1 : 0}:${toolItemSignature(m)}`);
	}
	for (const a of run.assistants) {
		const content = a?.lastMessage?.content;
		const aid = assistantIdOf(a);
		const streamingBit = a?.isStreaming === true || a?.isPartial === true ? 1 : 0;
		h = (Math.imul(h, 31) + streamingBit + (Array.isArray(content) ? content.length * 3 : 0)) >>> 0;
		if (Array.isArray(content)) {
			for (let bi = 0; bi < content.length; bi++) {
				const b = content[bi];
				if (b?.type === "thinking" && typeof b.thinking === "string") {
					const collapsed = state.collapsedThoughts.has(`t:${aid}:${bi}`) ? 1 : 0;
					const len = b.thinking.length;
					const tailChar = len > 0 ? b.thinking.charCodeAt(len - 1) : 0;
					h = (Math.imul(h, 33) + len * 13 + tailChar * 7 + collapsed) >>> 0;
				}
			}
		}
	}
	for (let i = 0; i < siblings.length; i++) {
		const s = siblings[i];
		if (isSkillInvocation(s)) {
			h = (Math.imul(h, 29) + (state.expandedSkills.has(s) ? 1 : 0) + i) >>> 0;
		}
	}
	return `${h}|${parts.join(",")}`;
}

function formatRunHeaderSummary(
	run: RunInfo,
	siblings: readonly any[],
	theme: Theme,
	state: GroupDetailState,
): string {
	const thoughts = run.assistants.reduce((sum, a) => sum + countThinkingRuns(a), 0);
	const skills = uniqueSkillNamesInRun(siblings, run.members);
	const counts = groupCounts(run.members, { thoughts, skills });
	if (isRunLive(run, siblings)) counts.partial = true;
	const rawSummary = formatGroupSummary(counts, false, groupSpinnerTick());
	// Show the spinner while running, or clean title text when settled.
	const titleText = counts.partial ? rawSummary : rawSummary.replace(/^\+\s*/, "");
	let left = ` ${themeFg(theme, counts.partial ? "warning" : "accent", themeBold(theme, titleText))}`;
	if (counts.errors > 0) {
		left += ` ${themeFg(theme, "error", `✗${counts.errors}`)}`;
	}
	if (state.expandedTools.size > 0) {
		left += ` ${themeFg(theme, "muted", `(${state.expandedTools.size} expanded)`)}`;
	}
	return left;
}

function renderHeaderBar(
	leftText: string,
	theme: Theme,
	width: number,
	closeHovered: boolean,
): { lines: [string, string]; closeStart: number; closeEnd: number } {
	const safeWidth = Math.max(10, width);
	const closeHint = safeWidth >= 60 ? "ctrl+o / Esc " : "Esc ";
	const closeBtn = "[×]";
	const closeStyled =
		themeFg(theme, closeHovered ? "muted" : "dim", closeHint) +
		(closeHovered ? themeFg(theme, "accent", themeBold(theme, closeBtn)) : themeFg(theme, "muted", closeBtn));
	const closeWidth = visibleWidth(closeHint) + visibleWidth(closeBtn);
	const rightPad = safeWidth > closeWidth + 4 ? 1 : 0;
	const closeEnd = safeWidth - rightPad;
	const closeStart = Math.max(0, closeEnd - closeWidth);
	const maxLeft = Math.max(1, closeStart - 1);
	const left = truncateToWidth(leftText, maxLeft, "");
	const gap = Math.max(1, closeStart - visibleWidth(left));
	const row0 = truncateToWidth(`${left}${" ".repeat(gap)}${closeStyled}${" ".repeat(rightPad)}`, safeWidth, "");
	const pad0 = row0 + " ".repeat(Math.max(0, safeWidth - visibleWidth(row0)));
	const divider = themeFg(theme, "borderMuted", "─".repeat(safeWidth));
	return { lines: [pad0, divider], closeStart, closeEnd };
}

function renderFooterBar(
	hints: string,
	meta: string,
	theme: Theme,
	width: number,
): [string, string] {
	const safeWidth = Math.max(10, width);
	const divider = themeFg(theme, "borderMuted", "─".repeat(safeWidth));
	const metaStyled = themeFg(theme, "muted", meta);
	const metaWidth = visibleWidth(meta);
	const maxHints = Math.max(1, safeWidth - metaWidth - 2);
	const hintsTruncated = truncateToWidth(` ${hints}`, maxHints, "");
	const hintsStyled = themeFg(theme, "muted", hintsTruncated);
	const gap = Math.max(1, safeWidth - visibleWidth(hintsTruncated) - metaWidth - 1);
	const row1 = truncateToWidth(`${hintsStyled}${" ".repeat(gap)}${metaStyled} `, safeWidth, "");
	const pad1 = row1 + " ".repeat(Math.max(0, safeWidth - visibleWidth(row1)));
	return [divider, pad1];
}

function formatDetailFooterHints(
	doc: GroupDetailDocument,
	state: GroupDetailState,
	width: number,
	metaWidth: number,
	includeFind: boolean,
): string {
	const hasTools = doc.toolKeys.length > 0;
	const hasThoughts = doc.thoughtKeys.length > 0;
	const toolExpandedNeeded = doc.toolKeys.some((k) => !state.expandedTools.has(k));
	const thoughtCollapseNeeded = doc.thoughtKeys.some((k) => !state.collapsedThoughts.has(k));
	const toolAction = toolExpandedNeeded ? "e expand tools" : "e collapse tools";
	const toolActionShort = toolExpandedNeeded ? "e expand" : "e collapse";
	const thoughtAction = thoughtCollapseNeeded ? "t hide thinking" : "t show thinking";
	const thoughtActionShort = thoughtCollapseNeeded ? "t hide" : "t show";
	const budget = Math.max(1, Math.max(10, width) - metaWidth - 3);

	const candidates = [
		[
			"Click tool",
			"↑↓/Wheel",
			...(hasTools ? [toolAction] : []),
			...(hasThoughts ? [thoughtAction] : []),
			...(includeFind ? ["ctrl+shift+F find"] : []),
			"ctrl+o/Esc close",
		].join(" · "),
		[
			"Click tool",
			...(hasTools ? [toolAction] : []),
			...(hasThoughts ? [thoughtAction] : []),
			...(includeFind ? ["ctrl+shift+F find"] : []),
			"ctrl+o/Esc",
		].join(" · "),
		[
			"Click tool",
			...(hasTools ? [toolAction] : []),
			...(hasThoughts ? [thoughtAction] : []),
			"ctrl+o/Esc",
		].join(" · "),
		[
			"Click",
			...(hasTools ? [toolActionShort] : []),
			...(hasThoughts ? [thoughtActionShort] : []),
			"ctrl+o/Esc",
		].join(" · "),
		"ctrl+o/Esc",
	];

	for (const candidate of candidates) {
		if (visibleWidth(candidate) <= budget) return candidate;
	}
	return "ctrl+o/Esc";
}

function itemIndexForScroll(sectionOffsets: readonly number[], scrollTop: number): number {
	let idx = 0;
	for (let i = 0; i < sectionOffsets.length; i++) {
		if (sectionOffsets[i]! <= scrollTop) idx = i;
		else break;
	}
	return idx;
}

/**
 * Fullscreen detail page built with pi-tui's native VStack + ScrollView layout
 * for ViewportTUI (TuiAltScreen). Gives native wheel scrolling, scrollbar
 * dragging, Ctrl+Shift+F search, and multi-line text selection.
 */
function createViewportGroupPanel(
	tui: ViewportTUI,
	theme: Theme,
	done: () => void,
	initialRun: RunInfo,
	initialSiblings: readonly any[],
): Component & { dispose(): void } {
	const head = initialRun.members[0];
	const savedLayoutRoot = (tui as any).layoutRoot as Component | undefined;
	let closed = false;
	let closeHovered = false;
	let closeRange = { start: 0, end: 0 };

	const detailState: GroupDetailState = {
		expandedTools: new Set<any>(),
		collapsedThoughts: new Set<string>(),
		expandedSkills: new Set<any>(),
	};
	const entryCache: EntryRenderCache = new Map();

	let cachedWidth: number | undefined;
	let cachedSig: string | undefined;
	let cachedTick: number | undefined;
	let cachedDoc: GroupDetailDocument | undefined;
	let liveTimer: ReturnType<typeof setInterval> | undefined;
	let lastTickerTick = -1;

	const stopLiveTicker = () => {
		if (liveTimer) {
			clearInterval(liveTimer);
			liveTimer = undefined;
		}
	};

	const syncLiveTicker = (running: boolean) => {
		if (closed || !running) {
			stopLiveTicker();
			return;
		}
		if (liveTimer) return;
		lastTickerTick = groupSpinnerTick();
		liveTimer = setInterval(() => {
			if (closed) {
				stopLiveTicker();
				return;
			}
			const tick = groupSpinnerTick();
			if (tick === lastTickerTick) return;
			lastTickerTick = tick;
			tui.requestRender?.();
		}, GROUP_SPINNER_INTERVAL_MS);
		liveTimer.unref?.();
	};

	const invalidateDoc = () => {
		cachedWidth = undefined;
		cachedSig = undefined;
		cachedTick = undefined;
		cachedDoc = undefined;
	};

	const getLiveDoc = (width: number): { doc: GroupDetailDocument; run: RunInfo; siblings: readonly any[]; running: boolean } => {
		const usable = Math.max(20, width);
		const live = resolveLiveRun(initialRun, initialSiblings, head);
		const running = isRunLive(live.run, live.siblings);
		syncLiveTicker(running);
		const sig = runContentSignature(live.run, live.siblings, detailState);
		const tick = running ? groupSpinnerTick() : 0;
		if (cachedWidth === usable && cachedSig === sig && cachedTick === tick && cachedDoc) {
			return { doc: cachedDoc, ...live, running };
		}
		cachedWidth = usable;
		cachedSig = sig;
		cachedTick = tick;
		cachedDoc = buildGroupDetailDocument(live.run, live.siblings, theme, usable, detailState, entryCache);
		return { doc: cachedDoc, ...live, running };
	};

	const restore = () => {
		if (closed) return;
		closed = true;
		stopLiveTicker();
		groupPanelOpen = false;
		if (activeGroupPanelRestore === restore) activeGroupPanelRestore = undefined;
		if (activeGroupPanelClose === close) activeGroupPanelClose = undefined;
		syncLiveWidget();
		try { (tui as any).closeSearch?.(); } catch { /* ignore */ }
		try { (tui as any).resetTextSelection?.(); } catch { /* ignore */ }
		try { tui.setLayoutRoot(savedLayoutRoot); } catch { /* ignore */ }
		try { tui.requestRender?.(); } catch { /* ignore */ }
	};

	const close = () => {
		restore();
		done();
	};

	activeGroupPanelRestore = restore;
	activeGroupPanelClose = close;

	const headerComp: Component = {
		invalidate() {},
		render(width: number): readonly string[] {
			const live = resolveLiveRun(initialRun, initialSiblings, head);
			syncLiveTicker(isRunLive(live.run, live.siblings));
			const left = formatRunHeaderSummary(live.run, live.siblings, theme, detailState);
			const bar = renderHeaderBar(left, theme, width, closeHovered);
			closeRange = { start: bar.closeStart, end: bar.closeEnd };
			return bar.lines;
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type === "move") {
				const hovered = event.y === 0 && event.x >= closeRange.start && event.x < closeRange.end;
				if (hovered !== closeHovered) {
					closeHovered = hovered;
					return { handled: true, render: true };
				}
				return undefined;
			}
			if (event.type === "click" && event.button === "left") {
				if (event.y === 0 && event.x >= closeRange.start && event.x < closeRange.end) {
					close();
					return { handled: true };
				}
			}
			return undefined;
		},
	};

	let scrollView!: ScrollView;

	const toggleRange = (range: GroupDetailRange): void => {
		const tools = detailState.expandedTools as Set<any>;
		const thoughts = detailState.collapsedThoughts as Set<string>;
		const skills = detailState.expandedSkills as Set<any>;
		if (range.kind === "tool") {
			if (tools.has(range.key)) tools.delete(range.key);
			else tools.add(range.key);
		} else if (range.kind === "thought") {
			if (thoughts.has(range.key)) thoughts.delete(range.key);
			else thoughts.add(range.key);
		} else if (range.kind === "skill") {
			if (skills.has(range.key)) skills.delete(range.key);
			else skills.add(range.key);
		}
		if (scrollView.isFollowingEnd) {
			scrollView.scrollTo(scrollView.scrollTop, { disableFollow: true });
		}
		invalidateDoc();
		tui.requestRender?.();
	};

	const bodyComp: Component = {
		invalidate() {
			invalidateDoc();
			entryCache.clear();
		},
		render(width: number): readonly string[] {
			return getLiveDoc(width).doc.lines;
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type !== "click" || event.button !== "left" || (event.clickCount ?? 1) !== 1) {
				return undefined;
			}
			const { doc } = getLiveDoc(cachedWidth ?? event.width);
			const hit = doc.ranges.find((r) => event.y >= r.start && event.y < r.toggleEnd);
			if (!hit) return undefined;
			toggleRange(hit);
			return { handled: true };
		},
	};

	const footerComp: Component = {
		invalidate() {},
		render(width: number): readonly string[] {
			const { doc } = getLiveDoc(cachedWidth ?? width);
			const meta = `${doc.itemCount} ${doc.itemCount === 1 ? "item" : "items"} · ${doc.lines.length} lines`;
			const hints = formatDetailFooterHints(doc, detailState, width, visibleWidth(meta), true);
			return renderFooterBar(hints, meta, theme, width);
		},
	};

	const initiallyLive = resolveLiveRun(initialRun, initialSiblings, head);
	const initiallyRunning = isRunLive(initiallyLive.run, initiallyLive.siblings);
	scrollView = new ScrollView(bodyComp, {
		primary: true,
		follow: "end",
		overscroll: "contain",
		scrollbar: "always",
		scrollbarTrackStyle: (text) => themeFg(theme, "scrollbarTrack", text),
		scrollbarThumbStyle: (text) => themeFg(theme, "scrollbarThumb", text),
	});

	const layoutRoot = new VStack([
		{ component: headerComp, basis: "auto", grow: 0, shrink: 0, minSize: 2 },
		{ component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: footerComp, basis: "auto", grow: 0, shrink: 0, minSize: 2 },
	]);

	// Critical cross-module guard: TuiAltScreen.dispatchMouseToLayout compares
	// box.component.handleMouse === Container.prototype.handleMouse using its own
	// copy of Container. Clearing handleMouse on these layout containers ensures
	// mouse events fall through to header/body/ScrollView cleanly across copies.
	(scrollView as any).handleMouse = undefined;
	(layoutRoot as any).handleMouse = undefined;

	tui.setLayoutRoot(layoutRoot);
	syncLiveTicker(initiallyRunning);
	tui.requestRender?.();

	const controller: Component & { dispose(): void } = {
		capturesViewportInput: false,
		invalidate() {
			bodyComp.invalidate();
		},
		render(): readonly string[] {
			return [];
		},
		handleInput(data: string): void {
			if (
				matchesKey(data, "escape") ||
				matchesKey(data, "ctrl+o") ||
				matchesKey(data, "backspace") ||
				data === "q" ||
				data === "Q"
			) {
				close();
				return;
			}
			const { doc } = getLiveDoc(cachedWidth ?? tui.terminal?.columns ?? 80);
			const page = Math.max(1, (scrollView.viewportHeight || 20) - 2);
			const half = Math.max(1, Math.floor((scrollView.viewportHeight || 20) / 2));

			if (data === "e" || data === "E") {
				const tools = detailState.expandedTools as Set<any>;
				const shouldExpandAll = doc.toolKeys.some((k) => !tools.has(k));
				if (shouldExpandAll) {
					for (const k of doc.toolKeys) tools.add(k);
				} else {
					tools.clear();
				}
				if (scrollView.isFollowingEnd) {
					scrollView.scrollTo(scrollView.scrollTop, { disableFollow: true });
				}
				invalidateDoc();
				tui.requestRender?.();
				return;
			}

			if (data === "t" || data === "T") {
				const thoughts = detailState.collapsedThoughts as Set<string>;
				const shouldCollapseAll = doc.thoughtKeys.some((k) => !thoughts.has(k));
				if (shouldCollapseAll) {
					for (const k of doc.thoughtKeys) thoughts.add(k);
				} else {
					thoughts.clear();
				}
				if (scrollView.isFollowingEnd) {
					scrollView.scrollTo(scrollView.scrollTop, { disableFollow: true });
				}
				invalidateDoc();
				tui.requestRender?.();
				return;
			}

			if (matchesKey(data, "enter") || matchesKey(data, "return") || data === " ") {
				const idx = itemIndexForScroll(doc.sectionOffsets, scrollView.scrollTop);
				const range = doc.ranges[idx];
				if (range) toggleRange(range);
				return;
			}

			if (matchesKey(data, "up") || data === "k") scrollView.scrollBy(-1);
			else if (matchesKey(data, "down") || data === "j") scrollView.scrollBy(1);
			else if (matchesKey(data, "pageUp")) scrollView.scrollBy(-page);
			else if (matchesKey(data, "pageDown")) scrollView.scrollBy(page);
			else if (matchesKey(data, "ctrl+u")) scrollView.scrollBy(-half);
			else if (matchesKey(data, "ctrl+d")) scrollView.scrollBy(half);
			else if (matchesKey(data, "home") || data === "g") scrollView.scrollToStart();
			else if (matchesKey(data, "end") || data === "G") scrollView.scrollToEnd();
			else if (data === "]" || data === "n") {
				const next = doc.sectionOffsets.find((off) => off > scrollView.scrollTop);
				if (next !== undefined) scrollView.scrollTo(next);
			} else if (data === "[" || data === "p") {
				for (let i = doc.sectionOffsets.length - 1; i >= 0; i--) {
					if (doc.sectionOffsets[i]! < scrollView.scrollTop) {
						scrollView.scrollTo(doc.sectionOffsets[i]!);
						break;
					}
				}
			} else {
				return;
			}
			tui.requestRender?.();
		},
		dispose: restore,
	};

	return controller;
}

/**
 * Fullscreen overlay fallback for regular (main-screen) mode or test hosts
 * without ViewportTUI. Supports live streaming, default-collapsed tools,
 * click-to-expand, mouse wheel, scrollbar hover/drag, and keyboard navigation.
 */
class GroupPanelComponent implements Component {
	private cachedWidth: number | undefined;
	private cachedSig: string | undefined;
	private cachedTick: number | undefined;
	private cachedDoc: GroupDetailDocument | undefined;
	private scroll = 0;
	private followingEnd: boolean;
	private closeHovered = false;
	private closeRange = { start: 0, end: 0 };
	private scrollbarActive = false;
	private scrollbarDragging = false;
	private scrollbarGrabOffset = 0;
	private scrollbarHideTimer: ReturnType<typeof setTimeout> | undefined;
	private liveTimer: ReturnType<typeof setInterval> | undefined;
	private lastTickerTick = -1;
	private closed = false;

	private readonly detailState: GroupDetailState = {
		expandedTools: new Set<any>(),
		collapsedThoughts: new Set<string>(),
		expandedSkills: new Set<any>(),
	};
	private readonly entryCache: EntryRenderCache = new Map();

	// Declared as fields rather than parameter properties so the module runs under
	// Node's strip-only TypeScript mode (test/tool-tui.test.mts imports it directly).
	private readonly tui: any;
	private readonly theme: Theme;
	private readonly done: () => void;
	private readonly run: RunInfo;
	private readonly siblings: readonly any[];
	private readonly head: any;

	constructor(tui: any, theme: Theme, done: () => void, run: RunInfo, siblings: readonly any[]) {
		this.tui = tui;
		this.theme = theme;
		this.done = done;
		this.run = run;
		this.siblings = siblings;
		this.head = run.members[0];
		const live = resolveLiveRun(run, siblings, this.head);
		const running = isRunLive(live.run, live.siblings);
		this.followingEnd = true;
		this.syncLiveTicker(running);
	}

	private invalidateDoc(): void {
		this.cachedWidth = undefined;
		this.cachedSig = undefined;
		this.cachedTick = undefined;
		this.cachedDoc = undefined;
	}

	invalidate(): void {
		this.invalidateDoc();
		this.entryCache.clear();
	}

	dispose(): void {
		this.closed = true;
		this.stopLiveTicker();
		if (this.scrollbarHideTimer) {
			clearTimeout(this.scrollbarHideTimer);
			this.scrollbarHideTimer = undefined;
		}
	}

	private stopLiveTicker(): void {
		if (this.liveTimer) {
			clearInterval(this.liveTimer);
			this.liveTimer = undefined;
		}
	}

	private syncLiveTicker(running: boolean): void {
		if (this.closed || !running) {
			this.stopLiveTicker();
			return;
		}
		if (this.liveTimer) return;
		this.lastTickerTick = groupSpinnerTick();
		this.liveTimer = setInterval(() => {
			if (this.closed) {
				this.stopLiveTicker();
				return;
			}
			const tick = groupSpinnerTick();
			if (tick === this.lastTickerTick) return;
			this.lastTickerTick = tick;
			this.tui?.requestRender?.();
		}, GROUP_SPINNER_INTERVAL_MS);
		this.liveTimer.unref?.();
	}

	private showScrollbarTransiently(): void {
		this.scrollbarActive = true;
		if (this.scrollbarHideTimer) {
			clearTimeout(this.scrollbarHideTimer);
			this.scrollbarHideTimer = undefined;
		}
		if (this.scrollbarDragging) return;
		this.scrollbarHideTimer = setTimeout(() => {
			this.scrollbarHideTimer = undefined;
			this.scrollbarActive = false;
			this.tui?.requestRender?.();
		}, 1000);
		this.scrollbarHideTimer.unref?.();
	}

	private getLiveDoc(width: number): { doc: GroupDetailDocument; run: RunInfo; siblings: readonly any[]; running: boolean } {
		const usable = Math.max(20, width);
		const live = resolveLiveRun(this.run, this.siblings, this.head);
		const running = isRunLive(live.run, live.siblings);
		this.syncLiveTicker(running);
		const sig = runContentSignature(live.run, live.siblings, this.detailState);
		const tick = running ? groupSpinnerTick() : 0;
		if (this.cachedWidth === usable && this.cachedSig === sig && this.cachedTick === tick && this.cachedDoc) {
			return { doc: this.cachedDoc, ...live, running };
		}
		this.cachedWidth = usable;
		this.cachedSig = sig;
		this.cachedTick = tick;
		this.cachedDoc = buildGroupDetailDocument(live.run, live.siblings, this.theme, usable, this.detailState, this.entryCache);
		return { doc: this.cachedDoc, ...live, running };
	}

	private maxRows(): number {
		const terminal = this.tui?.terminal ?? {};
		const rows = typeof terminal.rows === "number" ? terminal.rows : 30;
		return Math.max(6, rows);
	}

	private toggleRange(range: GroupDetailRange): void {
		const tools = this.detailState.expandedTools as Set<any>;
		const thoughts = this.detailState.collapsedThoughts as Set<string>;
		const skills = this.detailState.expandedSkills as Set<any>;
		if (range.kind === "tool") {
			if (tools.has(range.key)) tools.delete(range.key);
			else tools.add(range.key);
		} else if (range.kind === "thought") {
			if (thoughts.has(range.key)) thoughts.delete(range.key);
			else thoughts.add(range.key);
		} else if (range.kind === "skill") {
			if (skills.has(range.key)) skills.delete(range.key);
			else skills.add(range.key);
		}
		this.followingEnd = false;
		this.invalidateDoc();
		this.tui?.requestRender?.();
	}

	private scrollbarGeometry(totalLines: number, contentRows: number): { thumbTop: number; thumbHeight: number; maxScroll: number } | undefined {
		if (totalLines <= contentRows || contentRows <= 0) return undefined;
		const maxScroll = totalLines - contentRows;
		const minThumb = Math.min(2, contentRows);
		const thumbHeight = Math.max(minThumb, Math.min(contentRows, Math.round((contentRows * contentRows) / totalLines)));
		const maxThumbTop = contentRows - thumbHeight;
		const clampedScroll = Math.max(0, Math.min(this.scroll, maxScroll));
		const thumbTop = maxScroll === 0 ? 0 : Math.round((clampedScroll / maxScroll) * maxThumbTop);
		return { thumbTop, thumbHeight, maxScroll };
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const width = Math.max(20, this.cachedWidth ?? event.width ?? 80);
		const { doc, running } = this.getLiveDoc(width);
		const rows = this.maxRows();
		const contentRows = Math.max(1, rows - 4);
		const lines = doc.lines;
		const maxScroll = Math.max(0, lines.length - contentRows);
		const geom = this.scrollbarGeometry(lines.length, contentRows);
		const inBodyY = event.y >= 2 && event.y < 2 + contentRows;
		const bodyY = event.y - 2;

		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			const base = this.followingEnd ? maxScroll : this.scroll;
			this.scroll = Math.max(0, Math.min(maxScroll, base + delta));
			this.followingEnd = running && this.scroll === maxScroll;
			this.showScrollbarTransiently();
			this.tui?.requestRender?.();
			return { handled: true };
		}

		if (this.scrollbarDragging) {
			if (event.type === "release") {
				this.scrollbarDragging = false;
				this.showScrollbarTransiently();
				this.tui?.requestRender?.();
				return { handled: true };
			}
			if (geom && (event.type === "drag" || event.type === "move")) {
				const maxThumbOffset = Math.max(1, contentRows - geom.thumbHeight);
				const thumbOffset = Math.max(0, Math.min(maxThumbOffset, bodyY - this.scrollbarGrabOffset));
				this.scroll = Math.round((thumbOffset / maxThumbOffset) * geom.maxScroll);
				this.followingEnd = running && this.scroll === maxScroll;
				this.tui?.requestRender?.();
				return { handled: true };
			}
		}

		if (event.type === "move") {
			const hoveredClose = event.y === 0 && event.x >= this.closeRange.start && event.x < this.closeRange.end;
			const hoveredTrack = Boolean(geom && inBodyY && event.x === width - 1);
			let changed = false;
			if (hoveredClose !== this.closeHovered) {
				this.closeHovered = hoveredClose;
				changed = true;
			}
			if (hoveredTrack && !this.scrollbarActive) {
				this.showScrollbarTransiently();
				changed = true;
			}
			return changed ? { handled: true, render: true } : undefined;
		}

		if (event.type === "press" && event.button === "left" && geom && inBodyY && event.x === width - 1) {
			const onThumb = bodyY >= geom.thumbTop && bodyY < geom.thumbTop + geom.thumbHeight;
			this.scrollbarGrabOffset = onThumb ? bodyY - geom.thumbTop : Math.floor(geom.thumbHeight / 2);
			this.scrollbarDragging = true;
			this.scrollbarActive = true;
			if (!onThumb) {
				const maxThumbOffset = Math.max(1, contentRows - geom.thumbHeight);
				const thumbOffset = Math.max(0, Math.min(maxThumbOffset, bodyY - this.scrollbarGrabOffset));
				this.scroll = Math.round((thumbOffset / maxThumbOffset) * geom.maxScroll);
			}
			this.followingEnd = running && this.scroll === maxScroll;
			this.tui?.requestRender?.();
			return { handled: true, capture: true };
		}

		if (event.type === "click" && event.button === "left") {
			if (event.y === 0 && event.x >= this.closeRange.start && event.x < this.closeRange.end) {
				this.dispose();
				this.done();
				return { handled: true };
			}
			if (inBodyY && (event.clickCount ?? 1) === 1) {
				const contentY = (this.followingEnd ? maxScroll : this.scroll) + bodyY;
				const hit = doc.ranges.find((r) => contentY >= r.start && contentY < r.toggleEnd);
				if (hit) {
					this.toggleRange(hit);
					return { handled: true };
				}
			}
		}

		return undefined;
	}

	handleInput(data: string): void {
		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "ctrl+o") ||
			matchesKey(data, "backspace") ||
			data === "q" ||
			data === "Q"
		) {
			this.dispose();
			this.done();
			return;
		}
		const width = this.cachedWidth ?? this.tui?.terminal?.columns ?? 80;
		const { doc, running } = this.getLiveDoc(width);
		const rows = this.maxRows();
		const contentRows = Math.max(1, rows - 4);
		const page = Math.max(1, contentRows - 2);
		const half = Math.max(1, Math.floor(contentRows / 2));
		const total = doc.lines.length;
		const max = Math.max(0, total - contentRows);
		if (this.followingEnd) this.scroll = max;

		if (data === "e" || data === "E") {
			const tools = this.detailState.expandedTools as Set<any>;
			const shouldExpandAll = doc.toolKeys.some((k) => !tools.has(k));
			if (shouldExpandAll) {
				for (const k of doc.toolKeys) tools.add(k);
			} else {
				tools.clear();
			}
			this.followingEnd = false;
			this.invalidateDoc();
			this.tui?.requestRender?.();
			return;
		}

		if (data === "t" || data === "T") {
			const thoughts = this.detailState.collapsedThoughts as Set<string>;
			const shouldCollapseAll = doc.thoughtKeys.some((k) => !thoughts.has(k));
			if (shouldCollapseAll) {
				for (const k of doc.thoughtKeys) thoughts.add(k);
			} else {
				thoughts.clear();
			}
			this.followingEnd = false;
			this.invalidateDoc();
			this.tui?.requestRender?.();
			return;
		}

		if (matchesKey(data, "enter") || matchesKey(data, "return") || data === " ") {
			const idx = itemIndexForScroll(doc.sectionOffsets, this.scroll);
			const range = doc.ranges[idx];
			if (range) this.toggleRange(range);
			return;
		}

		if (matchesKey(data, "up") || data === "k") {
			this.scroll = Math.max(0, this.scroll - 1);
			this.followingEnd = false;
		} else if (matchesKey(data, "down") || data === "j") {
			this.scroll = Math.min(max, this.scroll + 1);
			this.followingEnd = running && this.scroll === max;
		} else if (matchesKey(data, "pageUp")) {
			this.scroll = Math.max(0, this.scroll - page);
			this.followingEnd = false;
		} else if (matchesKey(data, "pageDown")) {
			this.scroll = Math.min(max, this.scroll + page);
			this.followingEnd = running && this.scroll === max;
		} else if (matchesKey(data, "ctrl+u")) {
			this.scroll = Math.max(0, this.scroll - half);
			this.followingEnd = false;
		} else if (matchesKey(data, "ctrl+d")) {
			this.scroll = Math.min(max, this.scroll + half);
			this.followingEnd = running && this.scroll === max;
		} else if (matchesKey(data, "home") || data === "g") {
			this.scroll = 0;
			this.followingEnd = false;
		} else if (matchesKey(data, "end") || data === "G") {
			this.scroll = max;
			this.followingEnd = running;
		} else if (data === "]" || data === "n") {
			const next = doc.sectionOffsets.find((off) => off > this.scroll);
			if (next !== undefined) {
				this.scroll = Math.min(max, next);
				this.followingEnd = running && this.scroll === max;
			}
		} else if (data === "[" || data === "p") {
			for (let i = doc.sectionOffsets.length - 1; i >= 0; i--) {
				if (doc.sectionOffsets[i]! < this.scroll) {
					this.scroll = doc.sectionOffsets[i]!;
					this.followingEnd = false;
					break;
				}
			}
		} else return;
		this.tui?.requestRender?.();
	}

	render(width: number): string[] {
		const safeWidth = Math.max(20, width);
		const { doc, run, siblings, running } = this.getLiveDoc(safeWidth);
		const rows = this.maxRows();
		const contentRows = Math.max(1, rows - 4);
		const lines = doc.lines;
		const max = Math.max(0, lines.length - contentRows);
		if (this.followingEnd) this.scroll = max;
		else this.scroll = Math.max(0, Math.min(this.scroll, max));
		if (!running) this.followingEnd = false;
		const geom = this.scrollbarActive ? this.scrollbarGeometry(lines.length, contentRows) : undefined;
		const bodyWidth = geom ? Math.max(1, safeWidth - 1) : safeWidth;

		const pad = (text: string, w: number): string => {
			const body = truncateToWidth(text, w, "");
			return body + " ".repeat(Math.max(0, w - visibleWidth(body)));
		};

		const headerLeft = formatRunHeaderSummary(run, siblings, this.theme, this.detailState);
		const header = renderHeaderBar(headerLeft, this.theme, safeWidth, this.closeHovered);
		this.closeRange = { start: header.closeStart, end: header.closeEnd };

		const out: string[] = [...header.lines];
		for (let i = 0; i < contentRows; i++) {
			const raw = lines[this.scroll + i] ?? "";
			if (isTerminalImageLine(raw)) {
				out.push(raw);
				continue;
			}
			const rowText = pad(raw, bodyWidth);
			if (!geom) {
				out.push(rowText);
			} else {
				const isThumb = i >= geom.thumbTop && i < geom.thumbTop + geom.thumbHeight;
				const barChar = isThumb
					? themeFg(this.theme, "scrollbarThumb", this.scrollbarDragging ? "█" : "┃")
					: themeFg(this.theme, "scrollbarTrack", "│");
				out.push(`${rowText}${barChar}`);
			}
		}

		const meta = `${doc.itemCount} ${doc.itemCount === 1 ? "item" : "items"} · ${doc.lines.length} lines`;
		const hints = formatDetailFooterHints(doc, this.detailState, safeWidth, visibleWidth(meta), false);
		out.push(...renderFooterBar(hints, meta, this.theme, safeWidth));
		return out;
	}
}

/** Open the chronological group detail fullscreen page (summary-line click). */
function openGroupPanel(run: RunInfo, siblings: readonly any[], head?: any): void {
	const ctx = capturedCtx;
	if (groupPanelOpen || !ctx?.hasUI || !ctx.ui?.custom) return;
	const hostTui = head?.ui ?? run.members[0]?.ui;
	const useViewportPage = Boolean(hostTui && isViewportTUI(hostTui) && (hostTui as any).layoutRoot);
	groupPanelOpen = true;
	syncLiveWidget();
	try {
		if (useViewportPage) {
			void ctx.ui
				.custom<void>(
					(tui, theme, _keybindings, done) => {
						if (isViewportTUI(tui) && (tui as any).layoutRoot) {
							return createViewportGroupPanel(tui, theme, () => done(undefined), run, siblings);
						}
						return new GroupPanelComponent(tui, theme, () => done(undefined), run, siblings);
					},
					{ overlay: false },
				)
				.finally(() => {
					activeGroupPanelRestore?.();
					groupPanelOpen = false;
				});
		} else {
			void ctx.ui
				.custom<void>(
					(tui, theme, _keybindings, done) => {
						const panel = new GroupPanelComponent(tui, theme, () => done(undefined), run, siblings);
						const restore = () => {
							panel.dispose();
							groupPanelOpen = false;
							if (activeGroupPanelRestore === restore) activeGroupPanelRestore = undefined;
							if (activeGroupPanelClose === close) activeGroupPanelClose = undefined;
							syncLiveWidget();
						};
						const close = () => {
							restore();
							done(undefined);
						};
						activeGroupPanelRestore = restore;
						activeGroupPanelClose = close;
						return panel;
					},
					{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } },
				)
				.finally(() => {
					activeGroupPanelRestore?.();
					groupPanelOpen = false;
				});
		}
	} catch {
		activeGroupPanelRestore?.();
		groupPanelOpen = false;
	}
}

function isGroupRun(run: RunInfo): boolean {
	const thoughts = run.assistants.reduce((sum, a) => sum + countThinkingRuns(a), 0);
	return !(run.members.length === 1 && thoughts === 0);
}

function isShortcutTargetHead(
	siblings: readonly any[],
	run: RunInfo,
	headIndex: number,
	isHeadRunning: boolean,
): boolean {
	const lastMember = run.members[run.members.length - 1];
	const rawEnd = lastMember ? siblings.indexOf(lastMember) : -1;
	const runEnd = rawEnd >= headIndex ? rawEnd : headIndex;
	const seenHeads = new Set<any>();

	for (let i = siblings.length - 1; i > runEnd; i--) {
		const child = siblings[i];
		if (!isToolTuiRow(child)) continue;
		const other = runAround(siblings, i);
		const otherHead = other.members[0];
		if (!otherHead || seenHeads.has(otherHead)) continue;
		seenHeads.add(otherHead);
		if (!isGroupRun(other)) continue;
		if (!isHeadRunning) return false;
		if (isRunLive(other, siblings)) return false;
	}

	if (isHeadRunning) return true;

	for (let i = headIndex - 1; i >= 0; i--) {
		const child = siblings[i];
		if (!isToolTuiRow(child)) continue;
		const other = runAround(siblings, i);
		const otherHead = other.members[0];
		if (!otherHead || seenHeads.has(otherHead)) continue;
		seenHeads.add(otherHead);
		if (!isGroupRun(other)) continue;
		if (isRunLive(other, siblings)) return false;
	}

	return true;
}

function findTargetGroupForShortcut(): { run: RunInfo; siblings: readonly any[]; head: any } | undefined {
	const parent = knownParents[0];
	const children = parent?.children;
	if (!Array.isArray(children) || children.length === 0) return undefined;
	const seenHeads = new Set<any>();
	let latest: { run: RunInfo; siblings: readonly any[]; head: any } | undefined;
	for (let i = children.length - 1; i >= 0; i--) {
		const child = children[i];
		if (!isToolTuiRow(child)) continue;
		const run = runAround(children, i);
		const head = run.members[0];
		if (!head || seenHeads.has(head)) continue;
		seenHeads.add(head);
		if (!isGroupRun(run)) continue;
		const candidate = { run, siblings: children, head };
		if (isRunLive(run, children)) return candidate;
		if (!latest) latest = candidate;
	}
	return latest;
}

function installCtrlOShortcut(ctx: ExtensionContext, force = false): void {
	if (!force && unsubscribeCtrlO && subscribedCtrlOCtx === ctx) return;
	unsubscribeCtrlO?.();
	unsubscribeCtrlO = undefined;
	subscribedCtrlOCtx = undefined;
	const onTerminalInput = (ctx?.ui as any)?.onTerminalInput;
	if (typeof onTerminalInput !== "function") return;
	subscribedCtrlOCtx = ctx;
	unsubscribeCtrlO = onTerminalInput((data: string) => {
		if (isKeyRelease(data)) return undefined;
		if (!matchesKey(data, "ctrl+o")) return undefined;
		if (groupPanelOpen) {
			activeGroupPanelClose?.();
			return { consume: true };
		}
		if (toolsExpandedGlobally()) return undefined;
		const target = findTargetGroupForShortcut();
		if (!target) return undefined;
		const hostTui = target.head?.ui;
		if (typeof hostTui?.hasOverlay === "function" && hostTui.hasOverlay()) return undefined;
		openGroupPanel(target.run, target.siblings, target.head);
		return { consume: true };
	});
}

function hiddenLabelEmpty(component: any): boolean {
	const label = component?.hiddenThinkingLabel;
	return label === undefined || (typeof label === "string" && !label.trim());
}

/**
 * Force a grouped assistant's hidden-thinking label empty. pi resets the
 * label to "Thinking..." on session rebind (resetExtensionUI), after which
 * pi-api calls no longer reach already-created components — so the empty
 * label is re-applied right before the neighbouring tool row renders,
 * which is when the assistant's own lines are about to be laid out.
 *
 * Deliberately does NOT call setHiddenThinkingLabel(): that method rebuilds
 * the whole message via updateContent(), which reuses Markdown slots by
 * position and degrades following text blocks to plain text once a hidden
 * thinking run is skipped. Writing the private field + invalidating the
 * content container hides the placeholder without touching body Markdown.
 */
export function silenceGroupedThinking(assistants: readonly any[]): number {
	if (!HIDE_THINKING_IN_GROUP) return 0;
	let changed = 0;
	for (const a of assistants) {
		if (!a || a.hideThinkingBlock !== true) continue;
		try {
			const removed = removeStaleThinkingPlaceholders(a);
			const hadLabel = typeof a.hiddenThinkingLabel === "string" && a.hiddenThinkingLabel.trim() !== "";
			if (removed > 0 || hadLabel) changed++;
			a.hiddenThinkingLabel = "";
		} catch {
			// Older hosts: the placeholder row stays as a separator (safe).
		}
	}
	return changed;
}

/**
 * Re-show the hidden thinking rows a collapsed group counted, for the
 * expanded stage: the summary said `N thoughts`, so opening the group must
 * put the corresponding `Thinking...` rows back. pi rebuilds its content
 * from `lastMessage` on invalidate, so re-applying a non-empty label is
 * enough to restore every hidden run (and keeps the expanded view in sync
 * with the count instead of showing fewer rows than the summary promised).
 */
export function restoreGroupedThinking(assistants: readonly any[]): number {
	if (!HIDE_THINKING_IN_GROUP) return 0;
	let changed = 0;
	for (const a of assistants) {
		if (!a || a.hideThinkingBlock !== true) continue;
		if (!hiddenLabelEmpty(a)) continue;
		try {
			a.hiddenThinkingLabel = "Thinking...";
			a.invalidate?.();
			changed++;
		} catch {
			// Torn down mid-toggle: the next render re-applies.
		}
	}
	return changed;
}

/**
 * Remove already-built hidden-thinking placeholder children from an
 * assistant component. On resume (and on rebind) pi builds these as
 * `Text("Thinking...")` inside a MouseRegion; merely clearing
 * `hiddenThinkingLabel` afterwards does not delete them, so they keep
 * rendering as stray rows after the group summary. We only remove a child
 * when it is exactly the hidden placeholder (MouseRegion wrapping a Text
 * whose rendered lines are just the label) — visible thinking Markdown and
 * body text are never touched, so surrounding Markdown stays intact.
 */
/** pi-tui's Spacer, duck-typed across host copies: renders N blank lines. */
function isBlankSpacer(child: any): boolean {
	return !!child && typeof child.render === "function" && typeof child.setLines === "function";
}

export function removeStaleThinkingPlaceholders(component: any): number {
	const container = component?.contentContainer;
	const children = container?.children;
	if (!Array.isArray(children) || children.length === 0) return 0;
	let removed = 0;
	for (let i = children.length - 1; i >= 0; i--) {
		const child = children[i];
		const inner = child?.child ?? child;
		// MouseRegion keeps its wrapped component in `child`; plain Text has none.
		const textComp = inner !== child ? inner : child;
		const text = typeof textComp?.text === "string" ? textComp.text : undefined;
		if (text === undefined) continue;
		const plain = text.replace(/\x1b\[[0-9;]*m/g, "").trim();
		if (plain !== "Thinking...") continue;
		children.splice(i, 1);
		removed++;
		// The Spacer(1) added before a visible placeholder stays behind when
		// only the Text is removed, rendering a blank gap above the summary.
		if (i > 0 && isBlankSpacer(children[i - 1])) children.splice(i - 1, 1);
	}
	if (removed > 0) {
		try { container.invalidate?.(); } catch { /* torn down */ }
	}
	return removed;
}

/** Write the group preview flag into a member's renderer state (no-op if unchanged). */
export function setMemberPreview(member: any, on: boolean): void {
	const st = member?.rendererState ?? member?.state;
	if (st && typeof st === "object" && st.groupPreview !== on) st.groupPreview = on;
}

/**
 * Whether an assistant-message sibling renders no lines, decided structurally
 * from its (private) last message — never by calling render() on it, so a long
 * resumed transcript costs no markdown re-renders. A tool-call-only assistant
 * message renders nothing; visible text, a visible thinking run (or its
 * "Thinking..." placeholder label), and error/length footers all count as
 * visible separators. Unknown shapes are treated as visible (safe default:
 * the group simply ends there).
 */
export function isSkippableEmptyAssistant(component: any): boolean {
	const lastMessage = component?.lastMessage;
	if (!lastMessage || !Array.isArray(lastMessage.content)) return false;
	if (lastMessage.role !== undefined && lastMessage.role !== "assistant") return false;
	if (
		lastMessage.stopReason === "error" ||
		lastMessage.stopReason === "aborted" ||
		lastMessage.stopReason === "length"
	) {
		return false;
	}
	let hasThinking = false;
	for (const block of lastMessage.content) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) return false;
		if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
			hasThinking = true;
		}
	}
	if (!hasThinking) return true;
	// Registration empties the hidden label, so hidden runs render nothing
	// and fold into the group summary. A non-empty label still renders one
	// row per run (and the run must not cross it).
	if (HIDE_THINKING_IN_GROUP && component.hideThinkingBlock === true) return true;
	if (!hiddenLabelEmpty(component)) return false;
	const overrides = component.thinkingVisibilityOverrides;
	if (overrides && typeof overrides.size === "number" && overrides.size > 0) return false;
	return component.hideThinkingBlock === true;
}

/**
 * Whether a trailing assistant message may fold its thinking INTO the
 * preceding tool group: hidden thinking only (never a run the user has
 * clicked open), no toolCall blocks of its own, and no error/length footer.
 * Visible TEXT is allowed — it still renders in place below the summary,
 * only the "Thinking..." placeholder row disappears into the count. This is
 * the DeepSeek pattern: a thinking+text message with no tools still belongs
 * to the turn that produced the tools before it, so `+ 8 commands,
 * 3 thoughts` followed by `Thinking...` + text becomes 4 thoughts with no
 * stray row. Forward-only and terminal: absorption ends the group.
 */
export function isFoldableTrailingAssistant(component: any): boolean {
	if (!HIDE_THINKING_IN_GROUP) return false;
	const lastMessage = component?.lastMessage;
	if (!lastMessage || !Array.isArray(lastMessage.content)) return false;
	if (lastMessage.role !== undefined && lastMessage.role !== "assistant") return false;
	if (
		lastMessage.stopReason === "error" ||
		lastMessage.stopReason === "aborted" ||
		lastMessage.stopReason === "length"
	) {
		return false;
	}
	if (component.hideThinkingBlock !== true) return false;
	// A non-empty label may be stale (pi resets it on rebind); rendering
	// silences it before the assistant's own lines are laid out.
	const overrides = component.thinkingVisibilityOverrides;
	if (overrides && typeof overrides.size === "number" && overrides.size > 0) return false;
	for (const block of lastMessage.content) {
		if (block?.type === "toolCall") return false;
	}
	return countThinkingRuns(component) > 0;
}

/** Thinking runs in an assistant message, counted exactly like pi renders them. */
export function countThinkingRuns(component: any): number {
	const lastMessage = component?.lastMessage;
	if (!lastMessage || !Array.isArray(lastMessage.content)) return 0;
	let runs = 0;
	let current = 0;
	for (const block of lastMessage.content) {
		if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
			current++;
		} else {
			if (current > 0) runs++;
			current = 0;
		}
	}
	if (current > 0) runs++;
	return runs;
}

export interface RunInfo {
	members: any[];
	/** Index of the queried row within `members`. */
	index: number;
	/** Skippable assistant siblings interleaved with `members`. */
	assistants: any[];
}

/**
 * The maximal run of consecutive tool-tui rows around `siblings[index]`,
 * skipping assistant siblings that render nothing. Only the run's own
 * neighbours are inspected, so this is O(run length), not O(transcript).
 *
 * This is the hottest path of the grouping wrapper: every tool row in a
 * frame calls it, and the backward/forward walks allocate via unshift, so
 * a group of k rows costs O(k^2) per frame (measured: 500x10 steady frame
 * still 20-30x over the native renderer after the lines cache). A cheap
 * identity cache keeps the walk for the first member of each run and
 * answers the rest from the cached range; the walk itself builds arrays
 * with push + reverse via index arithmetic instead of unshift.
 */
interface RunCacheEntry {
	siblings: readonly any[];
	length: number;
	/** Sibling index of the first member (null if the run has none). */
	headIndex: number;
	/** Sibling index one past the last member. */
	endIndex: number;
	/** Sibling index of the absorbed trailing assistant, or -1. */
	tailIndex: number;
	members: any[];
	assistants: any[];
	/** Signature of member states at cache time; any change re-walks. */
	memberSig: string;
	/** Member identity -> ordinal in `members` (hit path without rescanning). */
	ordinals: Map<any, number>;
}

const runCacheByApi = new WeakMap<object, RunCacheEntry>();

function memberSignature(members: readonly any[], force = false): string {
	// Memoized on the head by member-array identity + length: the array is
	// rebuilt only on a cache miss, so a stable reference means stable
	// membership. State bits are still folded in below on recompute.
	const head: any = members[0];
	if (!force && head && head.__toolTuiMemberSigMembers === members) return head.__toolTuiMemberSig;
	let h = members.length >>> 0;
	for (const m of members) {
		h = (Math.imul(h, 31) + ((m?.isPartial ? 1 : 0) | (m?.expanded ? 2 : 0) | (m?.result?.isError ? 4 : 0))) >>> 0;
		h = (Math.imul(h, 2654435761) ^ (m?.toolName?.length ?? 0)) >>> 0;
	}
	const sig = String(h);
	if (head) {
		head.__toolTuiMemberSigMembers = members;
		head.__toolTuiMemberSig = sig;
	}
	return sig;
}

export function runAround(siblings: readonly any[], index: number): RunInfo {
	// Cache hit: same siblings array, same length, queried row inside the
	// cached range, range edges still the probed members. Member-state
	// changes are detected WITHOUT rehashing every member on every probe:
	// the head's memoized signature is only recomputed when the caller
	// forces it (groupedRender's head path) or the range edges moved.
	// The ordinal comes from the prebuilt map (O(1)).
	const cached = runCacheByApi.get(siblings as any);
	if (
		cached &&
		cached.length === siblings.length &&
		index >= cached.headIndex &&
		index < cached.endIndex &&
		siblings[cached.headIndex] === cached.members[0] &&
		(cached.tailIndex >= 0
			? siblings[cached.tailIndex] === cached.assistants[cached.assistants.length - 1]
			: siblings[cached.endIndex - 1] === cached.members[cached.members.length - 1])
	) {
		const at = cached.ordinals.get(siblings[index]);
		if (at !== undefined) {
			return { members: cached.members, index: at, assistants: cached.assistants };
		}
	}

	// Miss: walk outward collecting members in reverse, then reverse once.
	const membersRev: any[] = [siblings[index]];
	const assistantsRev: any[] = [];
	let at = 0;
	let headIndex = index;
	for (let i = index - 1; i >= 0; i--) {
		const sibling = siblings[i];
		if (isToolTuiRow(sibling)) {
			membersRev.push(sibling);
			at++;
			headIndex = i;
		} else if (isSkippableEmptyAssistant(sibling) || isSkillInvocation(sibling)) {
			assistantsRev.push(sibling);
		} else {
			break;
		}
	}
	let endIndex = index + 1;
	let tailIndex = -1;
	for (let i = index + 1; i < siblings.length; i++) {
		const sibling = siblings[i];
		if (isToolTuiRow(sibling)) {
			membersRev.push(sibling);
			endIndex = i + 1;
		} else if (isSkippableEmptyAssistant(sibling) || isSkillInvocation(sibling)) {
			assistantsRev.push(sibling);
			endIndex = i + 1;
		} else if (isFoldableTrailingAssistant(sibling)) {
			// Terminal absorption: this message's thinking folds into the
			// group summary; its text still renders below. Continue absorbing
			// consecutive foldable trailing messages (resume often has several
			// thinking-only turns in a row); the group ends at the first
			// non-foldable sibling (visible text alone does not extend it).
			assistantsRev.push(sibling);
			endIndex = i + 1;
			tailIndex = i;
			continue;
		} else {
			break;
		}
	}
	// membersRev is [queried, ...forward, ...backward]; rebuild in order:
	// backward reversed, then queried, then forward.
	const members: any[] = [];
	for (let i = membersRev.length - 1; i >= membersRev.length - at; i--) members.push(membersRev[i]);
	members.push(membersRev[0]);
	for (let i = 1; i <= membersRev.length - 1 - at; i++) members.push(membersRev[i]);
	const assistants = assistantsRev.reverse();

	const ordinals = new Map<any, number>();
	for (let oi = 0; oi < members.length; oi++) ordinals.set(members[oi], oi);
	runCacheByApi.set(siblings as any, {
		siblings,
		length: siblings.length,
		headIndex,
		endIndex,
		tailIndex,
		members,
		assistants,
		memberSig: memberSignature(members, true),
		ordinals,
	});
	return { members, index: at, assistants };
}

/** A skill invocation renders as `[skill] name` (SkillInvocationMessageComponent). */
function skillNameOf(component: any): string | undefined {
	const block = component?.skillBlock;
	if (block && typeof block.name === "string" && block.name.trim()) return block.name.trim();
	return undefined;
}

export function isSkillInvocation(component: any): boolean {
	return skillNameOf(component) !== undefined;
}

// ═══════════════════════════════════════════════════════════════
// Skill registry & tool-based skill detection
// ═══════════════════════════════════════════════════════════════

interface RegisteredSkillEntry {
	name: string;
	filePath: string;
	baseDir?: string;
}

let registeredSkillsByFile = new Map<string, string>();
let registeredSkillDirs: Array<{ dir: string; name: string }> = [];
let skillIndexInitialized = false;
let skillIndexOverrideForTest: RegisteredSkillEntry[] | undefined;
// Skill detection runs on every rendered tool row. Cache the filesystem-backed
// lookups so steady frames never repeat realpath/statx work for the same
// command/path; bump the version when the registered skill index changes.
let skillIndexVersion = 0;
let skillIndexSignature = "";
const MAX_SKILL_CACHE_ENTRIES = 4096;
const bashSkillCache = new Map<string, BashSkillScriptMatch | undefined>();
const readSkillCache = new Map<string, string | undefined>();
const matchSkillBaseDirCache = new Map<string, ReturnType<typeof matchSkillBaseDir>>();

function lruSet<T>(cache: Map<string, T>, key: string, value: T): T {
	if (cache.has(key)) cache.delete(key);
	cache.set(key, value);
	if (cache.size > MAX_SKILL_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	return value;
}

function toSlashPath(p: string): string {
	return p.replace(/\\/g, "/");
}

function expandTildePath(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return join(homedir(), trimmed.slice(2));
	}
	return trimmed;
}

function resolveToolPath(rawPath: unknown, cwd?: string): string | undefined {
	if (typeof rawPath !== "string") return undefined;
	const expanded = expandTildePath(rawPath);
	if (!expanded) return undefined;
	const baseCwd = typeof cwd === "string" && cwd.trim() ? cwd : process.cwd();
	try {
		return normalize(resolve(baseCwd, expanded));
	} catch {
		return undefined;
	}
}

function safeRealpath(targetPath: string): string | undefined {
	try {
		return realpathSync(targetPath);
	} catch {
		return undefined;
	}
}

function buildSkillIndexFromEntries(entries: readonly RegisteredSkillEntry[]): void {
	const fileMap = new Map<string, string>();
	const dirMap = new Map<string, string | null>();
	const recordDir = (dir: string, skillName: string) => {
		if (!dirMap.has(dir)) {
			dirMap.set(dir, skillName);
		} else if (dirMap.get(dir) !== skillName) {
			// Multiple skills share this root directory (e.g. a discovery baseDir);
			// mark ambiguous so no single skill claims the whole tree.
			dirMap.set(dir, null);
		}
	};
	for (const entry of entries) {
		const name = entry.name?.trim();
		if (!name) continue;
		const normFile = normalize(resolve(entry.filePath));
		fileMap.set(normFile, name);
		const realFile = safeRealpath(normFile);
		if (realFile) fileMap.set(realFile, name);

		const dirSource =
			typeof entry.baseDir === "string" && entry.baseDir.trim()
				? entry.baseDir.trim()
				: basename(normFile) === "SKILL.md"
					? dirname(normFile)
					: undefined;
		if (dirSource) {
			const normDir = normalize(resolve(dirSource));
			recordDir(normDir, name);
			const realDir = safeRealpath(normDir);
			if (realDir) recordDir(realDir, name);
		}
	}
	registeredSkillsByFile = fileMap;
	const dirs: Array<{ dir: string; name: string }> = [];
	for (const [dir, name] of dirMap.entries()) {
		if (name) dirs.push({ dir, name });
	}
	registeredSkillDirs = dirs.sort((a, b) => b.dir.length - a.dir.length);
	skillIndexInitialized = true;
	const nextSignature = JSON.stringify(
		entries
			.map((entry) => [entry.name?.trim() ?? "", entry.filePath, entry.baseDir ?? ""])
			.sort((a, b) => (a[0]! + "\0" + a[1]!).localeCompare(b[0]! + "\0" + b[1]!)),
	);
	if (nextSignature !== skillIndexSignature) {
		skillIndexSignature = nextSignature;
		skillIndexVersion++;
		bashSkillCache.clear();
		readSkillCache.clear();
		matchSkillBaseDirCache.clear();
	}
}

export function setRegisteredSkillsForTest(
	skills: Array<{ name: string; filePath: string; baseDir?: string }> | undefined,
): void {
	if (!skills) {
		skillIndexOverrideForTest = undefined;
		skillIndexInitialized = false;
		refreshSkillIndex();
		return;
	}
	skillIndexOverrideForTest = skills.map((s) => ({
		name: s.name,
		filePath: s.filePath,
		baseDir: s.baseDir ?? (basename(s.filePath) === "SKILL.md" ? dirname(s.filePath) : undefined),
	}));
	buildSkillIndexFromEntries(skillIndexOverrideForTest);
}

export function refreshSkillIndex(): void {
	if (skillIndexOverrideForTest) {
		buildSkillIndexFromEntries(skillIndexOverrideForTest);
		return;
	}
	const entries: RegisteredSkillEntry[] = [];
	const getCommands = (capturedPi as any)?.getCommands;
	if (typeof getCommands === "function") {
		try {
			const cmds = getCommands.call(capturedPi) as any[];
			if (Array.isArray(cmds)) {
				for (const cmd of cmds) {
					if (cmd?.source !== "skill") continue;
					const rawName = typeof cmd?.name === "string" ? cmd.name : "";
					const name = rawName.startsWith("skill:") ? rawName.slice("skill:".length).trim() : rawName.trim();
					const filePath = cmd?.sourceInfo?.path;
					if (!name || typeof filePath !== "string" || !filePath.trim()) continue;
					// `sourceInfo.baseDir` is pi's discovery root (e.g. `~/.agents`), not
					// the individual skill directory; only `SKILL.md` skills own `dirname(filePath)`.
					const baseDir = basename(filePath) === "SKILL.md" ? dirname(filePath) : undefined;
					entries.push({ name, filePath, baseDir });
				}
			}
		} catch {
			/* ignore when commands are not yet bound */
		}
	}
	buildSkillIndexFromEntries(entries);
}

function ensureSkillIndex(): void {
	if (!skillIndexInitialized) refreshSkillIndex();
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchFallbackSkillFile(absPath: string): string | undefined {
	const slash = toSlashPath(absPath);
	const homeSlash = toSlashPath(homedir()).replace(/\/+$/, "");
	const globalMatch = new RegExp(
		`^${escapeRegExp(homeSlash)}/(?:\\.agents|\\.config/agents|\\.pi/agent|\\.claude|\\.codex)/skills/([^/]+)/SKILL\\.md$`,
	).exec(slash);
	if (globalMatch?.[1]) return globalMatch[1];
	const projectMatch = /(?:^|\/)(?:\.agents|\.pi|\.claude)\/skills\/([^/]+)\/SKILL\.md$/.exec(slash);
	if (projectMatch?.[1]) return projectMatch[1];
	return undefined;
}

function matchSkillBaseDir(rawPath: string, cwd?: string): { skillName: string; relPath: string; baseDir: string } | undefined {
	ensureSkillIndex();
	const baseCwd = typeof cwd === "string" && cwd.trim() ? cwd : process.cwd();
	const cacheKey = `${skillIndexVersion}\0${baseCwd}\0${rawPath}`;
	if (matchSkillBaseDirCache.has(cacheKey)) return matchSkillBaseDirCache.get(cacheKey);
	const result = matchSkillBaseDirUncached(rawPath, cwd);
	return lruSet(matchSkillBaseDirCache, cacheKey, result);
}

function matchSkillBaseDirUncached(rawPath: string, cwd?: string): { skillName: string; relPath: string; baseDir: string } | undefined {
	const absPath = resolveToolPath(rawPath, cwd);
	if (!absPath) return undefined;
	const candidates = [absPath];
	const real = safeRealpath(absPath);
	if (real && real !== absPath) candidates.push(real);

	for (const candidate of candidates) {
		for (const entry of registeredSkillDirs) {
			if (candidate === entry.dir) {
				return { skillName: entry.name, relPath: "", baseDir: entry.dir };
			}
			const prefix = entry.dir.endsWith(sep) ? entry.dir : entry.dir + sep;
			if (candidate.startsWith(prefix)) {
				return {
					skillName: entry.name,
					relPath: toSlashPath(candidate.slice(prefix.length)),
					baseDir: entry.dir,
				};
			}
		}
	}

	const slash = toSlashPath(absPath);
	const homeSlash = toSlashPath(homedir()).replace(/\/+$/, "");
	const globalMatch = new RegExp(
		`^(${escapeRegExp(homeSlash)}/(?:\\.agents|\\.config/agents|\\.pi/agent|\\.claude|\\.codex)/skills/([^/]+))(?:/(.*))?$`,
	).exec(slash);
	if (globalMatch?.[2]) {
		return {
			skillName: globalMatch[2],
			relPath: globalMatch[3] ?? "",
			baseDir: globalMatch[1]!,
		};
	}
	const projectMatch = /^((?:.*\/)?(?:\.agents|\.pi|\.claude)\/skills\/([^/]+))(?:\/(.*))?$/.exec(slash);
	if (projectMatch?.[2]) {
		return {
			skillName: projectMatch[2],
			relPath: projectMatch[3] ?? "",
			baseDir: projectMatch[1]!,
		};
	}
	return undefined;
}

/**
 * Strictly identify `read` tool calls that load a skill's `SKILL.md` file.
 * Reading subdirectories (`references/`, `scripts/`), editing/writing, or
 * inspecting `SKILL.md` via bash returns `undefined`.
 */
export function readSkillNameFromArgs(args: any, cwd?: string): string | undefined {
	const rawPath = args?.path ?? args?.file_path;
	if (typeof rawPath !== "string") return undefined;
	ensureSkillIndex();
	const baseCwd = typeof cwd === "string" && cwd.trim() ? cwd : process.cwd();
	const cacheKey = `${skillIndexVersion}\0${baseCwd}\0${rawPath}`;
	if (readSkillCache.has(cacheKey)) return readSkillCache.get(cacheKey);
	const absPath = resolveToolPath(rawPath, cwd);
	let result: string | undefined;
	if (absPath && basename(absPath) === "SKILL.md") {
		const byExact = registeredSkillsByFile.get(absPath);
		if (byExact) {
			result = byExact;
		} else {
			const real = safeRealpath(absPath);
			const byReal = real ? registeredSkillsByFile.get(real) : undefined;
			result = byReal ?? matchFallbackSkillFile(absPath);
		}
	}
	return lruSet(readSkillCache, cacheKey, result);
}

export function readSkillNameOf(component: any): string | undefined {
	if (component?.toolName !== "read") return undefined;
	return readSkillNameFromArgs(component?.args, component?.cwd);
}

const READ_ONLY_SHELL_VERBS = new Set([
	"cat", "head", "tail", "sed", "awk", "rg", "grep", "egrep", "fgrep",
	"ls", "ll", "la", "dir", "find", "fd", "wc", "rm", "cp", "mv",
	"chmod", "chown", "stat", "file", "touch", "mkdir", "rmdir",
	"echo", "printf", "less", "more", "bat", "diff", "cmp", "git",
]);

const RUNNER_SHELL_VERBS = new Set([
	"bash", "sh", "zsh", "dash", "ksh",
	"pwsh", "pwsh.exe", "powershell", "powershell.exe",
	"python", "python3", "python.exe",
	"node", "bun", "deno", "tsx", "ts-node", "perl", "ruby",
]);

function stripShellQuotes(token: string): string {
	if (
		(token.startsWith('"') && token.endsWith('"') && token.length >= 2) ||
		(token.startsWith("'") && token.endsWith("'") && token.length >= 2)
	) {
		return token.slice(1, -1);
	}
	return token;
}

interface ShellSegment {
	text: string;
	start: number;
	end: number;
}

function splitShellSegments(command: string): ShellSegment[] {
	const segments: ShellSegment[] = [];
	let segStart = 0;
	let quote: "'" | '"' | null = null;
	let escaped = false;
	const pushSegment = (rawEnd: number) => {
		let s = segStart;
		let e = rawEnd;
		while (s < e && /\s/.test(command[s]!)) s++;
		while (e > s && /\s/.test(command[e - 1]!)) e--;
		if (e > s) segments.push({ text: command.slice(s, e), start: s, end: e });
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		const prev = i > 0 ? command[i - 1] : undefined;
		const next = command[i + 1];
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			pushSegment(i);
			i++;
			segStart = i + 1;
			continue;
		}
		if (ch === ";" || ch === "|") {
			pushSegment(i);
			segStart = i + 1;
			continue;
		}
		if (ch === "&" && next !== "&" && next !== ">" && prev !== ">" && prev !== "<") {
			pushSegment(i);
			segStart = i + 1;
			continue;
		}
	}
	pushSegment(command.length);
	return segments;
}

function tokenizeShellSegment(segment: string): Array<{ raw: string; value: string; start: number; end: number }> {
	const tokens: Array<{ raw: string; value: string; start: number; end: number }> = [];
	let i = 0;
	while (i < segment.length) {
		while (i < segment.length && /\s/.test(segment[i]!)) i++;
		if (i >= segment.length) break;
		const start = i;
		let quote: "'" | '"' | null = null;
		let escaped = false;
		while (i < segment.length) {
			const ch = segment[i]!;
			if (escaped) {
				escaped = false;
				i++;
				continue;
			}
			if (ch === "\\" && quote !== "'") {
				escaped = true;
				i++;
				continue;
			}
			if (quote) {
				if (ch === quote) quote = null;
				i++;
				continue;
			}
			if (ch === "'" || ch === '"') {
				quote = ch;
				i++;
				continue;
			}
			if (/\s/.test(ch)) break;
			i++;
		}
		const raw = segment.slice(start, i);
		tokens.push({ raw, value: stripShellQuotes(raw), start, end: i });
	}
	return tokens;
}

function isNonMdSkillScriptRelPath(relPath: string): boolean {
	if (!relPath) return false;
	const lower = relPath.toLowerCase();
	if (lower === "skill.md" || lower.endsWith(".md")) return false;
	return true;
}

function stripExt(name: string): string {
	return name.replace(/\.[^.]+$/, "");
}

function simplifyDirectSkillCommand(
	segment: string,
	tokenStart: number,
	tokenEnd: number,
	skillName: string,
	relPath: string,
	isRunnerPrefix: boolean,
): string {
	const before = segment.slice(0, tokenStart);
	const after = segment.slice(tokenEnd).trimStart();
	const scriptBase = basename(relPath);
	if (!isRunnerPrefix && stripExt(scriptBase).toLowerCase() === skillName.toLowerCase()) {
		if (!before.trim()) {
			return after || scriptBase;
		}
		return `${before}${scriptBase}${after ? ` ${after}` : ""}`.trim();
	}
	return `${before}${relPath}${after ? ` ${after}` : ""}`.trim();
}

export interface BashSkillScriptMatch {
	skillName: string;
	displayCommand: string;
}

/**
 * Identify `bash`/`powershell` invocations that execute a script or CLI located
 * inside a skill directory. Returns the skill name plus a compact display command
 * with redundant skill root paths trimmed.
 */
export function bashSkillScriptOf(command: unknown, cwd?: string): BashSkillScriptMatch | undefined {
	if (typeof command !== "string" || !command.trim()) return undefined;
	ensureSkillIndex();
	const baseCwd = typeof cwd === "string" && cwd.trim() ? cwd : process.cwd();
	const cacheKey = `${skillIndexVersion}\0${baseCwd}\0${command}`;
	if (bashSkillCache.has(cacheKey)) return bashSkillCache.get(cacheKey);
	return lruSet(bashSkillCache, cacheKey, computeBashSkillScriptOf(command, cwd));
}

function computeBashSkillScriptOf(command: string, cwd?: string): BashSkillScriptMatch | undefined {
	const flat = command.replace(/\r?\n/g, " ").trim();
	const segments = splitShellSegments(flat);
	if (segments.length === 0) return undefined;

	const varAliases = new Map<string, { skillName: string; relPath: string; baseDir: string }>();
	let currentCwd = typeof cwd === "string" && cwd.trim() ? cwd : process.cwd();
	let cdSkillMatch: { skillName: string; baseDir: string; segmentIndex: number } | undefined;

	const formatSkillDisplayCommand = (
		seg: string,
		tok: { start: number; end: number },
		match: { skillName: string; relPath: string },
		si: number,
		isRunnerPrefix: boolean,
	): BashSkillScriptMatch => {
		const sameLeadingCd =
			!!cdSkillMatch && cdSkillMatch.segmentIndex === 0 && cdSkillMatch.skillName === match.skillName;
		if (segments.length === 1 || (segments.length === 2 && sameLeadingCd && si === 1)) {
			return {
				skillName: match.skillName,
				displayCommand: simplifyDirectSkillCommand(
					seg,
					tok.start,
					tok.end,
					match.skillName,
					match.relPath,
					isRunnerPrefix,
				),
			};
		}
		if (sameLeadingCd && segments.length > 2 && segments[1]) {
			return {
				skillName: match.skillName,
				displayCommand: flat.slice(segments[1].start),
			};
		}
		return { skillName: match.skillName, displayCommand: flat };
	};

	for (let si = 0; si < segments.length; si++) {
		const seg = segments[si]!.text;
		const tokens = tokenizeShellSegment(seg);
		if (tokens.length === 0) continue;

		// Consume leading VAR=value assignments and optional `env` / `nohup` / `timeout` wrappers.
		let idx = 0;
		while (idx < tokens.length) {
			const val = tokens[idx]!.value;
			const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/.exec(val);
			if (assign) {
				const rhs = stripShellQuotes(assign[2]!);
				const matched = matchSkillBaseDir(rhs, currentCwd);
				if (matched && isNonMdSkillScriptRelPath(matched.relPath)) {
					varAliases.set(assign[1]!, matched);
				}
				idx++;
				continue;
			}
			if (val === "env" || val === "nohup") {
				idx++;
				continue;
			}
			if (val === "timeout") {
				idx++;
				while (idx < tokens.length && tokens[idx]!.value.startsWith("-")) {
					const flag = tokens[idx]!.value;
					idx++;
					if ((flag === "-k" || flag === "-s" || flag === "--kill-after" || flag === "--signal") && idx < tokens.length) {
						idx++;
					}
				}
				if (idx < tokens.length) idx++;
				continue;
			}
			break;
		}
		if (idx >= tokens.length) continue;

		const verbTok = tokens[idx]!;
		const verb = verbTok.value;
		const verbLower = basename(verb).toLowerCase();

		// Track `cd <dir>` across chained segments.
		if (verbLower === "cd" && idx + 1 < tokens.length) {
			const target = tokens[idx + 1]!.value;
			const cdMatch = matchSkillBaseDir(target, currentCwd);
			const nextDir = resolveToolPath(target, currentCwd);
			if (nextDir) currentCwd = nextDir;
			if (cdMatch) {
				cdSkillMatch = { skillName: cdMatch.skillName, baseDir: cdMatch.baseDir, segmentIndex: si };
			} else {
				cdSkillMatch = undefined;
			}
			continue;
		}

		// Pattern 2: invoking a variable alias like `$E search ...`
		const varInvoke = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(verb);
		if (varInvoke) {
			const alias = varAliases.get(varInvoke[1]!);
			if (alias) {
				if (segments.length === 1) {
					const rest = seg.slice(verbTok.end).trimStart();
					return { skillName: alias.skillName, displayCommand: rest || basename(alias.relPath) };
				}
				return { skillName: alias.skillName, displayCommand: flat };
			}
		}

		if (READ_ONLY_SHELL_VERBS.has(verbLower)) continue;

		// Pattern 1b & Pattern 3 (runner): `bash/python3/node/pwsh <script>`
		if (RUNNER_SHELL_VERBS.has(verbLower)) {
			let inlineCodeFlag = false;
			for (let ai = idx + 1; ai < tokens.length; ai++) {
				const argTok = tokens[ai]!;
				const arg = argTok.value;
				if (!arg || arg === "-") {
					if (arg === "-") inlineCodeFlag = true;
					break;
				}
				if (arg.startsWith("<") || arg.startsWith(">")) break;
				if (arg.startsWith("-")) {
					if (arg === "-c" || arg === "-e" || arg === "-m" || arg === "-Command") {
						inlineCodeFlag = true;
						break;
					}
					continue;
				}
				// First positional script argument.
				if (arg.toLowerCase().endsWith(".md")) break;
				const directArgMatch = matchSkillBaseDir(arg, currentCwd);
				if (directArgMatch && isNonMdSkillScriptRelPath(directArgMatch.relPath)) {
					return formatSkillDisplayCommand(seg, argTok, directArgMatch, si, true);
				}
				break;
			}
			if (inlineCodeFlag) continue;
			continue;
		}

		// Pattern 1a: direct executable path inside a skill dir (e.g. ~/.agents/skills/exa/exa search ..., ./run.sh)
		if (verb.includes("/") || verb.includes("\\")) {
			const directVerbMatch = matchSkillBaseDir(verb, currentCwd);
			if (directVerbMatch && isNonMdSkillScriptRelPath(directVerbMatch.relPath)) {
				return formatSkillDisplayCommand(seg, verbTok, directVerbMatch, si, false);
			}
		}
	}

	return undefined;
}

function memberSkillTag(member: any): string | undefined {
	const readSkill = readSkillNameOf(member);
	if (readSkill) return readSkill;
	const name = member?.toolName;
	if (name === "bash" || name === "powershell") {
		return bashSkillScriptOf(member?.args?.command, member?.cwd)?.skillName;
	}
	return undefined;
}

/**
 * Unique skill names invoked between the run members, in first-seen order.
 * Repeated invocations of the same skill (a re-read SKILL.md, the same
 * `<skill>` block emitted twice) count once. Skill rows are not tool rows
 * (they are not ToolExecutionComponents), so they never join a run as
 * members; they only add to its count.
 */
export function uniqueSkillNamesInRun(siblings: readonly any[], members: readonly any[]): string[] {
	if (members.length === 0) return [];
	// Bound the scan by the cached run range when available; fall back to
	// identity search for standalone callers (tests, skill render path).
	const cached = runCacheByApi.get(siblings as any);
	let first: number;
	let last: number;
	if (
		cached &&
		cached.length === siblings.length &&
		cached.members[0] === members[0] &&
		cached.members[cached.members.length - 1] === members[members.length - 1]
	) {
		first = cached.headIndex;
		last = cached.endIndex - 1;
	} else {
		first = siblings.indexOf(members[0]);
		last = siblings.indexOf(members[members.length - 1]);
	}
	if (first < 0 || last < 0) return [];
	const seen = new Set<string>();
	const names: string[] = [];
	for (let i = first; i <= last; i++) {
		const name = skillNameOf(siblings[i]);
		if (name && !seen.has(name)) {
			seen.add(name);
			names.push(name);
		}
	}
	return names;
}

export type ToolCategory = "commands" | "edits" | "writes" | "reads" | "skills" | "codemodes";

/** bash is the only tool renamed in the summary; every other tool keeps its real name. */
export function toolCategory(toolName: unknown): ToolCategory | string | undefined {
	switch (toolName) {
		case "bash":
		case "powershell":
			return "commands";
		case "edit":
			return "edits";
		case "write":
			return "writes";
		case "read":
			return "reads";
		case "skill":
			return "skills";
		case "codemode":
			return "codemodes";
		default:
			return typeof toolName === "string" && toolName.trim() ? toolName : undefined;
	}
}

export interface GroupCounts {
	commands: number;
	edits: number;
	writes: number;
	reads: number;
	codemodes: number;
	skills: number;
	thoughts: number;
	errors: number;
	partial: boolean;
	expanded: number;
	/** First-seen order of non-builtin tool names (excluding skills/thoughts), with invocation counts. */
	others: { name: string; count: number }[];
}

export function groupCounts(
	members: readonly any[],
	extras: { thoughts?: number; skills?: readonly string[] } = {},
): GroupCounts {
	const counts: GroupCounts = {
		commands: 0,
		edits: 0,
		writes: 0,
		reads: 0,
		codemodes: 0,
		// Skills are counted by unique skill, never by invocation: passing the
		// already-deduped names keeps every source (sibling rows, future
		// tool-shaped skill calls) on the same rule.
		skills: new Set(extras.skills ?? []).size,
		thoughts: extras.thoughts ?? 0,
		errors: 0,
		partial: false,
		expanded: 0,
		others: [],
	};
	const otherCounts = new Map<string, number>();
	const seenSkills = new Set<string>(extras.skills ?? []);
	for (const member of members) {
		const name = member?.toolName;
		const readSkill = readSkillNameOf(member);
		if (readSkill) {
			if (!seenSkills.has(readSkill)) {
				seenSkills.add(readSkill);
				counts.skills++;
			}
		} else {
			const category = toolCategory(name);
			if (category === "commands" || category === "edits" || category === "writes" || category === "reads" || category === "codemodes") {
				counts[category]++;
				if (category === "commands") {
					const bashSkill = bashSkillScriptOf(member?.args?.command, member?.cwd);
					if (bashSkill && !seenSkills.has(bashSkill.skillName)) {
						seenSkills.add(bashSkill.skillName);
						counts.skills++;
					}
				}
			} else if (category === "skills") {
				const key = skillNameOf(member) ?? name;
				if (key && !seenSkills.has(key)) {
					seenSkills.add(key);
					counts.skills++;
				}
			} else if (typeof category === "string") {
				// Count every invocation so the summary matches the rows the
				// expanded group renders. Distinct names keep first-seen order.
				otherCounts.set(category, (otherCounts.get(category) ?? 0) + 1);
			}
		}
		if (member?.result?.isError) counts.errors++;
		if (member?.isPartial === true || (member?.isPartial === undefined && member?.result == null)) {
			counts.partial = true;
		}
		if (member?.expanded) counts.expanded++;
	}
	counts.others = [...otherCounts].map(([name, count]) => ({ name, count }));
	return counts;
}

function categoryLabel(count: number, singular: string): string {
	return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

/** Plain (uncolored) summary text, e.g. `+ 2 commands, 1 thought, 5 reads`. */
export function formatGroupSummary(counts: GroupCounts, expanded: boolean, tick: number): string {
	const marker = expanded
		? "-"
		: counts.partial
			? SPINNER_FRAMES[Math.abs(tick) % SPINNER_FRAMES.length]
			: "+";
	const parts: string[] = [];
	if (counts.commands > 0) parts.push(categoryLabel(counts.commands, "command"));
	if (counts.edits > 0) parts.push(categoryLabel(counts.edits, "edit"));
	if (counts.writes > 0) parts.push(categoryLabel(counts.writes, "write"));
	if (counts.reads > 0) parts.push(categoryLabel(counts.reads, "read"));
	if (counts.codemodes > 0) parts.push(categoryLabel(counts.codemodes, "codemode"));
	for (const other of counts.others) parts.push(other.count === 1 ? other.name : `${other.count} ${other.name}`);
	if (counts.skills > 0) parts.push(categoryLabel(counts.skills, "skill"));
	if (counts.thoughts > 0) parts.push(categoryLabel(counts.thoughts, "thought"));
	return `${marker} ${parts.join(", ")}`;
}

/** Colored, width-padded summary line; the theme is captured from any renderer call. */
let capturedTheme: Theme | undefined;

function summaryLine(counts: GroupCounts, expanded: boolean, width: number, showExpandHint = false): string {
	const plain = formatGroupSummary(counts, expanded, groupSpinnerTick());
	let text = capturedTheme ? capturedTheme.fg("muted", plain) : plain;
	if (counts.errors > 0) {
		const suffix = `✗${counts.errors}`;
		text += capturedTheme ? ` ${capturedTheme.fg("error", suffix)}` : ` ${suffix}`;
	}
	if (!expanded && showExpandHint) {
		const hintPlain = "(Click or Ctrl+O to expand)";
		if (1 + visibleWidth(text) + 1 + hintPlain.length <= width) {
			text += capturedTheme ? ` ${capturedTheme.fg("dim", hintPlain)}` : ` ${hintPlain}`;
		}
	}
	const body = truncateToWidth(` ${text}`, Math.max(1, width), "");
	const fill = Math.max(0, width - visibleWidth(body));
	return body + " ".repeat(fill);
}

const ORIGINAL_RENDER = Symbol.for("tool-tui.original-render");
const PATCHED_RENDER = Symbol.for("tool-tui.patched-render");
const ORIGINAL_SET_EXPANDED = Symbol.for("tool-tui.original-set-expanded");
const PATCHED_SET_EXPANDED = Symbol.for("tool-tui.patched-set-expanded");
const ORIGINAL_HANDLE_MOUSE = Symbol.for("tool-tui.original-handle-mouse");

/**
 * The `ToolExecutionComponent` class this module imports is not necessarily
 * the one pi instantiates (extensions resolve their own copy of
 * pi-coding-agent, e.g. the extensions' node_modules vs pi's bundled copy).
 * Patching our copy's prototype would then have no effect. So: register the
 * wrappers in a process-global registry keyed by the class pi actually uses.
 * The host class is discovered lazily — the first tool row render() goes
 * through is proof of the real class — and the wrappers live there too.
 */
const REGISTRY = Symbol.for("tool-tui.registry");

interface ToolTuiRegistry {
	renderWrapper: (this: any, width: number) => readonly string[];
	setExpandedWrapper: (this: any, expanded: boolean) => void;
	handleMouseWrapper: (this: any, event: TuiMouseEvent) => TuiMouseEventResult | undefined;
	skillRenderWrapper: (this: any, width: number) => readonly string[];
	/** Classes already inspected for the wrapper (patched or chained). */
	seenProtos: WeakSet<object>;
}

function getRegistry(): ToolTuiRegistry {
	const g: any = globalThis as any;
	if (!g[REGISTRY]) {
		g[REGISTRY] = {
			renderWrapper: function (this: any, width: number) {
				return this.__toolTuiOriginalRender(width);
			},
			setExpandedWrapper: function (this: any, expanded: boolean) {
				this.__toolTuiOriginalSetExpanded(expanded);
			},
			handleMouseWrapper: function (this: any, event: TuiMouseEvent) {
				return this.__toolTuiOriginalHandleMouse?.(event);
			},
			skillRenderWrapper: function (this: any, width: number) {
				return this.__toolTuiOriginalSkillRender(width);
			},
			seenProtos: new WeakSet(),
		};
	}
	return g[REGISTRY] as ToolTuiRegistry;
}

/** The host-original render for a row's actual class, chaining through any foreign wrapper. */
function ensureRowPatched(component: any): boolean {
	if (!component || (typeof component !== "object" && typeof component !== "function")) return false;
	const proto = Object.getPrototypeOf(component);
	if (!proto || typeof proto.render !== "function") return false;
	const registry = getRegistry();
	if (registry.seenProtos.has(proto)) return true;
	registry.seenProtos.add(proto);

	if (proto.render === registry.renderWrapper) return true;

	// Foreign wrapper (older tool-tui, another extension): keep the true
	// original aside and chain ours on top of theirs.
	if (typeof proto[ORIGINAL_RENDER] !== "function") {
		proto[ORIGINAL_RENDER] = proto.render;
	}
	const below = proto[ORIGINAL_RENDER];
	proto.__toolTuiOriginalRender = below;
	proto.render = registry.renderWrapper;
	return true;
}

function ensureRowSetExpandedPatched(component: any): boolean {
	if (!component || (typeof component !== "object" && typeof component !== "function")) return false;
	const proto = Object.getPrototypeOf(component);
	if (!proto || typeof proto.setExpanded !== "function") return false;
	const registry = getRegistry();
	if (proto.setExpanded === registry.setExpandedWrapper) return true;

	if (typeof proto[ORIGINAL_SET_EXPANDED] !== "function") {
		proto[ORIGINAL_SET_EXPANDED] = proto.setExpanded;
	}
	proto.__toolTuiOriginalSetExpanded = proto[ORIGINAL_SET_EXPANDED];
	proto.setExpanded = registry.setExpandedWrapper;
	return true;
}

function ensureRowHandleMousePatched(component: any): boolean {
	if (!component || (typeof component !== "object" && typeof component !== "function")) return false;
	const proto = Object.getPrototypeOf(component);
	if (!proto || typeof proto.handleMouse !== "function") return false;
	const registry = getRegistry();
	if (proto.handleMouse === registry.handleMouseWrapper) return true;

	if (typeof proto[ORIGINAL_HANDLE_MOUSE] !== "function") {
		proto[ORIGINAL_HANDLE_MOUSE] = proto.handleMouse;
	}
	proto.__toolTuiOriginalHandleMouse = proto[ORIGINAL_HANDLE_MOUSE];
	proto.handleMouse = registry.handleMouseWrapper;
	return true;
}

/**
 * Group rendering, patched onto ToolExecutionComponent:
 * - a run whose thinking runs + tool rows total 2+ collapses to one summary
 *   line on its first row (the other rows render nothing); thinking counts
 *   toward the threshold, so a single tool with reasoning folds too;
 * - groups never expand inline; the transcript holds one summary line and
 *   clicking it opens a scrollable overlay with the run's thinking + tool
 *   calls in chronological (sibling) order, tool rows drawn by pi's own
 *   native renderer;
 * - a lone tool row (no thinking runs) keeps pi's one-line rendering / preview.
 * The summary is computed fresh in render() from sibling structure only, so
 * counts track streaming rows and resume rebuilds need no extra state.
 * Wrappers are replaced on /reload so a fixed version needs no restart.
 *
 * Ctrl+O is left to pi: `getToolsExpanded()` true means the raw native
 * transcript (grouping bypassed, thinking left exactly as pi draws it);
 * turning it off returns every run to its one summary line.
 */
/**
 * Steady-frame cache for grouped rendering. pi-tui's Container compares
 * child line arrays by value to skip copies; allocating fresh arrays (and a
 * fresh summary string per 100ms tick) every frame defeats that, so a long
 * transcript re-copies every line on every frame (measured 20x over the
 * native renderer). The cache is keyed by the run head plus a signature of
 * the parts that affect the summary; hits return the identical array
 * instance, restoring the container fast path.
 */
interface GroupRenderCache {
	signature: string;
	lines: readonly string[];
}

const groupRenderCache = new WeakMap<object, GroupRenderCache>();
const GROUP_CACHE_MAX = 512;
let groupCacheClock = 0;

/**
 * Numeric signature: width, thoughts, joined skills, and a per-member
 * state hash. Replaces string concatenation, which dominated steady-frame
 * cost for large groups (500x10: ~16ms/frame of pure string building).
 */
function groupSignature(members: readonly any[], thoughts: number, skills: readonly string[], width: number): string {
	// Memoized on the head: groupedRender asks once per member per frame,
	// but the value only depends on (members, thoughts, skills, width).
	// Key is stored on the head itself; any mismatch recomputes.
	const head: any = members[0];
	// Member states are part of the key: a member finishing (partial -> done)
	// or resolving a skill tag while streaming args must invalidate.
	let stateHash = 0;
	for (const m of members) {
		const skillTag = memberSkillTag(m) ?? "";
		let sh = (m?.isPartial ? 1 : 0) | (m?.expanded ? 2 : 0) | (m?.result?.isError ? 4 : 0);
		for (let i = 0; i < skillTag.length; i++) sh = (Math.imul(sh, 31) + skillTag.charCodeAt(i)) >>> 0;
		stateHash = (Math.imul(stateHash, 31) + sh) >>> 0;
	}
	const memoKey = `${members.length}|${thoughts}|${skills.join(",")}|${width}|${stateHash}`;
	if (head && head.__toolTuiSigKey === memoKey) return head.__toolTuiSigValue;
	let h = (width * 131 + thoughts * 17 + skills.length * 31) >>> 0;
	for (const s of skills) {
		for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) + s.charCodeAt(i)) >>> 0;
	}
	for (const m of members) {
		let code = (m?.isPartial ? 1 : 0) | (m?.expanded ? 2 : 0) | (m?.result?.isError ? 4 : 0);
		const name = m?.toolName ?? "";
		for (let i = 0; i < name.length; i++) code = (code * 31 + name.charCodeAt(i)) | 0;
		const skillTag = memberSkillTag(m) ?? "";
		for (let i = 0; i < skillTag.length; i++) code = (code * 31 + skillTag.charCodeAt(i)) | 0;
		h = (Math.imul(h, 2654435761) ^ code) >>> 0;
	}
	const sig = `${h}:${members.length}`;
	if (head) {
		head.__toolTuiSigKey = memoKey;
		head.__toolTuiSigValue = sig;
	}
	return sig;
}

const EMPTY_DETAIL_STATE: GroupDetailState = {
	expandedTools: new Set<any>(),
	collapsedThoughts: new Set<string>(),
	expandedSkills: new Set<any>(),
};

function findActiveRunningGroup(): { run: RunInfo; siblings: readonly any[]; head: any } | undefined {
	const parent = knownParents[0];
	const children = parent?.children;
	if (!Array.isArray(children) || children.length === 0) return undefined;
	const seenHeads = new Set<any>();
	for (let i = children.length - 1; i >= 0; i--) {
		const child = children[i];
		if (!isToolTuiRow(child)) continue;
		const run = runAround(children, i);
		const head = run.members[0];
		if (!head || seenHeads.has(head)) continue;
		seenHeads.add(head);
		if (!isGroupRun(run)) continue;
		if (isRunLive(run, children)) return { run, siblings: children, head };
	}
	return undefined;
}

type LiveDrawerEntry =
	| { kind: "line"; text: string }
	| { kind: "thinking"; nonEmpty: string[]; isStreaming: boolean };

function formatCollapsedThinkingLine(
	firstLine: string,
	theme: Theme | undefined,
	innerWidth: number,
): string {
	return truncateToWidth(
		`${themeFg(theme, "muted", "▸ thinking:")} ${themeItalic(theme, themeFg(theme, "muted", firstLine))}`,
		innerWidth,
		"",
	);
}

function formatExpandedThinkingLines(
	wrappedTail: readonly string[],
	theme: Theme | undefined,
): string[] {
	const out: string[] = [];
	for (let i = 0; i < wrappedTail.length; i++) {
		const prefix = i === 0 ? `${themeFg(theme, "muted", "◆")} ` : "  ";
		out.push(`${prefix}${themeItalic(theme, themeFg(theme, "thinkingText", wrappedTail[i]!))}`);
	}
	return out;
}

/**
 * Wrap only the tail of a thinking block needed to fill `maxLines` visual rows,
 * walking backwards across non-empty lines so long reasoning traces stay O(maxLines).
 */
function wrapLiveThinkingTail(
	nonEmpty: readonly string[],
	contentWidth: number,
	maxLines: number,
): string[] {
	const limit = Math.max(1, maxLines);
	const chunksRev: string[][] = [];
	let collected = 0;
	for (let i = nonEmpty.length - 1; i >= 0 && collected < limit; i--) {
		const line = nonEmpty[i]!;
		const remaining = limit - collected;
		const maxChars = Math.max(256, remaining * contentWidth * 4);
		const chunk = line.length > maxChars ? line.slice(-maxChars) : line;
		const wrapped = wrapTextWithAnsi(chunk, contentWidth);
		if (wrapped.length === 0) continue;
		chunksRev.push(wrapped);
		collected += wrapped.length;
	}
	const combined: string[] = [];
	for (let i = chunksRev.length - 1; i >= 0; i--) {
		for (const line of chunksRev[i]!) combined.push(line);
	}
	return combined.length > limit ? combined.slice(-limit) : combined;
}

/**
 * Build chronological live-stream lines for an active running group, capped at
 * `maxLines` (rolling newest tail) and framed with a quiet left rail `│`.
 *
 * The latest thinking block expands to fill the available drawer height —
 * keeping at most 1 preceding row above it once thinking grows past `maxLines - 1`
 * (or all `maxLines` when no preceding row exists). After thinking ends,
 * subsequent tool calls displace its lines one by one from the bottom up until
 * only a single row remains, at which point it folds to `▸ thinking: ...`.
 */
export function buildLiveDrawerLines(
	run: RunInfo,
	siblings: readonly any[],
	theme: Theme | undefined,
	width: number,
	maxLines: number,
): string[] {
	const safeWidth = Math.max(20, width);
	const innerWidth = Math.max(16, safeWidth - 3);
	const contentWidth = Math.max(10, innerWidth - 2);
	const items = [...run.assistants, ...run.members]
		.map((c) => ({ c, i: siblings.indexOf(c) }))
		.filter((x) => x.i >= 0)
		.sort((a, b) => a.i - b.i)
		.map((x) => x.c);

	const entries: LiveDrawerEntry[] = [];
	for (const item of items) {
		if (isToolTuiRow(item)) {
			const lines = renderToolItemLines(item, false, innerWidth);
			for (const line of lines) {
				if (isTerminalImageLine(line)) continue;
				const stripped = line.replace(/\s+$/, "");
				const compact = stripped.startsWith(" ") ? stripped.slice(1) : stripped;
				if (compact) entries.push({ kind: "line", text: compact });
			}
		} else if (isSkillInvocation(item)) {
			const name = skillNameOf(item);
			if (name) {
				entries.push({
					kind: "line",
					text: `${themeFg(theme, "success", "✓")} ${themeFg(theme, "accent", themeBold(theme, `skills:${name}`))}`,
				});
			}
		} else {
			const content = item?.lastMessage?.content;
			if (!Array.isArray(content)) continue;
			const assistantStreaming = item?.isStreaming === true || item?.isPartial === true;
			let lastThinkingIdx = -1;
			let hasLaterNonThinking = false;
			for (let bi = 0; bi < content.length; bi++) {
				const b = content[bi];
				if (b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
					lastThinkingIdx = bi;
					hasLaterNonThinking = false;
				} else if (lastThinkingIdx >= 0 && (b?.type === "toolCall" || (b?.type === "text" && b.text?.trim()))) {
					hasLaterNonThinking = true;
				}
			}
			for (let bi = 0; bi < content.length; bi++) {
				const b = content[bi];
				if (b?.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
					const nonEmpty = b.thinking
						.trim()
						.split("\n")
						.map((line: string) => line.trim())
						.filter((line: string) => line.length > 0);
					if (nonEmpty.length === 0) continue;
					const isStreaming = assistantStreaming && bi === lastThinkingIdx && !hasLaterNonThinking;
					entries.push({ kind: "thinking", nonEmpty, isStreaming });
				}
			}
		}
	}

	const cap = Math.max(1, maxLines);
	let lastThinkingEntryIdx = -1;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i]!.kind === "thinking") {
			lastThinkingEntryIdx = i;
			break;
		}
	}

	let tail: string[];
	if (lastThinkingEntryIdx < 0) {
		const rawLines = entries.map((e) => (e as { kind: "line"; text: string }).text);
		tail = rawLines.length > cap ? rawLines.slice(-cap) : rawLines;
	} else {
		const priorLines: string[] = [];
		for (let i = 0; i < lastThinkingEntryIdx; i++) {
			const e = entries[i]!;
			if (e.kind === "line") {
				priorLines.push(e.text);
			} else {
				priorLines.push(formatCollapsedThinkingLine(e.nonEmpty[0]!, theme, innerWidth));
			}
		}
		const afterLines: string[] = [];
		for (let i = lastThinkingEntryIdx + 1; i < entries.length; i++) {
			const e = entries[i]!;
			if (e.kind === "line") afterLines.push(e.text);
		}
		if (afterLines.length >= cap) {
			tail = afterLines.slice(-cap);
		} else {
			const lastThinking = entries[lastThinkingEntryIdx] as Extract<LiveDrawerEntry, { kind: "thinking" }>;
			const isActivelyStreaming = lastThinking.isStreaming && afterLines.length === 0;
			const spaceBeforeAfter = cap - afterLines.length;
			const reservePrior = priorLines.length > 0 && cap > 1 ? 1 : 0;
			const maxThinkingBudget = Math.min(spaceBeforeAfter, Math.max(1, cap - reservePrior));
			const wrapped = wrapLiveThinkingTail(lastThinking.nonEmpty, contentWidth, maxThinkingBudget);
			const thinkingLines =
				!isActivelyStreaming && wrapped.length <= 1
					? [formatCollapsedThinkingLine(lastThinking.nonEmpty[0]!, theme, innerWidth)]
					: formatExpandedThinkingLines(wrapped, theme);
			const priorSlots = Math.max(0, spaceBeforeAfter - thinkingLines.length);
			const visiblePrior = priorSlots > 0 ? priorLines.slice(-priorSlots) : [];
			tail = [...visiblePrior, ...thinkingLines, ...afterLines];
		}
	}

	const rail = themeFg(theme, "borderMuted", "│");
	return tail.map((line) => {
		const framed = truncateToWidth(` ${rail} ${line}`, safeWidth, "");
		const fill = Math.max(0, safeWidth - visibleWidth(framed));
		return framed + " ".repeat(fill);
	});
}

function syncLiveWidget(): void {
	const cfg = loadToolLiveConfig();
	const ctx = capturedCtx;
	const active =
		cfg.liveMode === "widget" && !toolsExpandedGlobally() && !groupPanelOpen
			? findActiveRunningGroup()
			: undefined;
	const canMount = Boolean(active && ctx?.hasUI && typeof ctx.ui?.setWidget === "function");

	if (!canMount) {
		if (liveWidgetMounted) {
			try {
				liveWidgetCtx?.ui?.setWidget?.(LIVE_WIDGET_KEY, undefined);
			} catch {
				/* ignore */
			}
			liveWidgetMounted = false;
			liveWidgetCtx = undefined;
		}
		return;
	}

	if (liveWidgetMounted && liveWidgetCtx === ctx) return;
	if (liveWidgetMounted && liveWidgetCtx && liveWidgetCtx !== ctx) {
		try {
			liveWidgetCtx.ui?.setWidget?.(LIVE_WIDGET_KEY, undefined);
		} catch {
			/* ignore */
		}
		liveWidgetMounted = false;
		liveWidgetCtx = undefined;
	}

	try {
		ctx!.ui!.setWidget!(
			LIVE_WIDGET_KEY,
			(_tui: any, theme: Theme) => ({
				invalidate() {},
				render(width: number): string[] {
					const current = findActiveRunningGroup();
					if (!current) return [];
					const thoughts = current.run.assistants.reduce((sum, a) => sum + countThinkingRuns(a), 0);
					const skills = uniqueSkillNamesInRun(current.siblings, current.run.members);
					const counts = groupCounts(current.run.members, { thoughts, skills });
					counts.partial = true;
					const header = summaryLine(counts, false, width, false);
					const drawer = buildLiveDrawerLines(
						current.run,
						current.siblings,
						theme,
						width,
						loadToolLiveConfig().liveMaxLines,
					);
					return [header, ...drawer];
				},
			}),
			{ placement: "aboveEditor" },
		);
		liveWidgetMounted = true;
		liveWidgetCtx = ctx;
	} catch {
		liveWidgetMounted = false;
		liveWidgetCtx = undefined;
	}
}

/**
 * Live-summary ticker: while any member of the group is still running,
 * the head re-renders every 100ms so the spinner frame advances and the
 * counts track newly appended commands. Without a ticker nothing would
 * invalidate the head — collapsed members render [] and never tick their
 * own spinners — so the summary froze on `+` with stale counts.
 */
export const liveGroupTickers = new WeakMap<object, ReturnType<typeof setInterval>>();

/**
 * Shared spinner clock, aligned with pi's Loader (80ms frames). The
 * "Working for" row and group summaries advance on the same cadence
 * instead of independent 100ms timers drifting apart.
 */
export const GROUP_SPINNER_INTERVAL_MS = 80;
export function groupSpinnerTick(now: number = Date.now()): number {
	return Math.floor(now / GROUP_SPINNER_INTERVAL_MS);
}

function stopGroupTicker(head: any): void {
	activeLiveHeads.delete(head);
	const timer = liveGroupTickers.get(head);
	if (timer) {
		clearInterval(timer);
		liveGroupTickers.delete(head);
	}
}

function ensureGroupTicker(head: any): void {
	if (head) activeLiveHeads.add(head);
	if (!head || liveGroupTickers.has(head)) return;
	let lastTick = -1;
	const timer = setInterval(() => {
		try {
			const tick = groupSpinnerTick();
			if (tick === lastTick) return;
			lastTick = tick;
			head.invalidate?.();
			head.ui?.requestRender?.();
		} catch {
			stopGroupTicker(head);
		}
	}, GROUP_SPINNER_INTERVAL_MS);
	liveGroupTickers.set(head, timer);
}

function invalidateLiveGroups(): void {
	for (const head of [...activeLiveHeads]) {
		groupRenderCache.delete(head);
		try {
			head.invalidate?.();
		} catch {
			/* ignore */
		}
		try {
			head.ui?.requestRender?.();
		} catch {
			/* ignore */
		}
	}
}

/** Drop cache entries that can no longer be hit (bounded, approximate LRU). */
function pruneGroupCache(): void {
	groupCacheClock++;
	if (groupCacheClock > GROUP_CACHE_MAX) {
		// WeakMap has no iteration; clearing bounds memory on long sessions
		// at the cost of one recompute per live group. Steady frames refill.
		(groupRenderCache as any).clear?.();
		groupCacheClock = 0;
	}
}

function groupedRender(this: any, width: number): readonly string[] {
	const originalRender = this.__toolTuiOriginalRender;
	if (typeof originalRender !== "function") return [];
	if (!isToolTuiRow(this)) return originalRender.call(this, width);

	const parent = parentOf(this);
	const siblings = parent?.children;
	const index = Array.isArray(siblings) ? siblings.indexOf(this) : -1;
	if (index < 0) return originalRender.call(this, width);

	const run = runAround(siblings, index);
	const thoughts = run.assistants.reduce((sum, a) => sum + countThinkingRuns(a), 0);

	// Ctrl+O raw mode: exactly pi's native rows, no grouping, no summary.
	if (toolsExpandedGlobally()) return originalRender.call(this, width);

	// A single tool with no reasoning keeps pi's one-line native row,
	// suppressing inline image output while collapsed so images only render on expand.
	if (run.members.length === 1 && thoughts === 0) {
		stopGroupTicker(this);
		const rawLines = this.expanded
			? (originalRender.call(this, width) as readonly string[])
			: renderToolWithoutImages(this, width);
		const lines = this.expanded ? [...rawLines] : rawLines.filter((line) => !isTerminalImageLine(line));
		if (lines.length === 0 || lines[0] === "") return lines;
		lines.unshift("");
		return lines;
	}

	// Groups never expand inline: the transcript holds one summary line and
	// clicking it opens the chronological detail overlay. Non-head members
	// render nothing; the head carries the summary and the click region.
	if (run.index !== 0) return [];
	const head = run.members[0];
	const silenced = silenceGroupedThinking(run.assistants);
	if (silenced > 0) this.ui?.requestRender?.();
	renderToolWithoutImages(this, width);

	const liveRunning = isRunLive(run, siblings);
	if (liveRunning) ensureGroupTicker(head);
	else stopGroupTicker(head);
	syncLiveWidget();

	const liveConfig = loadToolLiveConfig();
	const showInlineLive = liveRunning && liveConfig.liveMode === "inline";
	const showExpandHint = isShortcutTargetHead(siblings, run, index, liveRunning);
	const skills = uniqueSkillNamesInRun(siblings, run.members);
	const liveSig = showInlineLive ? `|${runContentSignature(run, siblings, EMPTY_DETAIL_STATE)}|${liveConfig.liveMaxLines}` : "";
	const tick = liveRunning ? groupSpinnerTick() : 0;
	const signature =
		groupSignature(run.members, thoughts, skills, width) +
		`|${liveRunning ? 1 : 0}|${tick}|${showExpandHint ? 1 : 0}|${liveConfig.liveMode}|${liveConfigVersion}${liveSig}`;
	const cached = groupRenderCache.get(head);
	if (cached && cached.signature === signature) {
		this.selfRenderHeight = cached.lines.length - 1;
		return cached.lines;
	}
	const counts = groupCounts(run.members, { thoughts, skills });
	if (liveRunning) counts.partial = true;
	const drawerLines = showInlineLive
		? buildLiveDrawerLines(run, siblings, capturedTheme, width, liveConfig.liveMaxLines)
		: [];
	const lines = ["", summaryLine(counts, false, width, showExpandHint), ...drawerLines] as readonly string[];
	groupRenderCache.set(head, { signature, lines });
	pruneGroupCache();
	this.selfRenderHeight = lines.length - 1;
	return lines;
}


function sameLineArray(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function groupedSetExpanded(this: any, expanded: boolean): void {
	const original = this.__toolTuiOriginalSetExpanded;
	if (!isToolTuiRow(this)) {
		if (typeof original === "function") original.call(this, expanded);
		return;
	}
	const parent = parentOf(this);
	const siblings = parent?.children;
	if (!Array.isArray(siblings)) {
		if (typeof original === "function") original.call(this, expanded);
		return;
	}
	const index = siblings.indexOf(this);
	if (index < 0) {
		if (typeof original === "function") original.call(this, expanded);
		return;
	}
	const run = runAround(siblings, index);
	const members = run.members;
	const head = members[0];
	const thoughts = run.assistants.reduce((sum, a) => sum + countThinkingRuns(a), 0);
	const isGroup = !(members.length === 1 && thoughts === 0);

	// Ctrl+O global expansion/collapse: pi's raw native rows. Restore the
	// native thinking label and let every row take pi's own expanded state.
	if (toolsExpandedGlobally()) {
		const restored = restoreGroupedThinking(run.assistants);
		if (restored > 0) this.ui?.requestRender?.();
		if (typeof original === "function") original.call(this, expanded);
		return;
	}
	if (!isGroup) {
		if (typeof original === "function") original.call(this, expanded);
		return;
	}
	if (!expanded) {
		// Global collapse (Ctrl+O off): hide the thinking rows again so the
		// transcript returns to one summary line per run.
		const silenced = silenceGroupedThinking(run.assistants);
		if (silenced > 0) this.ui?.requestRender?.();
		if (typeof original === "function") original.call(this, expanded);
		return;
	}
	// A click on the collapsed summary opens the chronological detail page.
	if (this === head) openGroupPanel(run, siblings, this);
}

function groupedHandleMouse(this: any, event: TuiMouseEvent): TuiMouseEventResult | undefined {
	const original = this.__toolTuiOriginalHandleMouse;
	if (
		isToolTuiRow(this) &&
		!toolsExpandedGlobally() &&
		event.type === "click" &&
		event.button === "left" &&
		event.y >= 1
	) {
		const parent = parentOf(this);
		const siblings = parent?.children;
		const index = Array.isArray(siblings) ? siblings.indexOf(this) : -1;
		if (index >= 0) {
			const run = runAround(siblings, index);
			const thoughts = run.assistants.reduce((sum, a) => sum + countThinkingRuns(a), 0);
			const isGroup = !(run.members.length === 1 && thoughts === 0);
			if (isGroup && run.index === 0) {
				openGroupPanel(run, siblings, this);
				return { handled: true };
			}
		}
	}
	return typeof original === "function" ? original.call(this, event) : undefined;
}


/**
 * Skill rows inside a collapsed group render nothing (the summary already
 * counts them); outside a group, or once the group is expanded, they render
 * normally in place. Discovery mirrors the tool rows: first real render
 * proves the class, then its prototype is patched once.
 */
function groupedSkillRender(this: any, width: number): readonly string[] {
	const original = this.__toolTuiOriginalSkillRender;
	if (typeof original !== "function") return [];
	if (!isSkillInvocation(this)) return original.call(this, width);
	if (toolsExpandedGlobally()) return original.call(this, width);
	const parent = parentOf(this);
	const siblings = parent?.children;
	if (!Array.isArray(siblings)) return original.call(this, width);
	const index = siblings.indexOf(this);
	if (index < 0) return original.call(this, width);

	let before: any;
	let after: any;
	for (let i = index - 1; i >= 0; i--) {
		if (isToolTuiRow(siblings[i])) {
			before = siblings[i];
			break;
		}
		if (!isSkippableEmptyAssistant(siblings[i]) && !isSkillInvocation(siblings[i])) break;
	}
	for (let i = index + 1; i < siblings.length; i++) {
		if (isToolTuiRow(siblings[i])) {
			after = siblings[i];
			break;
		}
		if (!isSkippableEmptyAssistant(siblings[i]) && !isSkillInvocation(siblings[i])) break;
	}
	if (!before || !after) return original.call(this, width);
	const run = runAround(siblings, siblings.indexOf(before));
	const thoughts = run.assistants.reduce((sum, a) => sum + countThinkingRuns(a), 0);
	const isGroup = !(run.members.length === 1 && thoughts === 0);
	return isGroup ? [] : original.call(this, width);
}


function installGroupPatch(): void {
	// Register the wrappers globally and patch whichever class pi uses.
	// The host class is patched lazily on first encounter (see
	// ensureRowPatched) because it may differ from our imported copy.
	const registry = getRegistry();
	registry.renderWrapper = groupedRender;
	registry.setExpandedWrapper = groupedSetExpanded;
	registry.handleMouseWrapper = groupedHandleMouse;
	registry.skillRenderWrapper = groupedSkillRender;
	registry.seenProtos = new WeakSet();

	// Also patch our own imported copy immediately: tests and hosts that
	// instantiate it directly (unit tests, /reload before any row exists)
	// then behave the same. Idempotent via the Symbol.for slots.
	const proto = ToolExecutionComponent.prototype as any;
	if (typeof proto.render === "function" && proto.render !== registry.renderWrapper) {
		if (typeof proto[ORIGINAL_RENDER] !== "function") {
			proto[ORIGINAL_RENDER] = proto.render;
		}
		proto.__toolTuiOriginalRender = proto[ORIGINAL_RENDER];
		proto.render = registry.renderWrapper;
		registry.seenProtos.add(proto);
	}
	if (typeof proto.setExpanded === "function" && proto.setExpanded !== registry.setExpandedWrapper) {
		if (typeof proto[ORIGINAL_SET_EXPANDED] !== "function") {
			proto[ORIGINAL_SET_EXPANDED] = proto.setExpanded;
		}
		proto.__toolTuiOriginalSetExpanded = proto[ORIGINAL_SET_EXPANDED];
		proto.setExpanded = registry.setExpandedWrapper;
	}
	if (typeof proto.handleMouse === "function" && proto.handleMouse !== registry.handleMouseWrapper) {
		if (typeof proto[ORIGINAL_HANDLE_MOUSE] !== "function") {
			proto[ORIGINAL_HANDLE_MOUSE] = proto.handleMouse;
		}
		proto.__toolTuiOriginalHandleMouse = proto[ORIGINAL_HANDLE_MOUSE];
		proto.handleMouse = registry.handleMouseWrapper;
	}

	// Same for the imported skill component (host copy patched lazily).
	const skillProto = (SkillInvocationMessageComponent as any)?.prototype;
	if (skillProto && typeof skillProto.render === "function") {
		const slot = Symbol.for("tool-tui.original-skill-render");
		if (typeof skillProto[slot] !== "function") {
			skillProto[slot] = skillProto.render;
		}
		skillProto.__toolTuiOriginalSkillRender = skillProto[slot];
		skillProto.render = registry.skillRenderWrapper;
	}
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Single-line text that truncates hard at the row edge and never wraps.
 * No trailing ellipsis: the row is already obviously clipped, and the marker
 * only eats a column without adding information.
 */
class OneLine implements Component {
	private readonly text: string;
	private readonly keepEnd: string;
	private readonly paddingX: number;

	constructor(text: string, keepEnd = "", paddingX = 1) {
		this.text = text;
		this.keepEnd = keepEnd;
		this.paddingX = paddingX;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const available = Math.max(1, width - this.paddingX * 2);
		const suffix = this.keepEnd
			? truncateToWidth(this.keepEnd, Math.max(0, available - 1), "")
			: "";
		const bodyWidth = Math.max(1, available - visibleWidth(suffix));
		const firstLine = this.text.split("\n")[0] ?? "";
		const body = truncateToWidth(firstLine, bodyWidth, "");
		const pad = " ".repeat(this.paddingX);
		const withPadding = pad + body + suffix + pad;
		const fill = Math.max(0, width - visibleWidth(withPadding));
		return [withPadding + " ".repeat(fill)];
	}
}

interface ToolTuiState {
	// read
	lines?: number;
	end?: number;
	image?: boolean;

	// write/edit
	added?: number;
	removed?: number;
	fromResult?: boolean;

	// waiting spinner
	spinner?: ReturnType<typeof setInterval>;
	spinnerFrame?: number;

	// expanded view, delegated to the host renderers (full command and full output)
	hostCall?: Component;
	hostCallBox?: Box;
	hostResult?: Component;
	hostResultBox?: Box;
	/** The host shell renderers keep their 1s elapsed-time clock in this field. */
	interval?: ReturnType<typeof setInterval>;
	/** Group stage synced by groupedRender: false=closed, true=preview (members still expanded=false). */
	groupPreview?: boolean;

	// codemode
	callsCount?: number;

	// errors
	error?: string;
	exitCode?: number | null;
	timeout?: number;
}

interface ToolResultLike {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: any;
	isError?: boolean;
}

interface RenderContextLike {
	args: any;
	state: ToolTuiState;
	cwd: string;
	isPartial: boolean;
	isError: boolean;
	invalidate: () => void;
}

function resultText(result: ToolResultLike): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

function firstLine(text: string, max = 100): string {
	const line = text.trim().split("\n")[0]?.trim() ?? "";
	return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

function asNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function shortenHome(value: string): string {
	const home = homedir();
	if (value === home) return "~";
	if (value.startsWith(home + sep)) return `~${value.slice(home.length)}`;
	return value;
}

function displayPath(value: unknown, cwd: string): string {
	if (typeof value !== "string" || value.length === 0) return "...";
	if (!isAbsolute(value)) return value.startsWith(".") ? value : `./${value}`;
	const rel = relative(cwd, value);
	if (!rel) return ".";
	if (!rel.startsWith("..")) return rel.startsWith(".") ? rel : `./${rel}`;
	return shortenHome(value);
}

/** Spinners that are currently ticking; cleared wholesale when the session ends. */
const liveSpinners = new Set<ToolTuiState>();

function stopSpinner(state: ToolTuiState): void {
	if (state.spinner) {
		clearInterval(state.spinner);
		state.spinner = undefined;
	}
	liveSpinners.delete(state);
}

/** Rows whose host renderer keeps an elapsed-time interval alive. */
const liveHostTimers = new Set<ToolTuiState>();

function stopHostTimer(state: ToolTuiState): void {
	if (state.interval) {
		clearInterval(state.interval);
		state.interval = undefined;
	}
	liveHostTimers.delete(state);
}

function statusIcon(ctx: RenderContextLike, theme: Theme): string {
	capturedTheme = theme;
	if (ctx.isError) {
		stopSpinner(ctx.state);
		return theme.fg("error", "✗");
	}
	if (ctx.isPartial) {
		if (!ctx.state.spinner) {
			ctx.state.spinnerFrame = 0;
			liveSpinners.add(ctx.state);
			ctx.state.spinner = setInterval(() => {
				ctx.state.spinnerFrame = groupSpinnerTick() % SPINNER_FRAMES.length;
				try {
					ctx.invalidate();
				} catch {
					// The row was torn down under us (session replaced mid-call); stop ticking
					// instead of throwing out of a timer.
					stopSpinner(ctx.state);
				}
			}, GROUP_SPINNER_INTERVAL_MS);
		}
		return theme.fg("warning", SPINNER_FRAMES[groupSpinnerTick() % SPINNER_FRAMES.length]);
	}
	stopSpinner(ctx.state);
	return theme.fg("success", "✓");
}

function labelText(text: string, theme: Theme, ctx: RenderContextLike): string {
	const color = ctx.isError ? "error" : ctx.isPartial ? "warning" : "success";
	return theme.fg(color, theme.bold(text));
}

function countLines(value: unknown): number {
	if (typeof value !== "string" || value.length === 0) return 0;
	const text = value.endsWith("\n") ? value.slice(0, -1) : value;
	return text.length === 0 ? 0 : text.split("\n").length;
}

function readInfo(result: ToolResultLike): { lines: number; image: boolean } {
	const image = result.content.some((block) => block.type === "image");
	let text = resultText(result);
	// Strip the continuation/truncation footer the read tool appends.
	text = text.replace(/\n\n\[(?:Showing lines |\d+ more lines in file)[\s\S]*$/, "");
	const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
	return { lines: normalized.length === 0 ? 0 : normalized.split("\n").length, image };
}

function diffStats(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) added++;
		else if (line.startsWith("-") && !line.startsWith("---")) removed++;
	}
	return { added, removed };
}

function editArgsStats(args: any): { added: number; removed: number } {
	const edits = Array.isArray(args?.edits)
		? args.edits
		: args?.oldText !== undefined || args?.newText !== undefined
			? [{ oldText: args.oldText, newText: args.newText }]
			: [];
	let added = 0;
	let removed = 0;
	for (const edit of edits) {
		added += countLines(edit?.newText);
		removed += countLines(edit?.oldText);
	}
	return { added, removed };
}

function updateErrorState(result: ToolResultLike, ctx: RenderContextLike): void {
	if (!ctx.isError) return;
	const error = firstLine(resultText(result));
	if (ctx.state.error !== error) {
		ctx.state.error = error;
		ctx.invalidate();
	}
}

function updateReadState(result: ToolResultLike, ctx: RenderContextLike): void {
	if (ctx.isError) {
		updateErrorState(result, ctx);
		return;
	}

	const { lines, image } = readInfo(result);
	const start = asNumber(ctx.args?.offset) ?? 1;
	const end = lines > 0 ? start + lines - 1 : undefined;
	if (ctx.state.lines !== lines || ctx.state.image !== image || ctx.state.end !== end) {
		ctx.state.lines = lines;
		ctx.state.image = image;
		ctx.state.end = end;
		ctx.invalidate();
	}
}

function updateEditState(result: ToolResultLike, ctx: RenderContextLike): void {
	if (ctx.isError) {
		updateErrorState(result, ctx);
		return;
	}

	const diff = result.details?.diff;
	if (typeof diff !== "string") return;
	const stats = diffStats(diff);
	if (
		!ctx.state.fromResult ||
		ctx.state.added !== stats.added ||
		ctx.state.removed !== stats.removed
	) {
		ctx.state.added = stats.added;
		ctx.state.removed = stats.removed;
		ctx.state.fromResult = true;
		ctx.invalidate();
	}
}

function updateShellState(result: ToolResultLike, ctx: RenderContextLike): void {
	if (!ctx.isError) return;

	const text = resultText(result);
	const timeoutMatch = text.match(/Command timed out after (\d+) seconds/);
	const timeout = timeoutMatch ? Number(timeoutMatch[1]) : undefined;
	const exitMatch = text.match(/Command exited with code (\d+)\s*$/);
	const exitCode = exitMatch ? Number(exitMatch[1]) : null;
	const error = timeoutMatch || exitMatch ? undefined : firstLine(text);
	if (
		ctx.state.timeout !== timeout ||
		ctx.state.exitCode !== exitCode ||
		ctx.state.error !== error
	) {
		ctx.state.timeout = timeout;
		ctx.state.exitCode = exitCode;
		ctx.state.error = error;
		ctx.invalidate();
	}
}

/** Host renderers that already draw their own padding (`renderShell: "self"`). */
function isSelfShell(base: ToolRenderers | undefined): boolean {
	return base?.renderShell === "self";
}

/**
 * Expanded rows delegate to pi's native call/result renderers. Shell output
 * is the only piece moved: pi returns it flush-left, so it is wrapped in a
 * stable Box using the configured `outputPad` to align with `$ command`.
 */
function hostCall(
	base: ToolRenderers,
	args: any,
	theme: Theme,
	ctx: any,
): Component {
	capturedTheme = theme;
	if (!base.renderCall) throw new Error("tool-tui: expanded host call renderer missing");
	const state = ctx.state as ToolTuiState;
	const component = base.renderCall(args, theme, {
		...ctx,
		lastComponent: state.hostCall,
	});
	state.hostCall = component;
	if (isSelfShell(base)) return component;
	// Default-shell renderers rely on the host content box for their one-column padding.
	const box = (state.hostCallBox ??= new Box(1, 0));
	box.clear();
	box.addChild(component);
	return box;
}

function expandedResultForShell(
	base: ToolRenderers,
	result: any,
	options: any,
	theme: Theme,
	ctx: any,
): Component {
	capturedTheme = theme;
	const state = ctx.state as ToolTuiState;
	if (!options.isPartial || options.expanded) stopSpinner(state);
	if (!options.expanded && !state.groupPreview) {
		stopHostTimer(state);
		return new Container();
	}
	// Preview stage: members are expanded=false, and pi's shell renderer
	// already truncates to its last-5-lines preview in that case.
	if (!base.renderResult) throw new Error("tool-tui: expanded host result renderer missing");
	const content = base.renderResult(result, options, theme, { ...ctx, lastComponent: state.hostResult });
	state.hostResult = content;
	if (state.interval) liveHostTimers.add(state);
	else liveHostTimers.delete(state);

	const pad = Math.max(0, ctx.outputPad ?? 0);
	const box = (state.hostResultBox ??= new Box(pad, 0));
	box.setPaddingX(pad);
	box.clear();
	box.addChild(content);
	return box;
}

function expandedResult(
	base: ToolRenderers,
	result: any,
	options: any,
	theme: Theme,
	ctx: any,
): Component {
	capturedTheme = theme;
	const state = ctx.state as ToolTuiState;
	// The spinner belongs to the dense one-line row; the expanded view delegates to the host.
	if (!options.isPartial || options.expanded) stopSpinner(state);
	if (!options.expanded && !state.groupPreview) {
		// The host clock only feeds the expanded view; stop ticking while it is hidden.
		stopHostTimer(state);
		return new Container();
	}
	if (!base.renderResult) throw new Error("tool-tui: expanded host result renderer missing");
	const content = base.renderResult(result, options, theme, { ...ctx, lastComponent: state.hostResult });
	state.hostResult = content;
	// The host renderer starts its 1s clock inside renderResult when the row is partial.
	if (state.interval) liveHostTimers.add(state);
	else liveHostTimers.delete(state);
	if (isSelfShell(base)) return content;
	// Keep the padding wrapper stable (and fed the host component, not itself) so repeated
	// redraws while streaming do not accumulate indentation.
	const box = (state.hostResultBox ??= new Box(1, 0));
	box.clear();
	box.addChild(content);
	return box;
}

function createReadRenderer(base: ToolRenderers): ToolRenderers {
	return {
		...base,
		renderShell: "self",
		renderCall(args: any, theme, ctx) {
			if (ctx.expanded || (ctx.state as ToolTuiState).groupPreview) {
				return hostCall(base, args, theme, ctx);
			}
			const state = ctx.state as ToolTuiState;
			const start = asNumber(args?.offset) ?? 1;
			const requestedLimit = asNumber(args?.limit);
			const hasRange = args?.offset != null || args?.limit != null;
			const end =
				state.end ?? (requestedLimit !== undefined ? start + requestedLimit - 1 : undefined);
			const skillName = readSkillNameFromArgs(args, ctx.cwd);

			let text = skillName
				? `${statusIcon(ctx, theme)} ${labelText(`skills:${skillName}`, theme, ctx)}`
				: `${statusIcon(ctx, theme)} ${labelText("read", theme, ctx)} ${theme.fg("accent", displayPath(args?.path ?? args?.file_path, ctx.cwd))}`;
			if (hasRange) {
				const range = end !== undefined ? `${start}-${end}` : `${start}-…`;
				text += ` ${theme.fg("toolOutput", "lines")} ${theme.fg("warning", range)}`;
			}

			let keepEnd = "";
			if (ctx.isError && state.error) {
				keepEnd = theme.fg("error", ` ${state.error}`);
			} else if (!hasRange) {
				if (state.image) {
					keepEnd = theme.fg("muted", " image");
				} else if (state.lines !== undefined) {
					keepEnd = theme.fg("muted", ` ${state.lines} lines`);
				}
			}
			return new OneLine(text, keepEnd);
		},
		renderResult(result, options, theme, ctx) {
			updateReadState(result as ToolResultLike, ctx);
			return expandedResult(base, result, options, theme, ctx);
		},
	};
}

function createWriteRenderer(base: ToolRenderers): ToolRenderers {
	return {
		...base,
		renderShell: "self",
		renderCall(args: any, theme, ctx) {
			if (ctx.expanded || (ctx.state as ToolTuiState).groupPreview) {
				return hostCall(base, args, theme, ctx);
			}
			const state = ctx.state as ToolTuiState;
			const content = args?.content;
			const lines = typeof content === "string" ? countLines(content) : undefined;

			let text = `${statusIcon(ctx, theme)} ${labelText("write", theme, ctx)} ${theme.fg("accent", displayPath(args?.path ?? args?.file_path, ctx.cwd))}`;
			let keepEnd = "";
			if (ctx.isError && state.error) {
				keepEnd = theme.fg("error", ` ${state.error}`);
			} else if (lines !== undefined) {
				keepEnd = ` ${theme.fg("success", `+${lines}`)} ${theme.fg("error", "-0")}`;
			}
			return new OneLine(text, keepEnd);
		},
		renderResult(result, options, theme, ctx) {
			updateErrorState(result as ToolResultLike, ctx);
			return expandedResult(base, result, options, theme, ctx);
		},
	};
}

function createEditRenderer(base: ToolRenderers): ToolRenderers {
	return {
		...base,
		renderShell: "self",
		renderCall(args: any, theme, ctx) {
			if (ctx.expanded || (ctx.state as ToolTuiState).groupPreview) {
				return hostCall(base, args, theme, ctx);
			}
			const state = ctx.state as ToolTuiState;
			if (!state.fromResult) {
				const stats = editArgsStats(args);
				state.added = stats.added;
				state.removed = stats.removed;
			}

			let text = `${statusIcon(ctx, theme)} ${labelText("edit", theme, ctx)} ${theme.fg("accent", displayPath(args?.path ?? args?.file_path, ctx.cwd))}`;
			let keepEnd = "";
			if (ctx.isError && state.error) {
				keepEnd = theme.fg("error", ` ${state.error}`);
			} else {
				keepEnd = ` ${theme.fg("success", `+${state.added ?? 0}`)} ${theme.fg("error", `-${state.removed ?? 0}`)}`;
			}
			return new OneLine(text, keepEnd);
		},
		renderResult(result, options, theme, ctx) {
			updateEditState(result as ToolResultLike, ctx);
			return expandedResult(base, result, options, theme, ctx);
		},
	};
}

function createShellRenderer(
	base: ToolRenderers,
	shellName: string,
	showLabel = true,
): ToolRenderers {
	return {
		...base,
		renderShell: "self",
		renderCall(args: any, theme, ctx) {
			if (ctx.expanded || (ctx.state as ToolTuiState).groupPreview) {
				// Keep pi's native shell call (`$ command` / `PS> command`)
				// instead of the generic fallback title/args form.
				return hostCall(base, args, theme, ctx);
			}
			const state = ctx.state as ToolTuiState;
			const command =
				typeof args?.command === "string" ? args.command.replace(/\n/g, " ") : "...";
			// Prefer the timeout reported by the result (the actual limit that fired).
			const timeout = state.timeout ?? asNumber(args?.timeout);

			const skillMatch = bashSkillScriptOf(args?.command, ctx.cwd);
			const shellPrompt = shellName === "powershell" ? "PS>" : "$";
			const label = skillMatch
				? `${labelText(`skills:${skillMatch.skillName}`, theme, ctx)} ${theme.fg("muted", shellPrompt)} `
				: showLabel
					? `${labelText(shellName, theme, ctx)} `
					: "";
			const shownCommand = skillMatch ? skillMatch.displayCommand : command;
			let text = `${statusIcon(ctx, theme)} ${label}${theme.fg("warning", shownCommand)}`;
			let keepEnd = "";
			// The deadline is only useful while the call is live; on a finished row it is
			// just noise. A timed-out result is the exception: there the limit explains the
			// error, so state.timeout (only set from the result) keeps it visible.
			if (timeout !== undefined && (ctx.isPartial || state.timeout !== undefined)) {
				keepEnd += theme.fg("muted", ` (timeout ${timeout}s)`);
			}
			if (ctx.isError) {
				if (state.exitCode != null) {
					keepEnd += theme.fg("error", ` (exit ${state.exitCode})`);
				} else if (state.error) {
					keepEnd += theme.fg("error", ` ${state.error}`);
				}
			}
			return new OneLine(text, keepEnd);
		},
		renderResult(result, options, theme, ctx) {
			updateShellState(result as ToolResultLike, ctx);
			return expandedResultForShell(base, result, options, theme, ctx);
		},
	};
}

/**
 * Codemode counts as one tool in the group summary (`1 codemode`), like
 * `1 read`. Its body stays entirely pi-native: collapsed shows a one-line
 * marker, preview/full delegate to pi's codemode renderers (10-line code
 * preview, last-8 calls, 5-line output preview; full shows everything).
 */
function createCodemodeRenderer(base: ToolRenderers): ToolRenderers {
	return {
		...base,
		renderShell: "self",
		renderCall(args: any, theme, ctx) {
			if (ctx.expanded || (ctx.state as ToolTuiState).groupPreview) {
				return hostCall(base, args, theme, ctx);
			}
			const state = ctx.state as ToolTuiState;
			const callsSuffix =
				state.callsCount !== undefined && state.callsCount > 0
					? theme.fg("muted", ` · ${state.callsCount} ${state.callsCount === 1 ? "call" : "calls"}`)
					: "";
			const text = `${statusIcon(ctx, theme)} ${labelText("codemode", theme, ctx)}${callsSuffix}`;
			return new OneLine(text);
		},
		renderResult(result, options, theme, ctx) {
			const state = ctx.state as ToolTuiState;
			const calls = (result as ToolResultLike)?.details?.calls;
			const callsCount = Array.isArray(calls) ? calls.length : undefined;
			if (state.callsCount !== callsCount) {
				state.callsCount = callsCount;
				ctx.invalidate();
			}
			if (options.expanded || state.groupPreview) {
				return expandedResult(base, result, options, theme, ctx);
			}
			return new Container();
		},
	};
}

/**
 * Wrap a tool renderer so the first time pi actually renders a row of the
 * host's ToolExecutionComponent class, that class's prototype gets the
 * group wrappers. The class this module imports may be a different module
 * instance than the one pi instantiates (extension copies vs pi's bundled
 * copy), so patching our import alone would be a no-op in that host.
 */
function withHostDiscovery<K extends keyof ToolRenderers>(
	renderers: ToolRenderers,
	key: K,
): ToolRenderers {
	const original = renderers[key] as ((...args: any[]) => any) | undefined;
	if (typeof original !== "function") return renderers;
	const wrapped = function (this: any, ...args: any[]) {
		ensureRowPatched(this);
		ensureRowSetExpandedPatched(this);
		ensureRowHandleMousePatched(this);
		return original.apply(this, args);
	};
	return { ...renderers, [key]: wrapped } as ToolRenderers;
}

export default function (pi: ExtensionAPI) {
	capturedPi = pi;
	installGroupPatch();
	refreshSkillIndex();

	// Keep the latest interactive context: a summary-line click or Ctrl+O opens
	// the chronological detail page through it.
	const capture = (_event: unknown, ctx: ExtensionContext) => {
		if (ctx) {
			capturedCtx = ctx;
			installCtrlOShortcut(ctx);
		}
	};
	pi.on("session_start", ((_event: unknown, ctx: ExtensionContext) => {
		agentRunning = false;
		refreshSkillIndex();
		if (ctx) {
			capturedCtx = ctx;
			installCtrlOShortcut(ctx, true);
			syncLiveWidget();
		}
	}) as any);
	pi.on("before_agent_start", (() => {
		refreshSkillIndex();
	}) as any);
	pi.on("agent_start", ((_event: unknown, ctx: ExtensionContext) => {
		agentRunning = true;
		capture(_event, ctx);
		syncLiveWidget();
	}) as any);
	pi.on("turn_start", ((_event: unknown, ctx: ExtensionContext) => {
		agentRunning = true;
		capture(_event, ctx);
	}) as any);
	pi.on("message_update", (() => {
		if (liveWidgetMounted) syncLiveWidget();
	}) as any);
	pi.on("tool_execution_end", (() => {
		syncLiveWidget();
	}) as any);
	pi.on("message_end", (() => {
		syncLiveWidget();
	}) as any);
	pi.on("turn_end", (() => {
		syncLiveWidget();
	}) as any);
	pi.on("agent_end", (() => {
		agentRunning = false;
		invalidateLiveGroups();
		syncLiveWidget();
	}) as any);
	pi.on("agent_settled", (() => {
		agentRunning = false;
		invalidateLiveGroups();
		syncLiveWidget();
	}) as any);
	// A tool row can vanish while still partial (session replaced, aborted call),
	// and a leaked 100ms interval would keep re-rendering a dead row forever.
	pi.on("session_shutdown", () => {
		agentRunning = false;
		for (const head of [...activeLiveHeads]) stopGroupTicker(head);
		activeLiveHeads.clear();
		unsubscribeCtrlO?.();
		unsubscribeCtrlO = undefined;
		subscribedCtrlOCtx = undefined;
		activeGroupPanelRestore?.();
		if (liveWidgetMounted) {
			try {
				liveWidgetCtx?.ui?.setWidget?.(LIVE_WIDGET_KEY, undefined);
			} catch {
				/* ignore */
			}
			liveWidgetMounted = false;
			liveWidgetCtx = undefined;
		}
		for (const state of [...liveSpinners]) stopSpinner(state);
		for (const state of [...liveHostTimers]) stopHostTimer(state);
	});
	if (typeof (pi as any).registerCommand === "function") {
		(pi as any).registerCommand("tool-live", {
			description: "Switch live tool progress view (inline | widget | off | lines <N|auto>)",
			handler: async (args: string, ctx: ExtensionContext) => {
				if (ctx) capturedCtx = ctx;
				const action = parseToolLiveCommandArgs(args);
				if (action.kind === "status") {
					const cfg = getToolLiveConfig();
					ctx?.ui?.notify?.(`Live tool view: ${cfg.liveMode} (max ${cfg.liveMaxLines} lines)`, "info");
					return;
				}
				if (action.kind === "invalid") {
					ctx?.ui?.notify?.("Usage: /tool-live [inline|widget|off|lines <2-100|auto>]", "warning");
					return;
				}
				if (action.kind === "select") {
					const curr = getToolLiveConfig();
					if (typeof ctx?.ui?.select === "function") {
						const options = [
							`inline — live stream below summary line${curr.liveMode === "inline" ? " (current)" : ""}`,
							`widget — live stream above editor${curr.liveMode === "widget" ? " (current)" : ""}`,
							`off — summary line only${curr.liveMode === "off" ? " (current)" : ""}`,
						];
						const picked = await ctx.ui.select(
							`Live tool progress mode (max ${curr.liveMaxLines} lines)`,
							options,
						);
						if (!picked) return;
						const nextMode = picked.split(" ")[0] as ToolLiveMode;
						const next = setToolLiveConfig({ liveMode: nextMode }, true);
						ctx.ui.notify?.(`Live tool view: ${next.liveMode} (max ${next.liveMaxLines} lines)`, "info");
						return;
					}
					const order: ToolLiveMode[] = ["inline", "widget", "off"];
					const nextMode = order[(order.indexOf(curr.liveMode) + 1) % order.length]!;
					const next = setToolLiveConfig({ liveMode: nextMode }, true);
					ctx?.ui?.notify?.(`Live tool view: ${next.liveMode} (max ${next.liveMaxLines} lines)`, "info");
					return;
				}
				const next = setToolLiveConfig(action.patch, true);
				ctx?.ui?.notify?.(`Live tool view: ${next.liveMode} (max ${next.liveMaxLines} lines)`, "info");
			},
		});
	}
	if (typeof (pi as any).registerShortcut === "function") {
		(pi as any).registerShortcut("alt+o", {
			description: "Toggle raw inline tool output (pi native Ctrl+O mode)",
			handler: (ctx: ExtensionContext) => {
				const expanded = ctx?.ui?.getToolsExpanded?.() === true;
				ctx?.ui?.setToolsExpanded?.(!expanded);
			},
		});
	}
	pi.registerToolRenderer((name, next): ToolRenderers | undefined => {
		const base = next();
		// No fallback: expanded/preview must delegate to pi's native renderer.
		// A missing base here means pi's builtin renderer chain is absent;
		// fail loudly instead of silently rendering the generic fallback.
		if (!base?.renderCall || !base?.renderResult) {
			throw new Error(`tool-tui: no native renderer for ${name}`);
		}
		switch (name) {
			case "read":
				return markToolTui(withHostDiscovery(createReadRenderer(base), "renderCall"));
			case "write":
				return markToolTui(withHostDiscovery(createWriteRenderer(base), "renderCall"));
			case "edit":
				return markToolTui(withHostDiscovery(createEditRenderer(base), "renderCall"));
			case "bash":
				// no "bash" label: the command itself is the row title (like the screenshot)
				return markToolTui(withHostDiscovery(createShellRenderer(base, "bash", false), "renderCall"));
			case "powershell":
				return markToolTui(withHostDiscovery(createShellRenderer(base, "powershell"), "renderCall"));
			case "codemode":
				return markToolTui(withHostDiscovery(createCodemodeRenderer(base), "renderCall"));
			default:
				return base;
		}
	});
}
