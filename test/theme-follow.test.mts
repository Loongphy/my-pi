// Regression tests for theme-follow.ts.
// A fresh OSC 10/11/4 answer must rebuild pi's `system` theme, including
// editor.ts's composer / user-message surfaces.
// run: node --experimental-strip-types test/theme-follow.test.mts
import {
	shouldFollowTerminalTheme,
	syncThemeFromTerminalColors,
} from "../theme-follow.ts";
import { codexSurfaceAnsi, syncCodexUserMessageBg } from "../editor.ts";

// ── Terminal gating: only poll where DECSET 2031 reports are unavailable ─────
check("Rex/unknown terminal uses pi's native theme sync", shouldFollowTerminalTheme({ TERM_PROGRAM: "rex" }) === false);
check("empty env is not Windows Terminal", shouldFollowTerminalTheme({}) === false);
check("WT_SESSION enables polling", shouldFollowTerminalTheme({ WT_SESSION: "abc" }) === true);
check("WT_PROFILE_ID enables polling", shouldFollowTerminalTheme({ WT_PROFILE_ID: "{guid}" }) === true);
check("TERM_PROGRAM=Windows_Terminal enables polling", shouldFollowTerminalTheme({ TERM_PROGRAM: "Windows_Terminal" }) === true);
check("PI_THEME_FOLLOW=on forces polling in other terminals", shouldFollowTerminalTheme({ TERM_PROGRAM: "rex", PI_THEME_FOLLOW: "on" }) === true);
check("PI_THEME_FOLLOW=off disables polling in Windows Terminal", shouldFollowTerminalTheme({ WT_SESSION: "abc", PI_THEME_FOLLOW: "off" }) === false);

const themeModuleUrl = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js",
	import.meta.url,
).href;
const t: any = await import(themeModuleUrl);
const ed: any = { codexSurfaceAnsi, syncCodexUserMessageBg };

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

const hex = (h: string) => ({
	r: parseInt(h.slice(1, 3), 16),
	g: parseInt(h.slice(3, 5), 16),
	b: parseInt(h.slice(5, 7), 16),
});
const mk = (o: Record<string, string>) => ({
	foreground: hex(o.foreground),
	background: hex(o.background),
	palette: [
		o.black, o.red, o.green, o.yellow, o.blue, o.purple, o.cyan, o.white,
		o.brightBlack, o.brightRed, o.brightGreen, o.brightYellow,
		o.brightBlue, o.brightPurple, o.brightCyan, o.brightWhite,
	].map(hex),
});
const latte = mk({
	background: "#EFF1F5", foreground: "#4C4F69", black: "#5C5F77", red: "#D20F39",
	green: "#40A02B", yellow: "#DF8E1D", blue: "#1E66F5", purple: "#EA76CB",
	cyan: "#179299", white: "#ACB0BE", brightBlack: "#ACB0BE", brightRed: "#D20F39",
	brightGreen: "#40A02B", brightYellow: "#DF8E1D", brightBlue: "#1E66F5",
	brightPurple: "#EA76CB", brightCyan: "#179299", brightWhite: "#BCC0CC",
});
const mocha = mk({
	background: "#1E1E2E", foreground: "#CDD6F4", black: "#45475A", red: "#F38BA8",
	green: "#A6E3A1", yellow: "#F9E2AF", blue: "#89B4FA", purple: "#F5C2E7",
	cyan: "#94E2D5", white: "#BAC2DE", brightBlack: "#585B70", brightRed: "#F38BA8",
	brightGreen: "#A6E3A1", brightYellow: "#F9E2AF", brightBlue: "#89B4FA",
	brightPurple: "#F5C2E7", brightCyan: "#94E2D5", brightWhite: "#A6ADC8",
});
const rgbOf = (v: any) =>
	v && v.kind === "rgb" ? "#" + [v.r, v.g, v.b].map((x: number) => Math.round(x).toString(16).padStart(2, "0")).join("") : String(v);
// Extract the RGB triplet from an SGR 48;2;R;G;Bm sequence.
const ansiRgb = (s: string) => (s.match(/48;2;(\d+);(\d+);(\d+)/) ?? []).slice(1).map(Number);
const isDark = (s: string) => {
	const [r, g, b] = ansiRgb(s);
	return r + g + b < 300;
};

// ── Boot pi the way InteractiveThemeController does ───────────────────────────
t.initTheme("system", false);
t.setTerminalColors(latte);
t.setTheme("system");
ed.syncCodexUserMessageBg(t.theme); // editor.ts patches userMessageBg on the live theme

check("startup is light", t.getTerminalTheme() === "light");
check("startup accent is Latte", rgbOf(t.theme.colors.accent) === "#a23388", rgbOf(t.theme.colors.accent));
check("startup surfaces are light", !isDark(t.theme.getBgAnsi("userMessageBg")) && !isDark(ed.codexSurfaceAnsi(t.theme, "composer")));

let setThemeCalls: string[] = [];
const setTheme = (name: string) => {
	setThemeCalls.push(name);
	t.setTheme(name);
	// editor.ts re-applies its bgAnsi patch on the next composer render frame.
	ed.syncCodexUserMessageBg(t.theme);
};

// ── No-op when the terminal reports what pi already has ───────────────────────
let r = syncThemeFromTerminalColors(t.theme, latte, setTheme);
check("identical report is a no-op", r.reason === "unchanged", r.reason);
check("no theme rebuild on identical report", setThemeCalls.length === 0);

// ── Empty / partial replies ──────────────────────────────────────────────────
r = syncThemeFromTerminalColors(t.theme, {}, setTheme);
check("empty report is ignored", r.reason === "empty-report", r.reason);
check("empty report does not rebuild", setThemeCalls.length === 0);

// ── The actual switch: Latte → Mocha ─────────────────────────────────────────
r = syncThemeFromTerminalColors(t.theme, mocha, setTheme);
check("changed report applies", r.applied && r.reason === "applied", r.reason);
check("rebuilt via setTheme(system)", setThemeCalls.length === 1 && setThemeCalls[0] === "system", setThemeCalls.join(","));
check("terminal appearance is dark", t.getTerminalTheme() === "dark", t.getTerminalTheme());
check("accent regenerated from Mocha palette", rgbOf(t.theme.colors.accent) === "#bf8eb2", rgbOf(t.theme.colors.accent));
check("success regenerated from Mocha palette", rgbOf(t.theme.colors.success) === "#77b272", rgbOf(t.theme.colors.success));
check("userMessageBg patch followed", isDark(t.theme.getBgAnsi("userMessageBg")), t.theme.getBgAnsi("userMessageBg"));
check("composer fill followed", isDark(ed.codexSurfaceAnsi(t.theme, "composer")), ed.codexSurfaceAnsi(t.theme, "composer"));

// ── Idempotence: the next poll with the same colors must not rebuild ──────────
r = syncThemeFromTerminalColors(t.theme, mocha, setTheme);
check("repeat report is a no-op", r.reason === "unchanged", r.reason);
check("no repeated rebuild", setThemeCalls.length === 1, `${setThemeCalls.length} calls`);

// ── Partial reply keeps the last known palette (pi's own merge rule) ──────────
r = syncThemeFromTerminalColors(t.theme, { background: latte.background }, setTheme);
check("background-only report applies", r.applied, r.reason);
const cached = t.theme.resolvedColors?.terminal;
check("palette retained on partial reply", cached?.palette?.[5]?.r === 0xf5, JSON.stringify(cached?.palette?.[5]));

// ── Leave non-system themes alone ────────────────────────────────────────────
t.setTheme("dark");
const before = setThemeCalls.length;
r = syncThemeFromTerminalColors(t.theme, mocha, setTheme);
check("explicit theme is skipped", r.reason === "not-system", r.reason);
check("explicit theme is not overwritten", setThemeCalls.length === before);

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
