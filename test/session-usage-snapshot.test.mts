// Regression tests for status/header.ts session usage stats: one walk yields
// both the cumulative token stats and the last request's cache rate, and a
// frame whose session did not grow reuses the previous result instead of
// copying and walking every entry again.
// run: node test/session-usage-snapshot.test.mts
import {
	computeLastCacheRate,
	computeTokenStats,
	sessionUsageSnapshot,
} from "../status/header.ts";

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

// ---------- reference implementation (the two separate walks, pre-memo) ----------

function refStats(entries: readonly any[]) {
	let totalInput = 0;
	let totalOutput = 0;
	let totalCacheRead = 0;
	let totalCacheWrite = 0;
	for (const entry of entries) {
		if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
			totalInput += entry.message.usage.input || 0;
			totalOutput += entry.message.usage.output || 0;
			totalCacheRead += entry.message.usage.cacheRead || 0;
			totalCacheWrite += entry.message.usage.cacheWrite || 0;
		}
	}
	return { totalInput, totalOutput, totalCacheRead, totalCacheWrite };
}

function refRate(entries: readonly any[]) {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
			const u = entry.message.usage;
			const cr = u.cacheRead || 0;
			const input = u.input || 0;
			const denom = cr + input;
			if (denom === 0) return null;
			return cr / denom;
		}
	}
	return null;
}

// ---------- fake context ----------

/** `countable: false` mimics a pi build whose session manager has no getEntryCount(). */
function makeCtx(entries: readonly any[], opts: { countable?: boolean; broken?: boolean } = {}) {
	const state = { entries: entries as any[], calls: 0 };
	const sessionManager: any = {
		getEntries() {
			state.calls++;
			if (opts.broken) throw new Error("session not ready");
			return [...state.entries];
		},
	};
	if (opts.countable !== false) sessionManager.getEntryCount = () => state.entries.length;
	return { ctx: { sessionManager } as any, state };
}

const msg = (usage: any, role = "assistant"): any => ({ type: "message", message: { role, usage } });
const u = (input: number, output: number, cacheRead: number, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });

// ---------- equivalent results ----------

const mixed: any[] = [
	{ type: "session" as any, id: "h" },
	msg(u(100, 20, 900, 10)),
	{ type: "model_change" } as any,
	msg(u(50, 5, 0, 0), "user"), // ignored: not an assistant
	{ type: "message", message: { role: "assistant" } } as any, // ignored: no usage
	msg(u(200, 40, 800, 0)),
	msg(u(0, 0, 0)), // last assistant with usage, denominator 0
];
const ctxMixed = makeCtx(mixed).ctx;
check("stats match the two-walk reference", JSON.stringify(computeTokenStats(ctxMixed)) === JSON.stringify(refStats(mixed)));
check("last cache rate matches the reference (denominator 0 → null)", computeLastCacheRate(ctxMixed) === refRate(mixed));
check("lastCacheRate is null when the last usage has no cache/input", computeLastCacheRate(ctxMixed) === null);

const ordinary: any[] = [msg(u(1000, 100, 3000)), msg(u(200, 10, 0)), msg(u(500, 50, 1500, 20), "user")];
const ctxOrd = makeCtx(ordinary).ctx;
check("stats: ordinary session", JSON.stringify(computeTokenStats(ctxOrd)) === JSON.stringify(refStats(ordinary)));
// A user message after the last assistant is ignored, so the rate comes from
// that assistant's own 0/(200+0).
check("last cache rate ignores later non-assistant usage", computeLastCacheRate(ctxOrd) === refRate(ordinary), String(refRate(ordinary)));

const withCache: any[] = [msg(u(1000, 100, 3000)), msg(u(500, 50, 1500, 20))];
const ctxCache = makeCtx(withCache).ctx;
check("last cache rate: 1500/(500+1500) = 0.75", computeLastCacheRate(ctxCache) === 0.75, String(computeLastCacheRate(ctxCache)));
check("last cache rate matches the reference", computeLastCacheRate(ctxCache) === refRate(withCache));

// ---------- the memo ----------

const growing: any[] = [msg(u(10, 1, 20))];
const { ctx: ctxGrow, state: stateGrow } = makeCtx(growing);
sessionUsageSnapshot(ctxGrow);
check("first frame reads the entries once", stateGrow.calls === 1, `calls=${stateGrow.calls}`);

for (let frame = 0; frame < 5; frame++) computeTokenStats(ctxGrow) + (computeLastCacheRate(ctxGrow) ?? 0);
check("unchanged session: no further reads", stateGrow.calls === 1, `calls=${stateGrow.calls}`);

// A finished turn appends an entry: the count changes, so the next frame
// recomputes exactly once and then reuses again.
growing.push(msg(u(70, 7, 90)));
check("first read after an append", JSON.stringify(computeTokenStats(ctxGrow)) === JSON.stringify(refStats(growing)));
check("append triggers one re-read", stateGrow.calls === 2, `calls=${stateGrow.calls}`);
computeTokenStats(ctxGrow);
computeLastCacheRate(ctxGrow);
check("reuse resumes after the re-read", stateGrow.calls === 2, `calls=${stateGrow.calls}`);

// A failed append pops the entry it pushed: count shrinks back, the snapshot
// is recomputed (not served from the stale same-count slot), and the values
// are correct again.
growing.pop();
check("after a pop the values revert", JSON.stringify(computeTokenStats(ctxGrow)) === JSON.stringify(refStats(growing)));
growing.push(msg(u(5, 5, 5)));
check("a different entry at the same count is not served stale", JSON.stringify(computeTokenStats(ctxGrow)) === JSON.stringify(refStats(growing)));
check("same-count case re-reads", stateGrow.calls === 4, `calls=${stateGrow.calls}`);

// A replaced session manager keeps its own snapshot.
const { ctx: ctxOther, state: stateOther } = makeCtx(ordinary);
check("a different session manager computes its own snapshot", JSON.stringify(computeTokenStats(ctxOther)) === JSON.stringify(refStats(ordinary)));
check("and does not touch the first manager", stateGrow.calls === 4, `calls=${stateGrow.calls}`);
check("...while reading its own entries once", stateOther.calls === 1, `calls=${stateOther.calls}`);

// ---------- fallbacks ----------

const { ctx: ctxNoCount, state: stateNoCount } = makeCtx(ordinary, { countable: false });
check("without getEntryCount() the values are still right", JSON.stringify(computeTokenStats(ctxNoCount)) === JSON.stringify(refStats(ordinary)));
check("without getEntryCount() it still reads once per snapshot", stateNoCount.calls === 1, `calls=${stateNoCount.calls}`);

const { ctx: ctxBroken } = makeCtx(ordinary, { broken: true });
check(
	"a session that is not ready yields the empty snapshot",
	JSON.stringify(computeTokenStats(ctxBroken)) === JSON.stringify(refStats([])) && computeLastCacheRate(ctxBroken) === null,
);

const empty = makeCtx([]).ctx;
check("empty session → zero stats, null rate", JSON.stringify(sessionUsageSnapshot(empty)) === JSON.stringify({ stats: refStats([]), lastCacheRate: null }));

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
