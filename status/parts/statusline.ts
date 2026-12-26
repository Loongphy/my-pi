/**
 * Standalone `/statusline` configuration command.
 * Saves statusline-config.json and refreshes the header/footer slots if they are loaded.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureStatuslineFeature } from "../runtime.ts";

export default function statuslineCommandPart(pi: ExtensionAPI): void {
  ensureStatuslineFeature(pi);
}
