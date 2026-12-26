/**
 * Status Extension — Full Suite Entry
 *
 * Loads the complete status bar suite (historical default):
 *   - Status header widget above the editor (model, cwd + git, tokens, cache rate,
 *     context usage, TPS/TTFT, working duration and queue row) via header.ts
 *   - Passive footer slot host replacing pi's built-in footer (renders other
 *     plugins' ctx.ui.setStatus() text, invisible when empty)
 *   - Animated terminal title with queue badge and unread dot (title.ts)
 *   - Token speed / TTFT engine (tps.ts) and git status watcher (git.ts)
 *   - /statusline interactive config command (statusline.ts)
 *
 * Individual pieces can also be loaded on their own via status/parts/*.ts
 * without duplicating handlers or overriding the rest of pi's UI.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setupFullSuite } from "./runtime.ts";

export default function statusSuite(pi: ExtensionAPI): void {
  setupFullSuite(pi);
}
