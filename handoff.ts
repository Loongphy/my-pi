/**
 * Handoff extension — continue work in a fresh session without summarizing.
 *
 * Usage:
 *   /handoff
 *   /handoff Focus on the remaining failing tests
 *
 * Opens a new session and automatically sends a short kickoff prompt
 * containing the current session's JSONL file path.
 */

import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export function buildHandoffPrompt(sessionFile: string, extraInstructions = ""): string {
	const base = `Continue the previous task from the session referenced below:\n${sessionFile}`;
	const extra = extraInstructions.trim();
	return extra ? `${base}\n${extra}` : base;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function notifySafely(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error"): void {
	try {
		ctx.ui.notify(message, level);
	} catch {
		console.error(`[handoff] ${message}`);
	}
}

export default function handoff(pi: ExtensionAPI): void {
	pi.registerCommand("handoff", {
		description: "Start a new session referencing the current session file and continue the task",
		handler: async (args, ctx) => {
			try {
				// Slash commands can run while streaming; flush the active run before capturing context.
				await ctx.waitForIdle();

				const sessionFile = ctx.sessionManager.getSessionFile();
				if (!sessionFile) {
					ctx.ui.notify("Cannot hand off an in-memory session without a session file.", "error");
					return;
				}
				if (!existsSync(sessionFile)) {
					ctx.ui.notify("The current session has not been saved to disk yet; send a message first.", "error");
					return;
				}

				const kickoff = buildHandoffPrompt(sessionFile, args);

				const result = await ctx.newSession({
					parentSession: sessionFile,
					withSession: async (replacementCtx) => {
						replacementCtx.ui.notify("Session handoff started.", "info");
						try {
							await replacementCtx.sendUserMessage(kickoff);
						} catch (error) {
							replacementCtx.ui.notify(`Failed to send handoff prompt: ${formatError(error)}`, "error");
						}
					},
				});

				if (result.cancelled) {
					notifySafely(ctx, "New session cancelled; handoff aborted.", "info");
				}
			} catch (error) {
				notifySafely(ctx, `Handoff failed: ${formatError(error)}`, "error");
			}
		},
	});
}
