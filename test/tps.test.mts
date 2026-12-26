// TokenSpeedEngine + Public Timing Protocol tests.
// run: node test/tps.test.mts
import { TokenSpeedEngine, estimateTokensFromText } from "../status/tps.ts";
import {
	PI_TIMING_DIAGNOSTIC_TYPE,
	PI_TIMING_EVENTS,
	createTimingRecorder,
	extractProviderTiming,
	extractRawServerTiming,
	extractRawStreamPieces,
} from "../status/timing-protocol.ts";

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
	if (!cond) failed++;
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` → ${extra}` : ""}`);
}

// --- 1. Legacy v1 provider timing remains backwards-compatible ----------------
{
	const engine = new TokenSpeedEngine();
	engine.beginRequest(1000);
	engine.start(1000);
	check("answer rate hidden while streaming", engine.answerTps === undefined);
	engine.finish(
		{ output: 5000, reasoning: 3000 },
		{
			ttftMs: 500,
			tps: 208.33,
			tpsKind: "decode",
			decodeMs: 24000,
			turnMs: 24500,
			answerTps: 500,
			answerTokens: 2000,
			answerDecodeMs: 4000,
			thinkingUnits: 3000,
			observedUnits: 5000,
		},
		25600,
	);
	check("v1 finished decode tps", engine.tps === 208.33, String(engine.tps));
	check("v1 decode kind", engine.isWholeTurnTps === false);
	check("v1 ttft from provider", engine.ttftSec === 0.5, String(engine.ttftSec));
	check("v1 answer tps", engine.answerTps === 500, String(engine.answerTps));
	check("v1 answer tokens", engine.answerTokens === 2000, String(engine.answerTokens));
	check("v1 answer window", engine.answerDecodeMs === 4000, String(engine.answerDecodeMs));
	check("v1 not marked estimated", engine.isEstimated === false);

	// New request must clear everything.
	engine.beginRequest(30000);
	check("reset: tps cleared", engine.tps === 0, String(engine.tps));
	check("reset: answer cleared", engine.answerTps === undefined);
	check("reset: answer tokens cleared", engine.answerTokens === undefined);
	check("reset: answer window cleared", engine.answerDecodeMs === undefined);
}

// --- 2. v2 raw-facts end-to-end (StreamTimingRecorder -> extract -> engine) ---
{
	const emitted: Array<{ ch: string; data: unknown }> = [];
	const bus = { emit: (ch: string, data: unknown) => emitted.push({ ch, data }) };
	const rec = createTimingRecorder({ provider: "workbuddy-cn", model: "deepseek-v4.1-flash", events: bus });

	rec.beginWait("queue", 100);
	rec.beginAttempt(5100); // 5000 ms queue wait excluded!
	rec.markResponseHeaders(5400);
	// 20 thinking ticks over 2000 ms (5600..7500), then 20 answer ticks over 400 ms (7600..7980)
	for (let i = 0; i < 20; i++) rec.recordContent("thinking", "thinking chunk text ", 5600 + i * 100);
	for (let i = 0; i < 20; i++) rec.recordContent("text", "answer chunk text ", 7600 + i * 20);

	const msg: { usage: { output: number; reasoning: number }; diagnostics?: any[] } = {
		usage: { output: 500, reasoning: 300 },
	};
	const details = rec.attachDiagnostic(msg, { source: "client_wire", delivery: "streamed", doneAt: 8200 });
	check("v2 emitted wait_start + attempt_start", emitted.length === 2 && emitted[0].ch === PI_TIMING_EVENTS.WAIT_START && emitted[1].ch === PI_TIMING_EVENTS.ATTEMPT_START);
	check("v2 diagnostic attached", msg.diagnostics?.[0]?.type === PI_TIMING_DIAGNOSTIC_TYPE && details?.schema === 2);
	check("v2 queue_wait_ms recorded", details?.queue_wait_ms === 5000, String(details?.queue_wait_ms));
	check("v2 ttfb_ms recorded", details?.ttfb_ms === 300, String(details?.ttfb_ms));
	check("v2 ttft_ms excludes queue", details?.ttft_ms === 500, String(details?.ttft_ms));
	check("v2 decode_ms stops at last token (not doneAt)", details?.decode_ms === 2380, String(details?.decode_ms));
	check("v2 distinct_ticks", details?.distinct_ticks === 40, String(details?.distinct_ticks));

	const parsed = extractProviderTiming(msg);
	const engine = new TokenSpeedEngine();
	engine.beginRequest(100);
	engine.pauseForWait("queue", 100);
	check("live TTFT paused while queued", engine.ttftSec === 0, String(engine.ttftSec));
	engine.beginAttempt(5100);
	engine.finish(msg.usage, parsed, 8100, 8200);

	check("v2 engine source is client_wire", engine.timingSource === "client_wire", engine.timingSource);
	check("v2 engine ttft is 0.5s (queue excluded)", engine.ttftSec === 0.5, String(engine.ttftSec));
	check("v2 engine blended decode tps", engine.tpsKind === "decode" && engine.tps > 200 && engine.tps < 215, String(engine.tps));
	check("v2 engine computes answerTps centrally", engine.answerTps !== undefined && engine.answerTps > 470 && engine.answerTps < 520, String(engine.answerTps));
	check("v2 engine answerTokens", engine.answerTokens === 200, String(engine.answerTokens));
	check("v2 engine answerDecodeMs", engine.answerDecodeMs === 380, String(engine.answerDecodeMs));
}

// --- 3. Scenario A: 2-chunk buffered flush spanning > 250 ms MUST be caught ---
{
	const engine = new TokenSpeedEngine();
	engine.beginRequest(1000);
	engine.start(1000);
	// Two bursts 300 ms apart (> old 250 ms cliff!), 800 tokens total
	engine.recordBlockDelta("text", 0, "a".repeat(1600), 5000);
	engine.recordBlockDelta("text", 0, "b".repeat(1600), 5300);
	engine.finish({ output: 800 }, undefined, 4300, 5350);
	check("Scenario A (>250ms 2-burst): downgraded to turn", engine.isWholeTurnTps === true, engine.tpsKind);
	check("Scenario A (>250ms 2-burst): no 2667 t/s phantom", engine.tps > 150 && engine.tps < 220, String(engine.tps));
}

// --- 4. Real hy4flash-free 258 ms outlier: BOTH variants handled cleanly ------
{
	// Variant A: 2-burst flush (thinking burst at 4113ms, tool burst at 4371ms)
	const engine = new TokenSpeedEngine();
	engine.beginRequest(0);
	engine.start(0);
	engine.recordBlockDelta("thinking", 0, "x".repeat(1337), 4113);
	engine.recordBlockDelta("toolcall", 1, '{"command":"echo hi"}', 4371);
	engine.finish({ output: 385, reasoning: 313 }, undefined, 4376, 4376);
	check("hy4flash 258ms 2-burst: whole-turn", engine.isWholeTurnTps === true, engine.tpsKind);
	check("hy4flash 258ms 2-burst: ~88 t/s (not 1492)", engine.tps > 80 && engine.tps < 95, String(engine.tps));

	// Variant B: head-buffered thinking (313 units in tick 1) + 70 tool units streamed over 20 ticks in 258ms
	const engine2 = new TokenSpeedEngine();
	engine2.beginRequest(0);
	engine2.start(0);
	engine2.recordBlockDelta("thinking", 0, "x".repeat(1252), 4113); // 313 units
	for (let i = 1; i <= 20; i++) {
		engine2.recordBlockDelta("toolcall", 1, "abc,def:ghi;", 4113 + Math.round((258 * i) / 20)); // 3.75 units * 20 = 75 units
	}
	engine2.finish({ output: 385, reasoning: 313 }, undefined, 4376, 4376);
	check("hy4flash head-buffered: recovers true decode speed", engine2.tpsKind === "decode", engine2.tpsKind);
	check("hy4flash head-buffered: ~288 t/s (not 1492)", engine2.tps > 260 && engine2.tps < 320, String(engine2.tps));
}

// --- 5. Mid/tail giant buffered flush caught even with >= 5 ticks -------------
{
	const engine = new TokenSpeedEngine();
	engine.beginRequest(1000);
	engine.start(1000);
	for (let i = 0; i < 5; i++) engine.recordBlockDelta("text", 0, "hi ", 2000 + i * 20); // tiny trickle
	engine.recordBlockDelta("text", 0, "word ".repeat(240), 2120); // giant 300-token tail burst!
	engine.finish({ output: 310 }, undefined, 1150, 2150);
	check("tail burst: rejected as whole-turn", engine.isWholeTurnTps === true, engine.tpsKind);
}

// --- 6. Scenario B: Short real streaming reply (50 tok @ 400 t/s = 125 ms) ----
{
	const engine = new TokenSpeedEngine();
	engine.beginRequest(1000);
	engine.start(1000);
	// 25 evenly-spaced ticks over 120 ms (2 tok/tick -> 48 net tokens / 0.12s = 400 t/s)
	for (let i = 0; i < 25; i++) engine.recordBlockDelta("text", 0, "abcd efgh", 2500 + i * 5);
	engine.finish({ output: 50 }, undefined, 1650, 2650);
	check("Scenario B short real stream: stays decode (not ~25 t/s)", engine.tpsKind === "decode", engine.tpsKind);
	check("Scenario B short real stream: accurate ~400 t/s", engine.tps > 380 && engine.tps < 420, String(engine.tps));
}

// --- 7. Tool-call JSON coverage calibration (fixes 10.3% false downgrades) ----
{
	const engine = new TokenSpeedEngine();
	engine.beginRequest(1000);
	engine.start(1000);
	engine.recordBlockStart("toolcall", 0, "bash", 2500);
	const payload = '{"command":"git status --short && rg -n \\"foo\\" src/"}';
	const step = 4;
	let t = 2508;
	for (let i = 0; i < payload.length; i += step) {
		engine.recordBlockDelta("toolcall", 0, payload.slice(i, i + step), t);
		t += 12;
	}
	engine.recordBlockEnd("toolcall", 0, "bash" + payload, t + 300); // delayed end chunk
	engine.finish({ output: 62 }, undefined, 2000, t + 320);
	check("toolcall JSON: NOT falsely downgraded by coverage<0.5", engine.tpsKind === "decode", engine.tpsKind);
	check("toolcall JSON: end chunk excluded from decodeMs", engine.decodeMs < 250, String(engine.decodeMs));
}

// --- 8. Scenario C: Same-frame coalescing & wire-event precedence -------------
{
	// 10 deltas squashed into 0.5 ms coalesce into 1 tick -> never spoof decode
	const engine = new TokenSpeedEngine();
	engine.beginRequest(1000);
	engine.start(1000);
	for (let i = 0; i < 10; i++) engine.recordBlockDelta("text", 0, "hello world ", 2000 + i * 0.05);
	engine.finish({ output: 40 }, undefined, 1020, 2020);
	check("Scenario C same-frame squash: 1 distinct tick", engine.distinctTicks === 1, String(engine.distinctTicks));
	check("Scenario C same-frame squash: downgraded to turn", engine.isWholeTurnTps === true, engine.tpsKind);

	// Wire track (`provider_stream_event`) beats backpressured `message_update`!
	const engine2 = new TokenSpeedEngine();
	engine2.beginRequest(1000);
	engine2.start(1000);
	// Wire arrivals were steady: 20 ticks over 380 ms (1500..1880)
	for (let i = 0; i < 20; i++) engine2.recordWireChunk("text", "word ", 1500 + i * 20);
	// TUI was frozen until 1875 ms, so all 20 message_update deltas drained in 5 ms!
	for (let i = 0; i < 20; i++) engine2.recordBlockDelta("text", 0, "word ", 1875 + i * 0.2);
	engine2.finish({ output: 40 }, undefined, 900, 1900);
	check("Scenario C wire track wins over TUI lag", engine2.timingSource === "client_wire" && engine2.tpsKind === "decode", `${engine2.timingSource}/${engine2.tpsKind}`);
	check("Scenario C wire decodeMs = 380ms (not 4ms)", Math.abs(engine2.decodeMs - 380) < 1, String(engine2.decodeMs));
	check("Scenario C wire tps ~100 t/s", engine2.tps > 95 && engine2.tps < 108, String(engine2.tps));
}

// --- 9. Absent usage (≈ estimated mode): burst & single-chunk fixed -----------
{
	// Single-chunk estimated snapshot sets BOTH isEstimated AND isWholeTurnTps!
	const engine = new TokenSpeedEngine();
	engine.beginRequest(1000);
	engine.start(1000);
	engine.recordBlockDelta("text", 0, "hello world, this is a test of the estimate", 1500);
	engine.finish(undefined, undefined, 1200, 2200);
	check("estimated snapshot: isEstimated", engine.isEstimated === true);
	check("estimated snapshot: isWholeTurnTps (gets ~ prefix)", engine.isWholeTurnTps === true);
	check("estimated snapshot: tokens calibrated", engine.tokenCount === estimateTokensFromText("hello world, this is a test of the estimate"), String(engine.tokenCount));
	check("estimated snapshot: rate > 0", engine.tps > 0 && engine.tps < 50, String(engine.tps));

	// Buffered 2-ms burst in estimated mode must NOT produce ≈100000 t/s!
	const engine2 = new TokenSpeedEngine();
	engine2.beginRequest(1000);
	engine2.start(1000);
	engine2.recordBlockDelta("text", 0, "word ".repeat(200), 2000);
	engine2.recordBlockDelta("text", 0, "word ".repeat(200), 2002);
	engine2.finish(undefined, undefined, 1010, 2010);
	check("estimated burst: downgraded to turn", engine2.isWholeTurnTps === true, engine2.tpsKind);
	check("estimated burst: no 100000 t/s phantom", engine2.tps < 1000, String(engine2.tps));
}

// --- 10. Short prefill-dominated stream vs sub-8 ack --------------------------
{
	// 4 tokens ("READ-DONE") -> hidden, TTFT kept
	const ack = new TokenSpeedEngine();
	ack.beginRequest(1000);
	ack.start(1000);
	ack.finish(
		{ output: 4, reasoning: 0 },
		{ ttftMs: 848, tps: 4.1, tpsKind: "turn", decodeMs: 128, turnMs: 976, outputTokens: 4 },
		976,
	);
	check("ack (<8 tok): final rate hidden", ack.tps === 0, String(ack.tps));
	check("ack (<8 tok): ttft kept", ack.ttftSec === 0.848, String(ack.ttftSec));

	// 12 tokens streamed in 30 ms after 2500 ms prefill -> hidden (avoid misleading ~4.7 t/s!)
	const tinyFast = new TokenSpeedEngine();
	tinyFast.beginRequest(1000);
	tinyFast.start(1000);
	for (let i = 0; i < 6; i++) tinyFast.recordBlockDelta("text", 0, "ab cd ", 3500 + i * 6); // 30 ms
	tinyFast.finish({ output: 12 }, undefined, 2550, 3550);
	check("short fast prefill-dominated (<60ms, 12 tok): hidden (not ~4.7 t/s)", tinyFast.tps === 0 && tinyFast.tpsKind === "none", `${tinyFast.tps}/${tinyFast.tpsKind}`);
	check("short fast prefill-dominated: TTFT preserved", tinyFast.ttftSec === 2.5, String(tinyFast.ttftSec));
}

// --- 11. Server-authoritative timing & raw chunk server extractors ------------
{
	const engine = new TokenSpeedEngine();
	engine.beginRequest(1000);
	engine.start(1000);
	// Even with 1 tick & 30ms client decode, Ollama/llama.cpp server timing wins!
	const srv = extractRawServerTiming({ timings: { predicted_ms: 40, predicted_n: 20, predicted_per_second: 500, prompt_ms: 120 } });
	check("extractRawServerTiming llama.cpp", srv?.serverTps === 500 && srv?.serverDecodeMs === 40);
	if (srv) engine.recordServerTiming(srv);
	engine.recordWireChunk("text", "a".repeat(80), 1120);
	engine.finish({ output: 20 }, undefined, 160, 1160);
	check("server timing: source is server", engine.timingSource === "server", engine.timingSource);
	check("server timing: trusted even on 1 tick", engine.tpsKind === "decode" && engine.tps === 500, `${engine.tpsKind}/${engine.tps}`);

	const groqSrv = extractRawServerTiming({ x_groq: { usage: { completion_time: 0.25, prompt_time: 0.1, completion_tokens: 200 } } });
	check("extractRawServerTiming groq", groqSrv?.serverDecodeMs === 250 && groqSrv?.serverTtftMs === 100);
	const ollamaSrv = extractRawServerTiming({ eval_duration: 500_000_000, prompt_eval_duration: 100_000_000, eval_count: 50 });
	check("extractRawServerTiming ollama", ollamaSrv?.serverDecodeMs === 500 && ollamaSrv?.serverTps === 100);

	// Devin legacy buffered diagnostic MUST NOT treat collapsed server_decode_ms as unbuffered server rate!
	const devinMsg = {
		diagnostics: [{
			type: "devin_timing",
			timestamp: Date.now(),
			details: { ttft_ms: 6000, decode_ms: 80, turn_ms: 6080, output_tokens: 150, tps: 24.67, server_decode_ms: 50, server_tps: 3000 },
		}],
	};
	const devinEngine = new TokenSpeedEngine();
	devinEngine.beginRequest(1000);
	devinEngine.finish({ output: 150 }, extractProviderTiming(devinMsg), 6100, 7100);
	check("devin buffered: stays whole-turn (~24.67, not 3000)", devinEngine.isWholeTurnTps === true && devinEngine.tps === 24.67, `${devinEngine.tpsKind}/${devinEngine.tps}`);
}

// --- 12. Interleaved thinking + answer phase tracking -------------------------
{
	const rec = createTimingRecorder();
	rec.beginAttempt(1000);
	// Thinking seg 1: 1500..2500 (1000ms)
	for (let i = 0; i < 10; i++) rec.recordContent("thinking", "think1 ", 1500 + i * 100);
	// Answer seg 1: 2600..3000 (400ms, 10 ticks)
	for (let i = 0; i < 10; i++) rec.recordContent("text", "ans1 ", 2600 + i * 40);
	// Thinking seg 2: 3100..5100 (2000ms — MUST NOT leak into answer_active_ms!)
	for (let i = 0; i < 10; i++) rec.recordContent("thinking", "think2 ", 3100 + i * 200);
	// Answer seg 2: 5200..5600 (400ms, 10 ticks)
	for (let i = 0; i < 10; i++) rec.recordContent("text", "ans2 ", 5200 + i * 40);

	const details = rec.buildDiagnosticDetails({ output: 1000, reasoning: 600 }, { doneAt: 5700 });
	check("interleaved: answer_active_ms excludes middle thinking", details.answer_active_ms === 720, String(details.answer_active_ms));
	check("interleaved: answer_ticks", details.answer_ticks === 20, String(details.answer_ticks));
}

// --- 13. Raw stream piece extractors across built-in Pi APIs ------------------
{
	const oai = extractRawStreamPieces("openai-completions", { choices: [{ delta: { reasoning_content: "hmm", content: "hi" } }] });
	check("extract openai-completions", oai.length === 2 && oai[0].kind === "thinking" && oai[1].kind === "text");
	const ant = extractRawStreamPieces("anthropic-messages", { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"a":1}' } });
	check("extract anthropic toolcall", ant.length === 1 && ant[0].kind === "toolcall");
	const resp = extractRawStreamPieces("openai-responses", { type: "response.output_text.delta", delta: "ok" });
	check("extract openai-responses", resp.length === 1 && resp[0].kind === "text");
	const gem = extractRawStreamPieces("google-generative-ai", { candidates: [{ content: { parts: [{ text: "t", thought: true }, { text: "a" }] } }] });
	check("extract google-generative-ai", gem.length === 2 && gem[0].kind === "thinking" && gem[1].kind === "text");
}

// --- 14. Status header rendering (one rate, ~ and ≈ prefixes) -----------------
{
	const { buildStatusHeader, modelDisplayName } = await import("../status/header.ts");
	const theme = { fg: (_color: string, text: string) => text } as any;
	const pi = { getThinkingLevel: () => "max" } as any;
	const ctx = {
		cwd: "/tmp/work",
		model: { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "workbuddy-cn", reasoning: true, contextWindow: 1_000_000 },
		getContextUsage: () => null,
	} as any;
	const config = {
		model: true, currentDir: true, gitBranch: false, tokenStats: false,
		cacheRate: false, contextUsage: false, tokenSpeed: true, ttft: true, thinking: true,
	};
	const engine = new TokenSpeedEngine();
	engine.beginRequest();
	engine.start();
	engine.finish(
		{ output: 5000, reasoning: 3000 },
		{ tps: 208.33, tpsKind: "decode", decodeMs: 24000, answerTps: 500, answerTokens: 2000, answerDecodeMs: 4000, thinkingUnits: 3000, observedUnits: 5000 },
		25600,
	);
	check("model display: name wins", modelDisplayName({ id: "wire-id", name: "Readable Name", label: "note" }) === "Readable Name");
	check("model display: label fallback", modelDisplayName({ id: "wire-id", label: "Readable Label" }) === "Readable Label");
	check("model display: id fallback", modelDisplayName({ id: "wire-id" }) === "wire-id");
	const line = (width?: number) =>
		buildStatusHeader(pi, ctx, { gitStatus: null, tokenSpeedEngine: engine }, config as any, theme, width)[0] ?? "";
	for (const width of [undefined, 140, 80]) {
		const rendered = line(width);
		check(`header${width ? ` @${width}` : ""}: blended rate`, rendered.includes("208 t/s"), rendered);
		check(`header${width ? ` @${width}` : ""}: no answer segment`, !rendered.includes("ans"), rendered);
		check(`header${width ? ` @${width}` : ""}: readable model name`, rendered.includes("DeepSeek V4.1 Flash") && !rendered.includes("deepseek-v4.1-flash"), rendered);
	}
}

// --- 15. status/index.ts extension wiring: CacheWarmer guard & pi.events ------
{
	const { default: statusExtension } = await import("../status/index.ts");
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const busListeners = new Map<string, Array<(data: unknown) => void>>();
	const emittedMetrics: any[] = [];
	const mockPi = {
		on: (event: string, fn: any) => {
			const arr = handlers.get(event) ?? [];
			arr.push(fn);
			handlers.set(event, arr);
		},
		events: {
			on: (ch: string, fn: (data: unknown) => void) => {
				const arr = busListeners.get(ch) ?? [];
				arr.push(fn);
				busListeners.set(ch, arr);
				return () => {};
			},
			emit: (ch: string, data: unknown) => {
				if (ch === PI_TIMING_EVENTS.TURN_METRICS) emittedMetrics.push(data);
				for (const fn of busListeners.get(ch) ?? []) fn(data);
			},
		},
		registerCommand: () => {},
		getThinkingLevel: () => "max",
		exec: async () => ({ code: 1, stdout: "", stderr: "" }),
	} as any;
	const mockCtx = {
		hasUI: false,
		cwd: "/tmp",
		model: { id: "m", provider: "p", reasoning: true, contextWindow: 1000 },
		hasPendingMessages: () => false,
		getContextUsage: () => null,
		ui: {
			setTitle: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setWorkingMessage: () => {},
			setWorkingVisible: () => {},
			setWorkingIndicator: () => {},
			onTerminalInput: () => () => {},
		},
	} as any;
	statusExtension(mockPi);
	const fire = async (ev: string, payload: any = {}) => {
		for (const fn of handlers.get(ev) ?? []) await fn(payload, mockCtx);
	};

	// Simulate a complete turn emitting pi.timing v2 + outbound turn_metrics
	await fire("turn_start");
	mockPi.events.emit(PI_TIMING_EVENTS.WAIT_START, { provider: "p", model: "m", reason: "queue", at: 100 });
	mockPi.events.emit(PI_TIMING_EVENTS.ATTEMPT_START, { provider: "p", model: "m", attempt: 2, at: 5100 });
	await fire("message_start", { message: { role: "assistant", timestamp: Date.now() } });
	await fire("message_end", {
		message: {
			role: "assistant",
			provider: "p",
			model: "m",
			usage: { output: 100, reasoning: 0 },
			diagnostics: [{
				type: PI_TIMING_DIAGNOSTIC_TYPE,
				timestamp: Date.now(),
				details: { schema: 2, source: "client_wire", delivery: "streamed", ttft_ms: 400, decode_ms: 250, turn_ms: 650, distinct_ticks: 25, first_chunk_share: 0.04, observed_units: 100, complete: true },
			}],
		},
	});
	check("status/index emits pi.timing:turn_metrics", emittedMetrics.length === 1 && emittedMetrics[0].tpsKind === "decode" && emittedMetrics[0].ttftMs === 400, JSON.stringify(emittedMetrics[0]));

	// Now while IDLE (after message_end), CacheWarmer fires before_provider_request + provider_stream_event.
	// It must NOT clobber state or start a stray ttftTimer (checked by verifying process exits cleanly without hanging!).
	await fire("before_provider_request", { payload: { max_tokens: 1 } });
	await fire("provider_stream_event", { api: "openai-completions", provider: "p", model: "m", data: { choices: [{ delta: { content: "x" } }] } });
	// Tear down cleanly so no intervals linger.
	await fire("session_shutdown");
	check("CacheWarmer idle before_provider_request ignored safely", emittedMetrics.length === 1);
}

if (failed > 0) {
	console.error(`\n${failed} tps check(s) failed`);
	process.exit(1);
}
console.log("\ntps tests passed (protocol + engine + header)");
