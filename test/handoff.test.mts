// Tests for handoff.ts
// run: node test/handoff.test.mts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import handoff, { buildHandoffPrompt } from "../handoff.ts";

const tmpDir = mkdtempSync(join(tmpdir(), "pi-handoff-test-"));
const sessionFile = join(tmpDir, "old-session.jsonl");
writeFileSync(sessionFile, '{"type":"session"}\n');

type NotifyCall = { message: string; level?: string };

function makeCtx(overrides: Record<string, unknown> = {}) {
	const notifications: NotifyCall[] = [];
	const sentMessages: string[] = [];
	const order: string[] = [];
	const baseCtx: any = {
		mode: "tui",
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level });
			},
		},
		sessionManager: {
			getSessionFile() {
				order.push("getSessionFile");
				return sessionFile;
			},
		},
		async waitForIdle() {
			order.push("waitForIdle");
		},
		async newSession(options: any) {
			order.push("newSession");
			// Simulate old-context invalidation during session replacement.
			baseCtx.sessionManager.getSessionFile = () => {
				throw new Error("stale old context used");
			};
			await options.withSession?.({
				ui: {
					notify(message: string, level?: string) {
						notifications.push({ message, level });
					},
				},
				async sendUserMessage(text: string) {
					sentMessages.push(text);
				},
			});
			return { cancelled: false };
		},
		...overrides,
	};
	return { ctx: baseCtx, notifications, sentMessages, order };
}

try {
	const expectedPrompt = `Continue the previous task from the session referenced below:\n${sessionFile}`;
	assert.equal(buildHandoffPrompt(sessionFile), expectedPrompt);
	assert.equal(buildHandoffPrompt(sessionFile, "   "), expectedPrompt);
	assert.equal(buildHandoffPrompt(sessionFile, "  Run tests  "), `${expectedPrompt}\nRun tests`);

	let command: any;
	handoff({
		registerCommand(name: string, options: any) {
			assert.equal(name, "handoff");
			command = options;
		},
	} as any);
	assert.equal(typeof command.handler, "function");

	// Happy path: sends via replacement context after new session, never touches stale ctx
	const happy = makeCtx();
	await command.handler("", happy.ctx);
	assert.deepEqual(happy.order, ["waitForIdle", "getSessionFile", "newSession"]);
	assert.deepEqual(happy.sentMessages, [expectedPrompt]);
	assert.ok(happy.notifications.some((n) => n.message === "Session handoff started."));

	// Extra instructions go on the next line without labels or blank lines
	const custom = makeCtx();
	await command.handler("  Focus on fixing tests  ", custom.ctx);
	assert.deepEqual(custom.sentMessages, [`${expectedPrompt}\nFocus on fixing tests`]);

	// Cancelled new session notifies on still-valid old ctx and sends nothing
	const cancelled = makeCtx({ newSession: async () => ({ cancelled: true }) });
	await command.handler("", cancelled.ctx);
	assert.equal(cancelled.sentMessages.length, 0);
	assert.ok(cancelled.notifications.some((n) => n.message.includes("cancelled")));

	// In-memory session rejected
	const inMemory = makeCtx({
		sessionManager: { getSessionFile: () => undefined },
	});
	await command.handler("", inMemory.ctx);
	assert.ok(inMemory.notifications.some((n) => n.level === "error"));

	// Unflushed file rejected
	const unflushed = makeCtx({
		sessionManager: { getSessionFile: () => join(tmpDir, "missing.jsonl") },
	});
	await command.handler("", unflushed.ctx);
	assert.ok(unflushed.notifications.some((n) => n.level === "error"));

	console.log("PASS handoff tests");
} finally {
	rmSync(tmpDir, { recursive: true, force: true });
}
