/**
 * Standalone token speed / TTFT tracking engine (no UI widgets or footer/title overrides).
 * Feeds the shared header if one is loaded, and emits `pi.timing:turn_metrics` on `pi.events`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureTpsFeature } from "../runtime.ts";

export default function statusTpsPart(pi: ExtensionAPI): void {
  ensureTpsFeature(pi);
}
