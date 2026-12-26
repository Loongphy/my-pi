/**
 * Token Speed Engine — Unified TPS + TTFT Estimator
 *
 * Single source of truth for token-speed computation across all Pi providers.
 *
 * Design — Facts vs Policy:
 *   - Providers report raw monotonic facts via `pi.timing` (schema v2) and live
 *     lifecycle signals on `pi.events` (`pi.timing:wait_start`,
 *     `pi.timing:attempt_start`).
 *   - Built-in Pi APIs without `pi.timing` are observed at the wire layer via
 *     `provider_stream_event` (BEFORE `EventStream` queuing and TUI rendering),
 *     with `message_update` as universal fallback.
 *   - All rate math, burst/head-buffer handling, phase splitting, and fallback
 *     degradation live here so providers never duplicate or drift on heuristics.
 *
 * Statistical estimator (replaces the brittle 250 ms cliff):
 *   1. Server-authoritative timing (`source: "server"` or llama.cpp / Ollama /
 *      Groq / Cerebras chunk timings) wins directly.
 *   2. Arrivals within 1 ms are coalesced into distinct ticks `T_1..T_K`.
 *      A decode rate requires `K >= 5` distinct ticks and `decode_ms >= 60 ms`
 *      (enforced across ALL window lengths — catches 2–3 chunk buffered flushes
 *      even at 300 ms while letting genuine 100–240 ms short streams pass).
 *   3. Net decode tokens deduct tick 1: `N_net = N - max(1, N * w_1)`.
 *      This simultaneously fixes the fencepost `N/(N-1)` overestimate on short
 *      streams AND removes head-buffering inflation when tick 1 flushed a batch.
 *   4. Mid/tail giant flushes (`max_tail_chunk_share / (1 - w_1) > 0.65` for
 *      `N >= 24`) are rejected as buffered.
 *   5. Unmeasurable decode degrades cleanly:
 *        - `< 8` tokens → hide TPS (TTFT only)
 *        - Short fast stream (`< 32` tokens, `< 60 ms` / `< 5` ticks, prefill
 *          > 80% of turn, not buffered) → hide TPS (TTFT only; avoids `~5 t/s`)
 *        - Truly buffered / hidden-reasoning / single-chunk / large unstreamed
 *          reply → whole-turn `~t/s`.
 */

import {
	StreamTimingRecorder,
	estimateTokensFromText,
	textUnits,
	type ExtractedServerTiming,
	type ProviderTiming,
	type TimingContentKind,
	type TimingDelivery,
	type TimingKind,
	type TimingSnapshot,
	type TimingSource,
	type TimingTurnMetricsEvent,
	type TimingWaitReason,
} from "./timing-protocol.ts";

export {
	estimateTokensFromText,
	textUnits,
	type ProviderTiming,
	type TimingContentKind,
	type TimingDelivery,
	type TimingKind,
	type TimingSource,
	type TimingTurnMetricsEvent,
	type TimingWaitReason,
};

export interface UsageSnapshot {
	output?: number;
	reasoning?: number;
}

interface BlockStats {
	chars: number;
	units: number;
	/** The block has delivered streamed content, so its end event is bookkeeping. */
	delivered?: boolean;
}

interface TokenSample {
	at: number;
	tokens: number;
}

// Project a Unix epoch timestamp (e.g. AssistantMessage.timestamp) onto the
// monotonic `performance.now()` timeline. Synthetic small timestamps used by
// unit tests (< 1e12) pass through unchanged.
function toMonotonicCoord(ts: number): number {
	if (ts >= 1e12) {
		const ageMs = Date.now() - ts;
		return performance.now() - ageMs;
	}
	return ts;
}

export class TokenSpeedEngine {
	private _waiting = false;
	private _pausedForWait = false;
	private _waitReason: TimingWaitReason | undefined;
	private _isStreaming = false;
	private _finished = false;

	/** Monotonic request/attempt start (`performance.now()`, or synthetic test clock). */
	private _hasRequestStart = false;
	private _requestStartAt = 0;
	private _finishedAt = 0;
	private _durationMs: number | undefined;
	private _sawHttpRetry = false;

	// Two parallel monotonic arrival recorders:
	//   - _wireRecorder: fed by `provider_stream_event` (pre-EventStream, pre-TUI)
	//   - _eventRecorder: fed by `message_update` (universal fallback)
	private _wireRecorder = new StreamTimingRecorder({ tickCoalesceMs: 1 });
	private _eventRecorder = new StreamTimingRecorder({ tickCoalesceMs: 1 });
	private _wireServerTiming: ExtractedServerTiming | undefined;

	// Block-level normalized content accounting (from `message_update`).
	private _charCount = 0;
	private _units = 0;
	private _approxTokenCount = 0;
	private _realOutputTokens = 0;
	private _reasoningTokens = 0;
	private _blocks = new Map<string, BlockStats>();
	private _kindUnits: Record<TimingContentKind, number> = { text: 0, thinking: 0, toolcall: 0 };
	private _toolCallIndices = new Set<number>();

	// Live streaming sliding-window samples (uses wire samples when available, else event samples).
	private _wireSamples: TokenSample[] = [];
	private _wireApproxTokens = 0;
	private _eventSamples: TokenSample[] = [];

	// Resolved final turn metrics (frozen in finish()).
	private _finalSource: TimingSource = "client_events";
	private _finalDelivery: TimingDelivery | undefined;
	private _finalTtftMs = 0;
	private _finalDecodeMs = 0;
	private _finalTurnMs = 0;
	private _finalQueueWaitMs: number | undefined;
	private _finalTtfbMs: number | undefined;
	private _finalTps = 0;
	private _finalTpsKind: TimingKind | "none" = "none";
	private _finalDistinctTicks = 0;
	private _finalAnswerTps: number | undefined;
	private _finalAnswerTokens: number | undefined;
	private _finalAnswerDecodeMs: number | undefined;

	// Estimator thresholds (single source of truth).
	private readonly LIVE_WINDOW_MS = 1500;
	private readonly LIVE_MIN_ELAPSED_MS = 200;
	private readonly LIVE_MIN_TICKS = 3;
	private readonly SAMPLE_COMPACTION_THRESHOLD = 5000;
	private readonly MIN_FINAL_TPS_TOKENS = 8;
	private readonly MIN_DECODE_WINDOW_MS = 60;
	private readonly MIN_DISTINCT_TICKS = 5;
	private readonly MIN_NET_DECODE_TOKENS = 6;
	private readonly MIN_NET_DECODE_SHARE = 0.15;
	private readonly MAX_TAIL_BURST_RATIO = 0.65;
	private readonly SUBSTANTIAL_OUTPUT_TOKENS = 32;
	private readonly TOOLCALL_WRAPPER_TOKEN_ALLOWANCE = 12;

	get isWaiting(): boolean { return this._waiting; }
	get isPausedForWait(): boolean { return this._pausedForWait; }
	get waitReason(): TimingWaitReason | undefined { return this._waitReason; }
	get isStreaming(): boolean { return this._isStreaming; }
	get hasFirstContent(): boolean {
		return this._wireRecorder.hasContent || this._eventRecorder.hasContent;
	}

	/** True when `tps` is a whole-turn rate (`~` marker), not a decode-window rate. */
	get isWholeTurnTps(): boolean {
		return this._finished && this._finalTpsKind === "turn";
	}

	/** Final rate kind (`"decode" | "turn" | "none"`). */
	get tpsKind(): TimingKind | "none" {
		return this._finished ? this._finalTpsKind : (this.tps > 0 ? "decode" : "none");
	}

	/** Authoritative source behind the final metrics. */
	get timingSource(): TimingSource { return this._finalSource; }

	/** Distinct arrival ticks (>1 ms apart) used for the final rate. */
	get distinctTicks(): number {
		if (this._finished) return this._finalDistinctTicks;
		return this._activeLiveRecorder().distinctTicks;
	}

	/**
	 * Visible-answer TPS (text + tool-call arguments, thinking excluded).
	 * Computed automatically for reasoning turns whenever answer phase has
	 * enough ticks & tokens — works for all providers, not just WorkBuddy.
	 */
	get answerTps(): number | undefined {
		return this._finished ? this._finalAnswerTps : undefined;
	}

	/** Output tokens behind `answerTps` (output − reasoning), when reported. */
	get answerTokens(): number | undefined {
		return this._finished ? this._finalAnswerTokens : undefined;
	}

	/** Active visible-answer duration (ms) behind `answerTps`. */
	get answerDecodeMs(): number | undefined {
		return this._finished ? this._finalAnswerDecodeMs : undefined;
	}

	/** Final rate is based on the character estimate because usage.output was absent. */
	get isEstimated(): boolean {
		return this._finished && this._realOutputTokens <= 0;
	}

	/** Best token count available: provider usage when finished, otherwise the estimate. */
	get tokenCount(): number {
		if (this._finished && this._realOutputTokens > 0) return this._realOutputTokens;
		return Math.max(this._approxTokenCount, this._wireApproxTokens);
	}

	/** Decode elapsed ms (first content -> last content). Frozen at finish(). */
	get elapsedMs(): number {
		if (this._finished) return this._finalDecodeMs;
		const rec = this._activeLiveRecorder();
		if (!rec.hasContent) return 0;
		return Math.max(0, performance.now() - rec.firstContentAt);
	}
	get elapsedSeconds(): number { return this.elapsedMs / 1000; }

	/** Decode window (ms): frozen final value after finish(), live span while streaming. */
	get decodeMs(): number {
		if (this._finished) return this._finalDecodeMs;
		const rec = this._activeLiveRecorder();
		if (!rec.hasContent) return 0;
		return Math.max(0, rec.lastContentAt - rec.firstContentAt);
	}

	/** Whole-turn window (ms): winning attempt start -> last content (or done). */
	get turnMs(): number {
		if (this._finished) return this._finalTurnMs;
		if (!this._hasRequestStart) return 0;
		return Math.max(0, performance.now() - this._requestStartAt);
	}

	/**
	 * TTFT in seconds.
	 *
	 * Paused in queue/ratelimit wait: 0 (never counts queue waits as TTFT).
	 * Waiting: live count-up from the winning attempt start.
	 * Streaming: frozen at the first wire/content arrival.
	 * Finished: resolved authoritative TTFT.
	 */
	get ttftSec(): number {
		if (this._finished) return this._finalTtftMs / 1000;
		if (this._pausedForWait) return 0;
		const rec = this._activeLiveRecorder();
		if (rec.hasContent) {
			if (!this._hasRequestStart) return 0;
			return Math.max(0, rec.firstContentAt - this._requestStartAt) / 1000;
		}
		if ((this._waiting || this._isStreaming) && this._hasRequestStart) {
			return Math.max(0, performance.now() - this._requestStartAt) / 1000;
		}
		return 0;
	}

	/**
	 * Tokens per second.
	 *
	 * During streaming: smooth sliding-window estimate (suppressed for the
	 * first 200 ms / 3 ticks to avoid millisecond-1 spikes; decays to 0 on
	 * sustained stalls instead of jumping back to historical average).
	 * After finish(): unified estimator over server / wire / event facts.
	 */
	get tps(): number {
		if (this._finished) return this._finalTps;
		if (this._pausedForWait) return 0;

		const useWire = this._wireRecorder.hasContent;
		const rec = useWire ? this._wireRecorder : this._eventRecorder;
		if (!rec.hasContent) return 0;
		if (rec.distinctTicks < this.LIVE_MIN_TICKS) return 0;

		const now = performance.now();
		const elapsed = Math.max(0, now - rec.firstContentAt);
		if (elapsed < this.LIVE_MIN_ELAPSED_MS) return 0;

		if (elapsed < this.LIVE_WINDOW_MS) {
			const snap = rec.snapshot(now);
			const approx = useWire ? this._wireApproxTokens : this._approxTokenCount;
			const firstTokens = Math.max(1, approx * (snap.firstChunkShare ?? 0));
			const net = Math.max(0, approx - firstTokens);
			return net > 0 ? net / (elapsed / 1000) : 0;
		}

		const samples = useWire ? this._wireSamples : this._eventSamples;
		const windowStart = now - this.LIVE_WINDOW_MS;
		let windowTokens = 0;
		for (let i = samples.length - 1; i >= 0; i--) {
			if (samples[i].at < windowStart) break;
			windowTokens += samples[i].tokens;
		}
		if (windowTokens === 0) return 0;
		return windowTokens / (this.LIVE_WINDOW_MS / 1000);
	}

	/** Overall average TPS (retained for backwards compatibility). */
	get tps_avg(): number {
		const sec = this.elapsedSeconds;
		return sec === 0 ? 0 : this.tokenCount / sec;
	}

	/** Snapshot suitable for emitting on `pi.events` (`pi.timing:turn_metrics`). */
	toTurnMetrics(meta?: { provider?: string; model?: string }): TimingTurnMetricsEvent {
		return {
			provider: meta?.provider,
			model: meta?.model,
			source: this._finalSource,
			delivery: this._finalDelivery,
			ttftMs: Math.round(this._finalTtftMs * 10) / 10,
			decodeMs: Math.round(this._finalDecodeMs * 10) / 10,
			turnMs: Math.round(this._finalTurnMs * 10) / 10,
			queueWaitMs: this._finalQueueWaitMs,
			ttfbMs: this._finalTtfbMs,
			outputTokens: this.tokenCount,
			reasoningTokens: this._reasoningTokens > 0 ? this._reasoningTokens : undefined,
			tps: Math.round(this._finalTps * 100) / 100,
			tpsKind: this._finalTpsKind,
			isEstimated: this.isEstimated,
			distinctTicks: this._finalDistinctTicks,
			answerTps: this._finalAnswerTps,
			answerTokens: this._finalAnswerTokens,
			answerDecodeMs: this._finalAnswerDecodeMs,
		};
	}

	// ── Lifecycle hooks ──────────────────────────────────────────────────────

	/**
	 * Call on `before_provider_request` (only while an assistant turn is active).
	 * Enters waiting phase so live TTFT starts counting and previous turn metrics clear.
	 */
	beginRequest(at = performance.now()): void {
		const monoAt = toMonotonicCoord(at);
		this.resetTurnStats();
		this._hasRequestStart = true;
		this._requestStartAt = monoAt;
		this._waiting = true;
		this._pausedForWait = false;
		this._waitReason = undefined;
		this._isStreaming = false;
		this._finished = false;
		this._wireRecorder.beginAttempt(monoAt, false);
		this._eventRecorder.beginAttempt(monoAt, false);
	}

	/** Backwards-compatible alias for `beginRequest`. */
	recordHttpRequest(at = performance.now()): void {
		this.beginRequest(at);
	}

	/**
	 * Call on `pi.timing:wait_start` (capacity queue, rate-limit reset, lock, retry backoff).
	 * Pauses the live TTFT display so queue waits never impersonate model TTFT.
	 */
	pauseForWait(reason: TimingWaitReason, at = performance.now()): void {
		if (this._finished || this.hasFirstContent) return;
		const monoAt = toMonotonicCoord(at);
		this._pausedForWait = true;
		this._waitReason = reason;
		this._waiting = true;
		this._wireRecorder.beginWait(reason, monoAt);
		this._eventRecorder.beginWait(reason, monoAt);
	}

	/** Call on `pi.timing:wait_end`. */
	resumeFromWait(at = performance.now()): void {
		const monoAt = toMonotonicCoord(at);
		this._pausedForWait = false;
		this._waitReason = undefined;
		this._wireRecorder.endWait(monoAt);
		this._eventRecorder.endWait(monoAt);
	}

	/**
	 * Call on `pi.timing:attempt_start` when a provider actually sends an upstream HTTP
	 * attempt (after any queue/rate-limit/auth/lock wait). Re-anchors live TTFT cleanly
	 * to the winning attempt without waiting for `message_end`.
	 */
	beginAttempt(at = performance.now()): void {
		const monoAt = toMonotonicCoord(at);
		this.resetTurnStats();
		this._hasRequestStart = true;
		this._requestStartAt = monoAt;
		this._waiting = true;
		this._pausedForWait = false;
		this._waitReason = undefined;
		this._isStreaming = false;
		this._finished = false;
		this._wireRecorder.beginAttempt(monoAt, false);
		this._eventRecorder.beginAttempt(monoAt, false);
	}

	/** Call on `after_provider_response`. Tracks TTFB and detects built-in SDK retries. */
	recordHttpResponse(status: number, at = performance.now()): void {
		if (this._finished) return;
		const monoAt = toMonotonicCoord(at);
		if (status >= 200 && status < 300) {
			this._wireRecorder.markResponseHeaders(monoAt);
			this._eventRecorder.markResponseHeaders(monoAt);
		} else if (status === 429 || status >= 500) {
			this._sawHttpRetry = true;
		}
	}

	/**
	 * Call on `message_start` (assistant). Uses `messageTimestamp` only when neither
	 * `before_provider_request` nor `pi.timing:attempt_start` already anchored the turn.
	 */
	start(messageTimestamp?: number): void {
		if (this._finished || (!this._waiting && !this._hasRequestStart)) {
			const monoAt = typeof messageTimestamp === "number" && messageTimestamp > 0
				? toMonotonicCoord(messageTimestamp)
				: performance.now();
			this.resetTurnStats();
			this._hasRequestStart = true;
			this._requestStartAt = monoAt;
			this._wireRecorder.beginAttempt(monoAt, false);
			this._eventRecorder.beginAttempt(monoAt, false);
		} else if (!this._hasRequestStart) {
			const monoAt = typeof messageTimestamp === "number" && messageTimestamp > 0
				? toMonotonicCoord(messageTimestamp)
				: performance.now();
			this._hasRequestStart = true;
			this._requestStartAt = monoAt;
			this._wireRecorder.beginAttempt(monoAt, false);
			this._eventRecorder.beginAttempt(monoAt, false);
		}
		// Do NOT wipe _wireRecorder here: `provider_stream_event` for chunk 1 can arrive
		// before `message_start` finishes propagating through agent-loop.
		this._waiting = false;
		this._pausedForWait = false;
		this._waitReason = undefined;
		this._isStreaming = true;
		this._finished = false;
	}

	/**
	 * Record a raw wire-level content piece from `provider_stream_event` (runs
	 * BEFORE `EventStream` queuing and TUI rendering).
	 */
	recordWireChunk(kind: TimingContentKind, text: string, at = performance.now()): void {
		if (this._finished) return;
		const monoAt = toMonotonicCoord(at);
		if (!this._hasRequestStart) {
			this._hasRequestStart = true;
			this._requestStartAt = monoAt;
			this._wireRecorder.beginAttempt(monoAt, false);
		}
		const prevUnits = this._wireRecorder.observedUnits;
		this._wireRecorder.recordContent(kind, text, monoAt);
		const nextTokens = Math.ceil(this._wireRecorder.observedUnits);
		if (nextTokens > this._wireApproxTokens) {
			this._wireSamples.push({ at: monoAt, tokens: nextTokens - this._wireApproxTokens });
			this._wireApproxTokens = nextTokens;
			this._compactSamples(this._wireSamples, monoAt);
		}
		if (this._wireRecorder.observedUnits > prevUnits) {
			this._waiting = false;
			this._pausedForWait = false;
			this._isStreaming = true;
		}
	}

	/** Store server-reported timing observed on raw provider chunks (Ollama/llama.cpp/Groq/Cerebras). */
	recordServerTiming(timing: ExtractedServerTiming): void {
		if (this._finished) return;
		this._wireServerTiming = {
			...this._wireServerTiming,
			...timing,
		};
	}

	/**
	 * Record a content block start (`message_update`). `text` is the block's current
	 * full content (empty for ordinary text/thinking starts, complete for redacted thinking).
	 */
	recordBlockStart(kind: TimingContentKind, contentIndex: number, text: string, at = performance.now()): void {
		if (this._finished) return;
		if (kind === "toolcall") this._toolCallIndices.add(contentIndex);
		const hasContent = kind === "toolcall" || text.length > 0;
		this.updateBlock(kind, contentIndex, text, toMonotonicCoord(at), hasContent, "snapshot");
	}

	/** Record a streaming delta (`message_update`: text, thinking or tool-call JSON). */
	recordBlockDelta(kind: TimingContentKind, contentIndex: number, delta: string, at = performance.now()): void {
		if (this._finished || delta.length === 0) return;
		if (kind === "toolcall") this._toolCallIndices.add(contentIndex);
		this.updateBlock(kind, contentIndex, delta, toMonotonicCoord(at), true, "delta");
	}

	/**
	 * Record a block end (`message_update`) with its authoritative content.
	 * End events arrive with the finish/usage chunk after the last token, so they
	 * only timestamp snapshot-only blocks that never delivered streamed content.
	 */
	recordBlockEnd(kind: TimingContentKind, contentIndex: number, text: string, at = performance.now()): void {
		if (this._finished) return;
		if (kind === "toolcall") this._toolCallIndices.add(contentIndex);
		const delivered = this._blocks.get(`${kind}:${contentIndex}`)?.delivered === true;
		const hasContent = kind === "toolcall" || text.length > 0;
		const advance = hasContent && !delivered;
		this.updateBlock(kind, contentIndex, text, toMonotonicCoord(at), advance, "snapshot");
	}

	/** Backwards-compatible text-only wrapper. */
	recordToken(delta: string): void {
		this.recordBlockDelta("text", 0, delta);
	}

	/**
	 * Finalize the turn on `message_end` (assistant).
	 *
	 * Computes authoritative TTFT, decode/turn windows, primary TPS, and
	 * visible-answer TPS from the highest-fidelity timing source available.
	 */
	finish(
		usage?: UsageSnapshot,
		timing?: ProviderTiming,
		durationMs?: number,
		at = performance.now(),
	): void {
		const doneAt = toMonotonicCoord(at);
		this._waiting = false;
		this._pausedForWait = false;
		this._waitReason = undefined;
		this._isStreaming = false;
		this._finished = true;
		this._finishedAt = doneAt;
		this._durationMs = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
			? durationMs
			: undefined;

		const wireSnap = this._wireRecorder.snapshot(doneAt);
		const eventSnap = this._eventRecorder.snapshot(doneAt);
		const localSnap = wireSnap.distinctTicks > 0 ? wireSnap : eventSnap;
		const localSource: TimingSource = wireSnap.distinctTicks > 0 ? "client_wire" : "client_events";

		// ── 1. Token counts ──────────────────────────────────────────────────
		const usageOutput = usage?.output ?? 0;
		const serverOutput = this._wireServerTiming?.outputTokens ?? 0;
		const timingOutput = timing?.outputTokens ?? 0;
		this._realOutputTokens = usageOutput > 0
			? usageOutput
			: (timingOutput > 0 ? timingOutput : serverOutput);
		this._reasoningTokens = (usage?.reasoning && usage.reasoning > 0)
			? usage.reasoning
			: (timing?.reasoningTokens ?? 0);

		const isEstimated = this._realOutputTokens <= 0;
		const effectiveTokens = isEstimated
			? Math.max(this._approxTokenCount, this._wireApproxTokens, Math.ceil(timing?.observedUnits ?? 0))
			: this._realOutputTokens;

		// ── 2. Resolve server-authoritative timing (highest priority) ────────
		const delivery = timing?.delivery;
		const allowServerDecode = delivery !== "buffered" && delivery !== "non_streaming";
		const serverDecodeMs =
			(timing?.source === "server" || allowServerDecode) && timing?.serverDecodeMs !== undefined && timing.serverDecodeMs > 0
				? timing.serverDecodeMs
				: (allowServerDecode && this._wireServerTiming?.serverDecodeMs !== undefined && this._wireServerTiming.serverDecodeMs > 0
					? this._wireServerTiming.serverDecodeMs
					: undefined);
		const serverTps =
			(timing?.source === "server" || allowServerDecode) && timing?.serverTps !== undefined && timing.serverTps > 0
				? timing.serverTps
				: (allowServerDecode && this._wireServerTiming?.serverTps !== undefined && this._wireServerTiming.serverTps > 0
					? this._wireServerTiming.serverTps
					: undefined);
		const serverTtftMs =
			timing?.source === "server" && timing.serverTtftMs !== undefined
				? timing.serverTtftMs
				: this._wireServerTiming?.serverTtftMs;
		const hasServerRate = serverTps !== undefined || (serverDecodeMs !== undefined && effectiveTokens > 0);

		// ── 3. Resolve provider vs local facts ───────────────────────────────
		const hasProviderFacts = timing !== undefined && (
			timing.decodeMs !== undefined ||
			timing.turnMs !== undefined ||
			timing.ttftMs !== undefined ||
			timing.distinctTicks !== undefined
		);

		this._finalSource = hasServerRate
			? "server"
			: (timing?.source ?? (hasProviderFacts ? "client_wire" : localSource));
		this._finalDelivery = delivery;
		this._finalQueueWaitMs = timing?.queueWaitMs;
		this._finalTtfbMs = timing?.ttfbMs ?? localSnap.ttfbMs;

		// TTFT: provider explicit ttftMs > server ttftMs (when source=server) > local wire/event ttftMs
		this._finalTtftMs = timing?.ttftMs !== undefined
			? timing.ttftMs
			: (serverTtftMs !== undefined
				? serverTtftMs
				: (localSnap.ttftMs ?? 0));

		// Decode window: server decode > provider decode > local wire/event decode
		const clientDecodeMs = timing?.decodeMs !== undefined
			? timing.decodeMs
			: (localSnap.decodeMs ?? 0);
		this._finalDecodeMs = hasServerRate && serverDecodeMs !== undefined
			? serverDecodeMs
			: clientDecodeMs;

		// Whole-turn window: provider turnMs > local turnMs (if we observed content) > Pi durationMs > fallback
		const localTurnMs = localSnap.turnMs !== undefined && localSnap.turnMs > 0
			? localSnap.turnMs
			: (this._hasRequestStart ? Math.max(0, doneAt - this._requestStartAt) : 0);
		this._finalTurnMs = timing?.turnMs !== undefined
			? timing.turnMs
			: (this._durationMs !== undefined && localSnap.distinctTicks === 0
				? this._durationMs
				: (localTurnMs > 0 && !this._sawHttpRetry
					? localTurnMs
					: (this._durationMs ?? localTurnMs)));

		// Cadence facts: prefer provider's wire-layer cadence when supplied, else local recorder
		const useProviderCadence = timing?.distinctTicks !== undefined;
		const distinctTicks = useProviderCadence
			? timing.distinctTicks!
			: localSnap.distinctTicks;
		const firstChunkShare = timing?.firstChunkShare !== undefined
			? timing.firstChunkShare
			: (useProviderCadence ? undefined : localSnap.firstChunkShare);
		const maxTailChunkShare = timing?.maxTailChunkShare !== undefined
			? timing.maxTailChunkShare
			: (useProviderCadence ? undefined : localSnap.maxTailChunkShare);
		this._finalDistinctTicks = distinctTicks;

		// ── 4. Coverage & hidden-reasoning checks ────────────────────────────
		const observedThinkingUnits = timing?.thinkingUnits !== undefined
			? timing.thinkingUnits
			: (wireSnap.thinkingTicks > 0 ? wireSnap.thinkingUnits : this._kindUnits.thinking);
		const hiddenReasoning =
			this._reasoningTokens >= 16 &&
			observedThinkingUnits < this._reasoningTokens * 0.25;

		const observedTotalUnits = timing?.observedUnits !== undefined
			? timing.observedUnits
			: (wireSnap.distinctTicks > 0 ? wireSnap.observedUnits : this._units);
		const toolAllowance = this._toolCallIndices.size * this.TOOLCALL_WRAPPER_TOKEN_ALLOWANCE;
		const incompleteCoverage =
			!isEstimated &&
			this._realOutputTokens >= 16 &&
			(observedTotalUnits <= 0 ||
				(observedTotalUnits + toolAllowance) / this._realOutputTokens < 0.25 ||
				hiddenReasoning);

		// ── 5. Compute primary TPS & kind ────────────────────────────────────
		if (effectiveTokens < this.MIN_FINAL_TPS_TOKENS) {
			// Sub-8-token acknowledgements ("Done.", "READ-DONE") show TTFT only.
			this._finalTps = 0;
			this._finalTpsKind = "none";
		} else if (hasServerRate) {
			this._finalTps = serverTps !== undefined
				? serverTps
				: effectiveTokens / (serverDecodeMs! / 1000);
			this._finalTpsKind = "decode";
		} else if (timing?.tps !== undefined) {
			// Legacy v1 `pi.timing` or `devin_timing` pre-computed TPS.
			const requestedKind = timing.tpsKind ?? "decode";
			if (
				requestedKind === "decode" &&
				(hiddenReasoning || delivery === "buffered" || delivery === "non_streaming") &&
				this._finalTurnMs > 0
			) {
				this._finalTps = effectiveTokens / (this._finalTurnMs / 1000);
				this._finalTpsKind = "turn";
			} else {
				this._finalTps = timing.tps;
				this._finalTpsKind = requestedKind;
			}
		} else {
			// Unified v2 + wire + event estimator (applies identically to real & ≈ estimated modes).
			const knownBuffered =
				delivery === "buffered" ||
				delivery === "non_streaming" ||
				timing?.complete === false ||
				incompleteCoverage;

			const effectiveFirstShare = firstChunkShare ?? (effectiveTokens > 1 ? 1 / effectiveTokens : 1);
			const deductedFirst = Math.max(1, effectiveTokens * effectiveFirstShare);
			const netDecodeTokens = Math.max(0, effectiveTokens - deductedFirst);
			const tailShare = Math.max(0, 1 - effectiveFirstShare);
			const tailBurstRatio = maxTailChunkShare !== undefined && tailShare > 0
				? maxTailChunkShare / tailShare
				: 0;
			const hasTailBurst = effectiveTokens >= 24 && tailBurstRatio > this.MAX_TAIL_BURST_RATIO;
			const sufficientNet =
				netDecodeTokens >= this.MIN_NET_DECODE_TOKENS &&
				(tailShare >= this.MIN_NET_DECODE_SHARE || netDecodeTokens >= 24);

			const canComputeDecode =
				!knownBuffered &&
				clientDecodeMs >= this.MIN_DECODE_WINDOW_MS &&
				distinctTicks >= this.MIN_DISTINCT_TICKS &&
				sufficientNet &&
				!hasTailBurst;

			if (canComputeDecode) {
				this._finalTps = netDecodeTokens / (clientDecodeMs / 1000);
				this._finalTpsKind = "decode";
			} else {
				// Honest degradation:
				//   - Buffered / hidden / single-chunk snapshot / large output / non-prefill-dominated → `~turn`
				//   - Genuine fast short stream (<32 tok, <60 ms or <5 ticks, TTFT > 80% of turn) → hide TPS
				const singleChunkSnapshot = distinctTicks <= 1 && clientDecodeMs <= 0;
				const prefillDominated = this._finalTurnMs > 0 && clientDecodeMs < this._finalTurnMs * 0.2;
				const shouldReportTurn =
					knownBuffered ||
					hasTailBurst ||
					singleChunkSnapshot ||
					effectiveTokens >= this.SUBSTANTIAL_OUTPUT_TOKENS ||
					!prefillDominated;

				if (shouldReportTurn && this._finalTurnMs > 0) {
					this._finalTps = effectiveTokens / (this._finalTurnMs / 1000);
					this._finalTpsKind = "turn";
				} else {
					this._finalTps = 0;
					this._finalTpsKind = "none";
				}
			}
		}

		// ── 6. Compute visible-answer phase TPS (thinking excluded) ──────────
		this._computeAnswerPhase(timing, localSnap);
	}

	/** Drop a waiting request that never produced an assistant message. */
	cancelWaiting(): void {
		if (!this._waiting && !this._pausedForWait) return;
		this._waiting = false;
		this._pausedForWait = false;
		this._waitReason = undefined;
		this._isStreaming = false;
		this._hasRequestStart = false;
		this._requestStartAt = 0;
		this.resetTurnStats();
	}

	/** Full reset (e.g. on `session_shutdown`). */
	stop(): void {
		this._waiting = false;
		this._pausedForWait = false;
		this._waitReason = undefined;
		this._isStreaming = false;
		this._finished = false;
		this._hasRequestStart = false;
		this._requestStartAt = 0;
		this._finishedAt = 0;
		this._durationMs = undefined;
		this.resetTurnStats();
	}

	private _computeAnswerPhase(timing: ProviderTiming | undefined, localSnap: TimingSnapshot): void {
		// Legacy v1 pre-computed answer_tps
		if (timing?.answerTps !== undefined) {
			const legacyAnsTokens = timing.answerTokens;
			if (legacyAnsTokens === undefined || legacyAnsTokens >= this.MIN_FINAL_TPS_TOKENS) {
				this._finalAnswerTps = timing.answerTps;
				this._finalAnswerTokens = legacyAnsTokens;
				this._finalAnswerDecodeMs = timing.answerDecodeMs;
			}
			return;
		}

		if (this._reasoningTokens <= 0 || this._realOutputTokens <= this._reasoningTokens) return;
		const answerTokens = this._realOutputTokens - this._reasoningTokens;
		if (answerTokens < this.MIN_FINAL_TPS_TOKENS) return;

		const useProviderAnswer = timing?.answerActiveMs !== undefined || timing?.answerTicks !== undefined;
		const answerActiveMs = useProviderAnswer
			? (timing?.answerActiveMs ?? 0)
			: localSnap.answerActiveMs;
		const answerTicks = useProviderAnswer
			? (timing?.answerTicks ?? 0)
			: localSnap.answerTicks;
		const answerFirstShare = useProviderAnswer
			? timing?.answerFirstChunkShare
			: localSnap.answerFirstChunkShare;
		const answerMaxTailShare = useProviderAnswer
			? timing?.answerMaxTailChunkShare
			: localSnap.answerMaxTailChunkShare;

		if (answerActiveMs < this.MIN_DECODE_WINDOW_MS || answerTicks < this.MIN_DISTINCT_TICKS) return;

		const firstShare = answerFirstShare ?? (answerTokens > 1 ? 1 / answerTokens : 1);
		const deductedFirst = Math.max(1, answerTokens * firstShare);
		const netAnswerTokens = Math.max(0, answerTokens - deductedFirst);
		const tailShare = Math.max(0, 1 - firstShare);
		const tailBurstRatio = answerMaxTailShare !== undefined && tailShare > 0
			? answerMaxTailShare / tailShare
			: 0;
		if (answerTokens >= 24 && tailBurstRatio > this.MAX_TAIL_BURST_RATIO) return;
		if (netAnswerTokens < this.MIN_NET_DECODE_TOKENS) return;
		if (tailShare < this.MIN_NET_DECODE_SHARE && netAnswerTokens < 24) return;

		this._finalAnswerTokens = answerTokens;
		this._finalAnswerDecodeMs = Math.round(answerActiveMs * 10) / 10;
		this._finalAnswerTps = Math.round((netAnswerTokens / (answerActiveMs / 1000)) * 100) / 100;
	}

	private _activeLiveRecorder(): StreamTimingRecorder {
		return this._wireRecorder.hasContent ? this._wireRecorder : this._eventRecorder;
	}

	private resetTurnStats(): void {
		this._finishedAt = 0;
		this._durationMs = undefined;
		this._sawHttpRetry = false;
		this._wireRecorder.reset();
		this._eventRecorder.reset();
		this._wireServerTiming = undefined;

		this._charCount = 0;
		this._units = 0;
		this._approxTokenCount = 0;
		this._realOutputTokens = 0;
		this._reasoningTokens = 0;
		this._blocks.clear();
		this._kindUnits = { text: 0, thinking: 0, toolcall: 0 };
		this._toolCallIndices.clear();

		this._wireSamples = [];
		this._wireApproxTokens = 0;
		this._eventSamples = [];

		this._finalSource = "client_events";
		this._finalDelivery = undefined;
		this._finalTtftMs = 0;
		this._finalDecodeMs = 0;
		this._finalTurnMs = 0;
		this._finalQueueWaitMs = undefined;
		this._finalTtfbMs = undefined;
		this._finalTps = 0;
		this._finalTpsKind = "none";
		this._finalDistinctTicks = 0;
		this._finalAnswerTps = undefined;
		this._finalAnswerTokens = undefined;
		this._finalAnswerDecodeMs = undefined;
	}

	private updateBlock(
		kind: TimingContentKind,
		contentIndex: number,
		text: string,
		at: number,
		advance: boolean,
		mode: "delta" | "snapshot",
	): void {
		const key = `${kind}:${contentIndex}`;
		const previous = this._blocks.get(key) ?? { chars: 0, units: 0 };
		const chars = text.length;
		const units = textUnits(text);

		const nextChars = mode === "delta"
			? previous.chars + chars
			: Math.max(previous.chars, chars);
		const nextUnits = mode === "delta"
			? previous.units + units
			: Math.max(previous.units, units);
		const charsDelta = nextChars - previous.chars;
		const unitsDelta = nextUnits - previous.units;
		const delivered = previous.delivered === true || advance;

		if (charsDelta > 0 || unitsDelta > 0 || delivered !== previous.delivered) {
			this._blocks.set(key, { chars: nextChars, units: nextUnits, delivered });
			this._charCount += charsDelta;
			this._units += unitsDelta;
			this._kindUnits[kind] += unitsDelta;

			const nextTokens = Math.ceil(this._units);
			if (nextTokens > this._approxTokenCount) {
				this._eventSamples.push({ at, tokens: nextTokens - this._approxTokenCount });
				this._approxTokenCount = nextTokens;
				this._compactSamples(this._eventSamples, at);
			}
		}

		if (advance) {
			if (!this._hasRequestStart) {
				this._hasRequestStart = true;
				this._requestStartAt = at;
				this._eventRecorder.beginAttempt(at, false);
			}
			const recordedUnits = unitsDelta > 0 ? unitsDelta : (kind === "toolcall" ? 0.5 : units);
			this._eventRecorder.recordContent(kind, recordedUnits, at);
			this._waiting = false;
			this._pausedForWait = false;
		}
	}

	private _compactSamples(samples: TokenSample[], now: number): void {
		if (samples.length <= this.SAMPLE_COMPACTION_THRESHOLD) return;
		const cutoff = now - this.LIVE_WINDOW_MS * 4;
		let drop = 0;
		while (drop < samples.length && samples[drop].at < cutoff) drop++;
		if (drop > 0) samples.splice(0, drop);
	}
}
