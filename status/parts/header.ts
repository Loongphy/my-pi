/**
 * Standalone status header widget above the editor (plus /statusline config).
 * Brings its own TPS and git tracking so it works on its own, and leaves pi's
 * built-in footer and terminal title untouched.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setupHeaderPart } from "../runtime.ts";

export default function statusHeaderPart(pi: ExtensionAPI): void {
  setupHeaderPart(pi);
}
