// Regression tests for editor.ts's smart `@directory` aliases.
// run: node --experimental-strip-types test/editor-directory-aliases.test.mts
//
// Aliases come from pi's own data: trust.json plus the cwd header of the
// newest session file in each ~/.pi/agent/sessions/<encoded-cwd>/ directory.
// No separate cache/config file is written.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectDirectoryAliases,
	createSkillAutocompleteProvider,
	extractAtAlias,
	findDirectoryAliasItems,
	formatAtDirectoryPath,
	type DirectoryAlias,
} from "../editor.ts";

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

const root = mkdtempSync(join(tmpdir(), "pi-editor-alias-"));
const agentDir = join(root, "agent");
const projects = join(root, "projects");
const powerwin = join(projects, "PowerWin");
const sparkle = join(projects, "Sparkle");
const removed = join(projects, "Removed");
const ignored = join(projects, "Ignored");
mkdirSync(powerwin, { recursive: true });
mkdirSync(sparkle, { recursive: true });
mkdirSync(ignored, { recursive: true });
mkdirSync(agentDir, { recursive: true });

writeFileSync(
	join(agentDir, "trust.json"),
	JSON.stringify({
		[powerwin]: true,
		[ignored]: false,
		[removed]: true,
	}),
);

function sessionFile(dir: string, name: string, cwd: string | undefined): void {
	mkdirSync(dir, { recursive: true });
	const header = cwd === undefined ? { type: "message", id: name } : { type: "session", cwd };
	writeFileSync(join(dir, name), `${JSON.stringify(header)}\n`);
}

const powerDir = join(agentDir, "sessions", "--projects-powerwin--");
sessionFile(powerDir, "2026-01-01T00-00-00-000Z_old.jsonl", undefined);
sessionFile(powerDir, "2026-01-02T00-00-00-000Z_a.jsonl", powerwin);
sessionFile(powerDir, "2026-01-03T00-00-00-000Z_b.jsonl", powerwin);
sessionFile(join(agentDir, "sessions", "--projects-sparkle--"), "2026-01-04T00-00-00-000Z_a.jsonl", sparkle);

// --- discovery ---------------------------------------------------------------
const aliases = collectDirectoryAliases(agentDir);
const byPath = new Map(aliases.map((alias) => [alias.path, alias]));
const power = byPath.get(powerwin);
const spark = byPath.get(sparkle);

check("trusted directory discovered", power?.trusted === true);
check("session count merged into trusted entry", power?.sessions === 3, String(power?.sessions));
check("recent untrusted directory discovered", spark !== undefined);
check("untrusted directory stays untrusted", spark?.trusted === false);
check("false trust decision ignored", !byPath.has(ignored));
check("missing trusted path dropped", !byPath.has(removed));
check("session without cwd header ignored", aliases.length === 2, String(aliases.length));

// --- matching and display ----------------------------------------------------
const matches = findDirectoryAliasItems(aliases, "power");
check("basename match", matches[0]?.directoryAlias.path === powerwin);
check("label is the short alias", matches[0]?.label === "PowerWin/", matches[0]?.label);
check(
	"description shows the complete path",
	matches[0]?.description.startsWith(`${powerwin} · trusted`) === true,
	matches[0]?.description,
);
check("case-insensitive match", findDirectoryAliasItems(aliases, "SPARK").length === 1);
check("full-path fragment match", findDirectoryAliasItems(aliases, "projects")[0]?.directoryAlias.path === powerwin);
check("path-like query left to built-in", findDirectoryAliasItems(aliases, "projects/power").length === 0);
check("empty query does not flood bare @", findDirectoryAliasItems(aliases, "").length === 0);

check("extract alias after prose", extractAtAlias("请看 @pOw") === "pOw");
check("extract alias at line start", extractAtAlias("@pow") === "pow");
check("do not treat e-mail as a mention", extractAtAlias("mail@power") === undefined);
check("slash path stops alias extraction", extractAtAlias("@apps/power") === undefined);
check("format absolute path", formatAtDirectoryPath(powerwin) === `@${powerwin}/`);
check(
	"quote a path containing spaces",
	formatAtDirectoryPath(join(projects, "My App")) === `@"${join(projects, "My App")}/"`,
);

// --- provider integration ----------------------------------------------------
const fakeCurrent = {
	async getSuggestions() {
		return null;
	},
	applyCompletion() {
		throw new Error("alias completion must not delegate");
	},
};
const provider = createSkillAutocompleteProvider(fakeCurrent as any, new Map(), () => aliases);
check("skill triggers survive the alias layer", provider.triggerCharacters?.includes("$") === true);
check("IME skill alias trigger survives", provider.triggerCharacters?.includes("￥") === true);
const suggestions = await provider.getSuggestions(["@pow"], 0, 4, {
	signal: new AbortController().signal,
});
check("provider returns alias suggestions", suggestions?.prefix === "@pow" && suggestions.items.length > 0);
const item = suggestions!.items[0]!;
check("provider item keeps alias metadata", (item as any).directoryAlias?.path === powerwin);
check("alias value mirrors the typed token", item.value === "@pow", item.value);

const applied = provider.applyCompletion(["@pow"], 0, 4, item, "@pow");
const expected = `@${powerwin}/ `;
check("completion inserts absolute path + space", applied.lines[0] === expected, applied.lines[0]);
check("caret follows the insertion", applied.cursorCol === expected.length, String(applied.cursorCol));

const mid = provider.applyCompletion(["see @pow here"], 0, 8, item, "@pow");
check("does not double an existing space", mid.lines[0] === `see @${powerwin}/ here`, mid.lines[0]);

// A directory already offered relative to the cwd needs no absolute duplicate.
const relativeCurrent = {
	async getSuggestions() {
		return { items: [{ value: "@PowerWin/", label: "PowerWin/" }], prefix: "@pow" };
	},
	applyCompletion: fakeCurrent.applyCompletion,
};
const relativeProvider = createSkillAutocompleteProvider(relativeCurrent as any, new Map(), () => aliases);
const relative = await relativeProvider.getSuggestions(["@pow"], 0, 4, {
	signal: new AbortController().signal,
});
check("built-in relative directory wins dedupe", relative?.items.length === 1 && relative.items[0]?.value === "@PowerWin/");

// --- cleanup -----------------------------------------------------------------
rmSync(root, { recursive: true, force: true });
if (aliases.length !== 2) console.log("\nwarning: unexpected alias set", aliases as DirectoryAlias[]);

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);