// Version-compare + pi self-update check tests for auto-update.ts.
// run: node --experimental-strip-types test/auto-update.test.mts
import { checkForPiUpdate, isNewerVersion, parseVersion } from "../auto-update.ts";

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

// --- parseVersion --------------------------------------------------------------
check("parse plain", JSON.stringify(parseVersion("1.5.1")) === JSON.stringify({ parts: [1, 5, 1], pre: "" }));
check("parse v-prefix", parseVersion("v1.5.1")?.parts.join(".") === "1.5.1");
check("parse prerelease", parseVersion("1.5.1-beta.2")?.pre === "beta.2");
check("parse build metadata", parseVersion("1.5.1+build.7")?.pre === "");
check("parse prerelease + build", parseVersion("1.6.0-20261020.7+abc")?.pre === "20261020.7");
check("reject garbage", parseVersion("latest") === undefined);
check("reject two-part", parseVersion("1.5") === undefined);

// --- isNewerVersion -----------------------------------------------------------
check("patch bump", isNewerVersion("1.5.1", "1.5.0"));
check("minor bump", isNewerVersion("1.6.0", "1.5.9"));
check("major bump", isNewerVersion("2.0.0", "1.9.9"));
check("same version", !isNewerVersion("1.5.1", "1.5.1"));
check("older candidate", !isNewerVersion("1.4.9", "1.5.0"));
check("release beats prerelease", isNewerVersion("1.5.1", "1.5.1-beta.2"));
check("prerelease is not newer", !isNewerVersion("1.5.1-beta.2", "1.5.1"));
check("prerelease ordering", isNewerVersion("1.5.1-beta.3", "1.5.1-beta.2"));
check("newer base wins over prerelease", !isNewerVersion("1.5.1", "1.6.0-20261020.7"));
check("v-prefixed candidate", isNewerVersion("v1.5.2", "1.5.1"));
check("garbage candidate never newer", !isNewerVersion("latest", "1.5.1"));
check("garbage current never newer", !isNewerVersion("1.5.2", "dev"));

// --- checkForPiUpdate against a stubbed endpoint -------------------------------
const realFetch = globalThis.fetch;
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let seenUrl = "";
let seenUa = "";

globalThis.fetch = (async (url: string, init?: RequestInit) => {
	seenUrl = String(url);
	seenUa = String((init?.headers as Record<string, string>)?.["User-Agent"] ?? "");
	return jsonResponse({ ok: true, version: "99.0.0", packageName: "@earendil-works/pi-coding-agent" });
}) as typeof fetch;
const newer = await checkForPiUpdate();
check("detects newer release", newer?.release.version === "99.0.0", JSON.stringify(newer));
check("reports running version as current", typeof newer?.current === "string" && /^\d+\.\d+\.\d+/.test(newer.current), newer?.current);
check("hits pi.dev endpoint", seenUrl === "https://pi.dev/api/latest-version", seenUrl);
check("sends pi User-Agent", /^pi\/\d+\.\d+\.\d+/.test(seenUa), seenUa);

globalThis.fetch = (async () => jsonResponse({ ok: true, version: "0.0.1" })) as typeof fetch;
check("older release ignored", (await checkForPiUpdate()) === undefined);

globalThis.fetch = (async () => new Response("nope", { status: 500 })) as typeof fetch;
check("http error is silent", (await checkForPiUpdate()) === undefined);

globalThis.fetch = (async () => {
	throw new Error("offline");
}) as typeof fetch;
check("network error is silent", (await checkForPiUpdate()) === undefined);

globalThis.fetch = (async () => {
	throw new Error("should not be called");
}) as typeof fetch;
// pi's own startup checks treat any non-empty PI_OFFLINE as offline (not just 1/true/yes).
for (const value of ["1", "true", "false"]) {
	process.env.PI_OFFLINE = value;
	check(`PI_OFFLINE=${value} skips the request`, (await checkForPiUpdate()) === undefined);
}
delete process.env.PI_OFFLINE;

process.env.PI_SKIP_VERSION_CHECK = "1";
check("PI_SKIP_VERSION_CHECK skips the request", (await checkForPiUpdate()) === undefined);
delete process.env.PI_SKIP_VERSION_CHECK;

globalThis.fetch = realFetch;

console.log(failed === 0 ? "\n✅ auto-update OK" : `\n❌ ${failed} check(s) failed`);
if (failed > 0) process.exitCode = 1;
