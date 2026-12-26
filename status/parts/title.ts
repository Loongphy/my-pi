/**
 * Standalone terminal title: `π` title, `⏎N` queued-message badge, `◉` unread dot.
 * Does not touch the status header or footer.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureTitleFeature } from "../runtime.ts";

export default function statusTitlePart(pi: ExtensionAPI): void {
  ensureTitleFeature(pi);
}
