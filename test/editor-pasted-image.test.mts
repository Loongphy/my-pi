// Pasted-image chip tests for editor.ts.
// run: node --experimental-strip-types test/editor-pasted-image.test.mts
//
// Regression: PixPin (and Explorer) can put both a file path and a bitmap on
// the clipboard. Windows Terminal pastes the path while pi attaches the bitmap,
// so the composer used to show `C:\...\shot.jpg [Image #1]`. Chip insertion now
// consumes that just-pasted path.
import { CodexComposer } from "../editor.ts";

const tui = { requestRender() {}, mode: "fullscreen" } as any;
const editorTheme = { borderColor: "" } as any;
const keybindings = {} as any;
const theme = {} as any;
const skills = new Map() as any;

function makeEditor(): any {
	return new CodexComposer(tui, editorTheme, keybindings, theme, skills);
}

const clipboardImage = "/tmp/pi-clipboard-123e4567-e89b-12d3-a456-426614174000.png";
const pixpin = "C:\\Users\\Loong\\AppData\\Local\\PixPin\\Temp\\PixPin_2026-12-06_20-38-42.jpg";

let failed = 0;
function check(name: string, actual: string, expected: string) {
	if (actual !== expected) failed++;
	console.log(`${actual === expected ? "PASS" : "FAIL"} ${name}${actual === expected ? "" : ` → ${JSON.stringify(actual)}`}`);
}

function checkTrue(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond || !extra ? "" : ` → ${extra}`}`);
}

// The reported case: PixPin path + the same bitmap become a single chip.
{
	const editor = makeEditor();
	editor.handlePaste(pixpin);
	editor.insertTextAtCursor(clipboardImage);
	check("PixPin path folds into the chip", editor.getText(), "[Image #1]");
}

// A POSIX image path after a word keeps exactly one separating space.
{
	const editor = makeEditor();
	editor.handlePaste("look");
	editor.handlePaste("/mnt/c/Users/Loong/shots/PixPin_2026-12-06_20-38-42.PNG");
	editor.insertTextAtCursor(clipboardImage);
	check("POSIX path folds into the chip", editor.getText(), "look [Image #1]");
}

// An ordinary text paste still gets the chip appended.
{
	const editor = makeEditor();
	editor.handlePaste("describe this");
	editor.insertTextAtCursor(clipboardImage);
	check("ordinary text keeps a separating space", editor.getText(), "describe this [Image #1]");
}

// A genuine text path is not swallowed just because an image follows.
{
	const editor = makeEditor();
	editor.handlePaste("C:\\temp\\notes.txt");
	editor.insertTextAtCursor(clipboardImage);
	check("non-image path stays text", editor.getText(), "C:\\temp\\notes.txt [Image #1]");
}

// A stale record never deletes a path the user may have put there later.
{
	const editor = makeEditor();
	editor.handlePaste(pixpin);
	editor.pendingPastedImagePath.at -= 6000;
	editor.insertTextAtCursor(clipboardImage);
	check("stale path is left alone", editor.getText(), `${pixpin} [Image #1]`);
}

// Bash mode keeps the literal path (and the image path) as command text.
{
	const editor = makeEditor();
	editor.setText("!echo ok");
	editor.handlePaste(pixpin);
	editor.insertTextAtCursor(clipboardImage);
	check("bash mode stays literal", editor.getText(), `!echo ok${pixpin}${clipboardImage}`);
}

// ============================================================================
// Chip -> image block resolution (async, cached)
// ============================================================================
//
// A pasted screenshot can be several MB. The input handler used to read and
// base64-encode it synchronously, stalling the TUI at submit; it now reads
// asynchronously and keeps the encoded image so a queued/steered re-submit of
// the same chip does not touch the file again.
{
	const { mkdtempSync, rmSync, writeFileSync, unlinkSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "pi-chip-test-"));
	const imagePath = join(dir, "pi-clipboard-123e4567-e89b-12d3-a456-426614174000.png");
	const payload = Buffer.from("not-really-a-png-but-bytes");
	writeFileSync(imagePath, payload);

	const handlers = new Map<string, (event: any, ctx: any) => unknown>();
	const mod = await import("../editor.ts");
	mod.default({
		on(event: string, handler: (event: any, ctx: any) => unknown) {
			handlers.set(event, handler);
		},
	} as any);

	// Register the chip the way the composer does (same file, same id).
	const editor = makeEditor();
	editor.insertTextAtCursor(imagePath);
	const chipText = editor.getText();
	checkTrue("chip was inserted", /^\[Image #\d+\]$/.test(chipText), chipText);

	const input = handlers.get("input")!;
	const first = (await input({ type: "input", text: chipText, source: "interactive" }, {})) as any;
	checkTrue("chip resolves to one image", first?.images?.length === 1, `${first?.images?.length} image(s)`);
	checkTrue("image bytes match", first?.images?.[0]?.data === payload.toString("base64"));
	checkTrue("chip text is forwarded", first?.action === "transform" && first?.text === chipText);

	// Cached: deleting the temp file must not break a re-submit of the same chip.
	unlinkSync(imagePath);
	const second = (await input({ type: "input", text: chipText, source: "interactive" }, {})) as any;
	checkTrue("cached image survives a deleted temp file", second?.images?.length === 1);
	checkTrue("cached bytes are identical", second?.images?.[0]?.data === payload.toString("base64"));

	// A non-interactive source never touches the chips.
	const programmatic = await input({ type: "input", text: chipText, source: "rpc" }, {});
	checkTrue("non-interactive input is untouched", programmatic === undefined);

	rmSync(dir, { recursive: true, force: true });
}

console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exitCode = failed === 0 ? 0 : 1;