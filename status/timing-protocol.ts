/**
 * Public Timing Protocol & Zero-Dependency Stream Timing Recorder
 *
 * Designed as the single contract between Pi providers and the status/TPS
 * extension without requiring any modifications to `@earendil-works/pi-*` core.
 *
 * Architecture — Facts vs Policy:
 *   - Providers report **raw observable facts** (monotonic attempt start,
 *     wire-level arrival ticks, queue/rate-limit waits, transport delivery
 *     mode, and server-reported timing when available).
 *   - The TPS engine (`status/tps.ts`) owns **all rate formulas, burst/buffer
 *     detection, phase split calculation, and UI degradation policy**.
 *
 * Two zero-coupling integration channels (both safe no-ops if the TPS plugin
 * is not loaded):
 *   1. Live lifecycle events on Pi's shared `pi.events` EventBus:
 *        - `pi.timing:wait_start`    (pause live TTFT during queue/429/lock)
 *        - `pi.timing:wait_end`      (resume/clear wait state)
 *        - `pi.timing:attempt_start` (anchor live TTFT to winning HTTP attempt)
 *        - `pi.timing:turn_metrics`  (outbound: normalized metrics on turn end)
 *   2. Persistent diagnostic on `AssistantMessage.diagnostics`:
 *        `{ type: "pi.timing", timestamp, details: PiTimingDetailsV2 }`
 *      Survives into session JSONL for offline analysis & replay.
 *
 * Providers can either import helpers from `@loongphy/my-pi/timing` or emit
 * plain objects conforming to this schema with zero runtime dependencies.
 */

export const PI_TIMING_DIAGNOSTIC_TYPE = "pi.timing" as const;
export const PI_TIMING_SCHEMA_VERSION = 2 as const;

export const PI_TIMING_EVENTS = {
	WAIT_START: "pi.timing:wait_start",
	WAIT_END: "pi.timing:wait_end",
	ATTEMPT_START: "pi.timing:attempt_start",
	TURN_METRICS: "pi.timing:turn_metrics",
} as const;

export type TimingSource = "server" | "client_wire" | "client_events";
export type TimingDelivery = "streamed" | "buffered" | "non_streaming";
export type TimingKind = "decode" | "turn";
export type TimingWaitReason = "queue" | "ratelimit" | "retry" | "auth" | "lock";
export type TimingContentKind = "text" | "thinking" | "toolcall";

/** Minimal subset of Pi's `ExtensionAPI["events"]` used by providers. */
export interface TimingEventBus {
	emit(channel: string, data: unknown): void;
}

export interface TimingWaitEvent {
	provider?: string;
	model?: string;
	reason: TimingWaitReason;
	attempt?: number;
	/** Monotonic timestamp (`performance.now()`), defaults to receiver's `performance.now()`. */
	at?: number;
}

export interface TimingWaitEndEvent {
	provider?: string;
	model?: string;
	reason?: TimingWaitReason;
	/** Monotonic timestamp (`performance.now()`). */
	at?: number;
}

export interface TimingAttemptEvent {
	provider?: string;
	model?: string;
	attempt?: number;
	/** Monotonic timestamp (`performance.now()`). */
	at?: number;
}

/** Outbound normalized turn summary emitted by the TPS plugin on `message_end`. */
export interface TimingTurnMetricsEvent {
	provider?: string;
	model?: string;
	source: TimingSource;
	delivery?: TimingDelivery;
	ttftMs: number;
	decodeMs: number;
	turnMs: number;
	queueWaitMs?: number;
	ttfbMs?: number;
	outputTokens: number;
	reasoningTokens?: number;
	tps: number;
	tpsKind: TimingKind | "none";
	isEstimated: boolean;
	distinctTicks: number;
	answerTps?: number;
	answerTokens?: number;
	answerDecodeMs?: number;
}

/**
 * JSON-compatible `details` payload for `AssistantMessageDiagnostic` (`type: "pi.timing"`).
 * Flat primitive fields so session JSONL remains compact and `jq`-friendly.
 */
export interface PiTimingDetailsV2 {
	schema: 2;
	source?: TimingSource;
	delivery?: TimingDelivery;

	// Monotonic client-side durations (ms)
	queue_wait_ms?: number;
	retry_count?: number;
	ttfb_ms?: number;
	ttft_ms?: number;
	decode_ms?: number;
	turn_ms?: number;

	// Upstream server-reported durations / rate (immune to client buffering)
	server_ttft_ms?: number;
	server_decode_ms?: number;
	server_total_ms?: number;
	server_tps?: number;

	// Arrival cadence facts (enable burst & head-buffering detection in the TPS engine)
	distinct_ticks?: number;
	content_events?: number;
	/** Share [0..1] of observed units delivered in the first arrival tick. */
	first_chunk_share?: number;
	/** Largest single-tick share [0..1] among ticks 2..K (detects mid/tail bursts). */
	max_tail_chunk_share?: number;

	// Per-phase active durations (accumulated per segment — handles interleaved thinking/answer)
	thinking_active_ms?: number;
	thinking_ticks?: number;
	thinking_units?: number;
	answer_active_ms?: number;
	answer_ticks?: number;
	answer_units?: number;
	answer_first_chunk_share?: number;
	answer_max_tail_chunk_share?: number;

	// Token observations
	output_tokens?: number;
	reasoning_tokens?: number;
	observed_units?: number;
	/** False when the provider knows some output was not streamed/observed. */
	complete?: boolean;

	[key: string]: number | string | boolean | undefined;
}

/**
 * Normalized provider timing consumed by `TokenSpeedEngine.finish()`.
 * Accepts both schema v2 (raw facts) and schema v1 / legacy `devin_timing`.
 */
export interface ProviderTiming {
	schema?: number;
	source?: TimingSource;
	delivery?: TimingDelivery;

	queueWaitMs?: number;
	retryCount?: number;
	ttfbMs?: number;
	ttftMs?: number;
	decodeMs?: number;
	turnMs?: number;

	serverTtftMs?: number;
	serverDecodeMs?: number;
	serverTotalMs?: number;
	serverTps?: number;

	distinctTicks?: number;
	contentEvents?: number;
	firstChunkShare?: number;
	maxTailChunkShare?: number;

	thinkingActiveMs?: number;
	thinkingTicks?: number;
	thinkingUnits?: number;
	answerActiveMs?: number;
	answerTicks?: number;
	answerUnits?: number;
	answerFirstChunkShare?: number;
	answerMaxTailChunkShare?: number;

	outputTokens?: number;
	reasoningTokens?: number;
	observedUnits?: number;
	complete?: boolean;

	// Legacy v1 / devin_timing pre-computed fields (honored for backwards compatibility)
	tps?: number;
	tpsKind?: TimingKind;
	answerDecodeMs?: number;
	answerTokens?: number;
	answerTps?: number;
}

export interface TimingUsageLike {
	output?: number;
	reasoning?: number;
}

export interface TimingSnapshot {
	attemptStartedAt: number;
	firstContentAt: number;
	lastContentAt: number;
	queueWaitMs: number;
	retryCount: number;
	ttfbMs?: number;
	ttftMs?: number;
	decodeMs?: number;
	turnMs?: number;
	distinctTicks: number;
	contentEvents: number;
	observedUnits: number;
	firstChunkShare?: number;
	maxTailChunkShare?: number;
	thinkingActiveMs: number;
	thinkingTicks: number;
	thinkingUnits: number;
	answerActiveMs: number;
	answerTicks: number;
	answerUnits: number;
	answerFirstChunkShare?: number;
	answerMaxTailChunkShare?: number;
}

export interface TimingRecorderOptions {
	provider?: string;
	model?: string;
	events?: TimingEventBus | null;
	/** Coalesce arrivals within this monotonic span (ms) into one tick. Default: 1 ms. */
	tickCoalesceMs?: number;
}

export interface DiagnosticBuildOptions {
	source?: TimingSource;
	delivery?: TimingDelivery;
	complete?: boolean;
	serverTtftMs?: number;
	serverDecodeMs?: number;
	serverTotalMs?: number;
	serverTps?: number;
	doneAt?: number;
}

// ── Calibrated lightweight token-unit estimator ──────────────────────────────
//
// Calibrated on 1,303 real coding-agent turns (CJK + English + JSON/shell tool
// calls): median observed/actual ratio = 0.98 (IQR 0.85–1.06, p95 1.16).
// Used for:
//   1. Live streaming TPS & no-usage fallback (`≈`), and
//   2. Relative per-tick weights `w_i = u_i / Σu` (where constant scale cancels
//      out completely once multiplied by authoritative `usage.output`).

function isWideCodePoint(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
		(cp >= 0x2e80 && cp <= 0x9fff) || // CJK radicals, kana, CJK unified ideographs
		(cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
		(cp >= 0xac00 && cp <= 0xd7af) || // Hangul syllables
		(cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
		(cp >= 0xfe10 && cp <= 0xfe6f) || // CJK compatibility forms
		(cp >= 0xff00 && cp <= 0xffef) || // Fullwidth forms
		(cp >= 0x20000 && cp <= 0x3ffff) // CJK Extension B+
	);
}

function isEmojiCodePoint(cp: number): boolean {
	return cp >= 0x1f000 && cp <= 0x1faff;
}

function isAsciiPunctuation(cp: number): boolean {
	return (
		(cp >= 0x21 && cp <= 0x2f) ||
		(cp >= 0x3a && cp <= 0x40) ||
		(cp >= 0x5b && cp <= 0x60) ||
		(cp >= 0x7b && cp <= 0x7e)
	);
}

/** Calibrated token-unit weight of a text fragment. */
export function textUnits(text: string): number {
	let units = 0;
	for (const char of text) {
		const cp = char.codePointAt(0) ?? 0;
		if (isEmojiCodePoint(cp)) units += 1.5;
		else if (isWideCodePoint(cp)) units += 0.8;
		else if (isAsciiPunctuation(cp)) units += 0.5;
		else units += 0.25;
	}
	return units;
}

/** Whole-string token estimate using the same calibrated weights. */
export function estimateTokensFromText(text: string): number {
	return Math.ceil(textUnits(text));
}

// ── O(1)-memory tick & phase recorder ───────────────────────────────────────

interface TickAccumulator {
	tickCount: number;
	curTickStart: number;
	curTickLast: number;
	curTickUnits: number;
	firstTickAt: number;
	firstTickUnits: number;
	lastTickAt: number;
	maxTailTickUnits: number;
	totalUnits: number;
}

interface PhaseAccumulator {
	activeMs: number;
	ticks: number;
	units: number;
	/** Sum of tick-1 units of every contiguous segment in this phase. */
	segmentFirstTickUnits: number;
	/** Largest non-first-tick unit count across segments in this phase. */
	maxTailTickUnits: number;
	// Open segment state
	inSegment: boolean;
	segmentTicks: number;
	curTickStart: number;
	curTickLast: number;
	curTickUnits: number;
}

function createTickAccumulator(): TickAccumulator {
	return {
		tickCount: 0,
		curTickStart: 0,
		curTickLast: 0,
		curTickUnits: 0,
		firstTickAt: 0,
		firstTickUnits: 0,
		lastTickAt: 0,
		maxTailTickUnits: 0,
		totalUnits: 0,
	};
}

function createPhaseAccumulator(): PhaseAccumulator {
	return {
		activeMs: 0,
		ticks: 0,
		units: 0,
		segmentFirstTickUnits: 0,
		maxTailTickUnits: 0,
		inSegment: false,
		segmentTicks: 0,
		curTickStart: 0,
		curTickLast: 0,
		curTickUnits: 0,
	};
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function round4(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

export class StreamTimingRecorder {
	private readonly _provider?: string;
	private readonly _model?: string;
	private readonly _events?: TimingEventBus | null;
	private readonly _tickCoalesceMs: number;

	private _attemptStartedAt = 0;
	private _attemptCount = 0;
	private _ttfbMs: number | undefined;

	private _waitStartedAt = 0;
	private _waitReason: TimingWaitReason | undefined;
	private _queueWaitMs = 0;

	private _contentEvents = 0;
	private _global = createTickAccumulator();
	private _thinking = createPhaseAccumulator();
	private _answer = createPhaseAccumulator();
	private _activePhase: "thinking" | "answer" | null = null;

	constructor(options: TimingRecorderOptions = {}) {
		this._provider = options.provider;
		this._model = options.model;
		this._events = options.events;
		this._tickCoalesceMs = options.tickCoalesceMs ?? 1;
	}

	get attemptStartedAt(): number { return this._attemptStartedAt; }
	get firstContentAt(): number { return this._global.firstTickAt; }
	get lastContentAt(): number { return this._global.lastTickAt; }
	get distinctTicks(): number { return this._global.tickCount; }
	get contentEvents(): number { return this._contentEvents; }
	get observedUnits(): number { return this._global.totalUnits; }
	get hasContent(): boolean { return this._global.tickCount > 0; }
	get isWaiting(): boolean { return this._waitStartedAt > 0; }

	/** Reset all state (including attempt count & queue waits) for a new turn. */
	reset(): void {
		this._attemptStartedAt = 0;
		this._attemptCount = 0;
		this._ttfbMs = undefined;
		this._waitStartedAt = 0;
		this._waitReason = undefined;
		this._queueWaitMs = 0;
		this._resetStreamState();
	}

	/** Signal entry into a non-generation wait (queue / rate limit / retry backoff / lock). */
	beginWait(reason: TimingWaitReason, at = performance.now()): void {
		if (this._waitStartedAt === 0) {
			this._waitStartedAt = at;
			this._waitReason = reason;
		}
		this._emit(PI_TIMING_EVENTS.WAIT_START, {
			provider: this._provider,
			model: this._model,
			reason,
			attempt: this._attemptCount || undefined,
			at,
		} satisfies TimingWaitEvent);
	}

	/** Close an open wait interval and accumulate its duration into `queueWaitMs`. */
	endWait(at = performance.now()): void {
		if (this._waitStartedAt > 0) {
			this._queueWaitMs += Math.max(0, at - this._waitStartedAt);
			const reason = this._waitReason;
			this._waitStartedAt = 0;
			this._waitReason = undefined;
			this._emit(PI_TIMING_EVENTS.WAIT_END, {
				provider: this._provider,
				model: this._model,
				reason,
				at,
			} satisfies TimingWaitEndEvent);
		}
	}

	/**
	 * Anchor the winning HTTP attempt start right before sending the upstream request.
	 * Closes any open wait interval and clears partial stream arrival stats from prior
	 * failed attempts.
	 */
	beginAttempt(at = performance.now(), emitEvent = true): void {
		if (this._waitStartedAt > 0) {
			this._queueWaitMs += Math.max(0, at - this._waitStartedAt);
			this._waitStartedAt = 0;
			this._waitReason = undefined;
		}
		this._attemptCount += 1;
		this._attemptStartedAt = at;
		this._ttfbMs = undefined;
		this._resetStreamState();
		if (emitEvent) {
			this._emit(PI_TIMING_EVENTS.ATTEMPT_START, {
				provider: this._provider,
				model: this._model,
				attempt: this._attemptCount,
				at,
			} satisfies TimingAttemptEvent);
		}
	}

	/** Record arrival of HTTP response headers for the current attempt. */
	markResponseHeaders(at = performance.now()): void {
		if (this._attemptStartedAt > 0 && this._ttfbMs === undefined) {
			this._ttfbMs = Math.max(0, at - this._attemptStartedAt);
		}
	}

	/**
	 * Record one content arrival (delta or snapshot-only block).
	 * Arrivals within `tickCoalesceMs` (default 1 ms) merge into the same tick so
	 * same-frame bursts never masquerade as independent temporal samples.
	 */
	recordContent(kind: TimingContentKind, textOrUnits: string | number, at = performance.now()): void {
		const rawUnits = typeof textOrUnits === "number" ? textOrUnits : textUnits(textOrUnits);
		// Bare toolcall_start has name/id without argument JSON yet: still marks a
		// real arrival with nominal weight so TTFT and tick cadence stay accurate.
		const units = rawUnits > 0 ? rawUnits : (kind === "toolcall" ? 0.5 : 0);
		if (units <= 0) return;

		this._contentEvents += 1;
		this._pushGlobalTick(units, at);

		const phase: "thinking" | "answer" = kind === "thinking" ? "thinking" : "answer";
		if (this._activePhase !== null && this._activePhase !== phase) {
			this._closePhaseSegment(this._activePhase === "thinking" ? this._thinking : this._answer);
		}
		this._activePhase = phase;
		this._pushPhaseTick(phase === "thinking" ? this._thinking : this._answer, units, at);
	}

	/** Non-mutating snapshot of all recorded monotonic timing facts. */
	snapshot(doneAt = performance.now()): TimingSnapshot {
		const g = this._readGlobalStats();
		const think = this._readPhaseStats(this._thinking);
		const ans = this._readPhaseStats(this._answer);

		const hasContent = g.tickCount > 0;
		const hasAttempt = this._attemptStartedAt > 0;
		const ttftMs = hasAttempt && hasContent ? Math.max(0, g.firstTickAt - this._attemptStartedAt) : undefined;
		const decodeMs = hasContent ? Math.max(0, g.lastTickAt - g.firstTickAt) : undefined;
		const turnMs = hasAttempt
			? Math.max(0, (hasContent ? g.lastTickAt : doneAt) - this._attemptStartedAt)
			: undefined;

		const openWait = this._waitStartedAt > 0 ? Math.max(0, doneAt - this._waitStartedAt) : 0;

		return {
			attemptStartedAt: this._attemptStartedAt,
			firstContentAt: g.firstTickAt,
			lastContentAt: g.lastTickAt,
			queueWaitMs: this._queueWaitMs + openWait,
			retryCount: Math.max(0, this._attemptCount - 1),
			ttfbMs: this._ttfbMs,
			ttftMs,
			decodeMs,
			turnMs,
			distinctTicks: g.tickCount,
			contentEvents: this._contentEvents,
			observedUnits: g.totalUnits,
			firstChunkShare: g.totalUnits > 0 ? g.firstTickUnits / g.totalUnits : undefined,
			maxTailChunkShare: g.totalUnits > 0 && g.tickCount >= 2 ? g.maxTailTickUnits / g.totalUnits : undefined,
			thinkingActiveMs: think.activeMs,
			thinkingTicks: think.ticks,
			thinkingUnits: think.units,
			answerActiveMs: ans.activeMs,
			answerTicks: ans.ticks,
			answerUnits: ans.units,
			answerFirstChunkShare: ans.units > 0 ? ans.segmentFirstTickUnits / ans.units : undefined,
			answerMaxTailChunkShare: ans.units > 0 && ans.ticks >= 2 ? ans.maxTailTickUnits / ans.units : undefined,
		};
	}

	/** Build a flat, JSON-safe `pi.timing` schema v2 diagnostic `details` payload. */
	buildDiagnosticDetails(
		usage?: TimingUsageLike,
		opts: DiagnosticBuildOptions = {},
	): PiTimingDetailsV2 {
		const snap = this.snapshot(opts.doneAt);
		const details: PiTimingDetailsV2 = {
			schema: PI_TIMING_SCHEMA_VERSION,
			source: opts.source ?? "client_wire",
		};
		if (opts.delivery) details.delivery = opts.delivery;
		if (snap.queueWaitMs > 0) details.queue_wait_ms = round1(snap.queueWaitMs);
		if (snap.retryCount > 0) details.retry_count = snap.retryCount;
		if (snap.ttfbMs !== undefined) details.ttfb_ms = round1(snap.ttfbMs);
		if (snap.ttftMs !== undefined) details.ttft_ms = round1(snap.ttftMs);
		if (snap.decodeMs !== undefined) details.decode_ms = round1(snap.decodeMs);
		if (snap.turnMs !== undefined) details.turn_ms = round1(snap.turnMs);

		if (isFiniteNonNegative(opts.serverTtftMs)) details.server_ttft_ms = round1(opts.serverTtftMs);
		if (isFiniteNonNegative(opts.serverDecodeMs)) details.server_decode_ms = round1(opts.serverDecodeMs);
		if (isFiniteNonNegative(opts.serverTotalMs)) details.server_total_ms = round1(opts.serverTotalMs);
		if (isFinitePositive(opts.serverTps)) details.server_tps = Math.round(opts.serverTps * 100) / 100;

		if (snap.distinctTicks > 0) details.distinct_ticks = snap.distinctTicks;
		if (snap.contentEvents > 0) details.content_events = snap.contentEvents;
		if (snap.firstChunkShare !== undefined) details.first_chunk_share = round4(snap.firstChunkShare);
		if (snap.maxTailChunkShare !== undefined) details.max_tail_chunk_share = round4(snap.maxTailChunkShare);

		if (snap.thinkingTicks > 0) {
			details.thinking_active_ms = round1(snap.thinkingActiveMs);
			details.thinking_ticks = snap.thinkingTicks;
			details.thinking_units = round1(snap.thinkingUnits);
		}
		if (snap.answerTicks > 0) {
			details.answer_active_ms = round1(snap.answerActiveMs);
			details.answer_ticks = snap.answerTicks;
			details.answer_units = round1(snap.answerUnits);
			if (snap.answerFirstChunkShare !== undefined) {
				details.answer_first_chunk_share = round4(snap.answerFirstChunkShare);
			}
			if (snap.answerMaxTailChunkShare !== undefined) {
				details.answer_max_tail_chunk_share = round4(snap.answerMaxTailChunkShare);
			}
		}

		if (usage?.output && usage.output > 0) details.output_tokens = usage.output;
		if (usage?.reasoning && usage.reasoning > 0) details.reasoning_tokens = usage.reasoning;
		if (snap.observedUnits > 0) details.observed_units = round1(snap.observedUnits);
		details.complete = opts.complete ?? snap.distinctTicks > 0;

		return details;
	}

	/** Attach `{ type: "pi.timing", ... }` onto an `AssistantMessage`. */
	attachDiagnostic<
		TMessage extends {
			usage?: TimingUsageLike;
			diagnostics?: Array<{ type: string; timestamp: number; details?: Record<string, unknown> }>;
		},
	>(message: TMessage, opts: DiagnosticBuildOptions = {}): PiTimingDetailsV2 | undefined {
		if (this._attemptStartedAt <= 0 && !isFiniteNonNegative(opts.serverDecodeMs) && !isFinitePositive(opts.serverTps)) {
			return undefined;
		}
		const details = this.buildDiagnosticDetails(message.usage, opts);
		message.diagnostics = [
			...(message.diagnostics ?? []),
			{ type: PI_TIMING_DIAGNOSTIC_TYPE, timestamp: Date.now(), details: details as Record<string, unknown> },
		];
		return details;
	}

	private _resetStreamState(): void {
		this._contentEvents = 0;
		this._global = createTickAccumulator();
		this._thinking = createPhaseAccumulator();
		this._answer = createPhaseAccumulator();
		this._activePhase = null;
	}

	private _pushGlobalTick(units: number, at: number): void {
		const g = this._global;
		g.totalUnits += units;
		if (g.tickCount === 0) {
			g.tickCount = 1;
			g.firstTickAt = at;
			g.curTickStart = at;
			g.curTickLast = at;
			g.curTickUnits = units;
			g.firstTickUnits = units;
			g.lastTickAt = at;
			return;
		}
		if (at - g.curTickStart <= this._tickCoalesceMs) {
			g.curTickUnits += units;
			if (at > g.curTickLast) g.curTickLast = at;
			if (at > g.lastTickAt) g.lastTickAt = at;
			if (g.tickCount === 1) g.firstTickUnits = g.curTickUnits;
			return;
		}
		// Flush closing tick before opening the new tick.
		if (g.tickCount === 1) {
			g.firstTickUnits = g.curTickUnits;
		} else if (g.curTickUnits > g.maxTailTickUnits) {
			g.maxTailTickUnits = g.curTickUnits;
		}
		g.tickCount += 1;
		g.curTickStart = at;
		g.curTickLast = at;
		g.curTickUnits = units;
		if (at > g.lastTickAt) g.lastTickAt = at;
	}

	private _pushPhaseTick(p: PhaseAccumulator, units: number, at: number): void {
		p.units += units;
		if (!p.inSegment) {
			p.inSegment = true;
			p.segmentTicks = 1;
			p.ticks += 1;
			p.curTickStart = at;
			p.curTickLast = at;
			p.curTickUnits = units;
			return;
		}
		const dt = Math.max(0, at - p.curTickLast);
		p.activeMs += dt;
		if (at - p.curTickStart <= this._tickCoalesceMs) {
			p.curTickUnits += units;
			if (at > p.curTickLast) p.curTickLast = at;
			return;
		}
		if (p.segmentTicks === 1) {
			p.segmentFirstTickUnits += p.curTickUnits;
		} else if (p.curTickUnits > p.maxTailTickUnits) {
			p.maxTailTickUnits = p.curTickUnits;
		}
		p.segmentTicks += 1;
		p.ticks += 1;
		p.curTickStart = at;
		p.curTickLast = at;
		p.curTickUnits = units;
	}

	private _closePhaseSegment(p: PhaseAccumulator): void {
		if (!p.inSegment) return;
		if (p.segmentTicks === 1) {
			p.segmentFirstTickUnits += p.curTickUnits;
		} else if (p.curTickUnits > p.maxTailTickUnits) {
			p.maxTailTickUnits = p.curTickUnits;
		}
		p.inSegment = false;
		p.segmentTicks = 0;
		p.curTickStart = 0;
		p.curTickLast = 0;
		p.curTickUnits = 0;
	}

	private _readGlobalStats(): {
		tickCount: number;
		firstTickAt: number;
		lastTickAt: number;
		firstTickUnits: number;
		maxTailTickUnits: number;
		totalUnits: number;
	} {
		const g = this._global;
		const firstTickUnits = g.tickCount === 1 ? g.curTickUnits : g.firstTickUnits;
		const maxTailTickUnits = g.tickCount >= 2 ? Math.max(g.maxTailTickUnits, g.curTickUnits) : 0;
		return {
			tickCount: g.tickCount,
			firstTickAt: g.firstTickAt,
			lastTickAt: g.lastTickAt,
			firstTickUnits,
			maxTailTickUnits,
			totalUnits: g.totalUnits,
		};
	}

	private _readPhaseStats(p: PhaseAccumulator): {
		activeMs: number;
		ticks: number;
		units: number;
		segmentFirstTickUnits: number;
		maxTailTickUnits: number;
	} {
		let segmentFirstTickUnits = p.segmentFirstTickUnits;
		let maxTailTickUnits = p.maxTailTickUnits;
		if (p.inSegment) {
			if (p.segmentTicks === 1) segmentFirstTickUnits += p.curTickUnits;
			else if (p.curTickUnits > maxTailTickUnits) maxTailTickUnits = p.curTickUnits;
		}
		return {
			activeMs: p.activeMs,
			ticks: p.ticks,
			units: p.units,
			segmentFirstTickUnits,
			maxTailTickUnits,
		};
	}

	private _emit(channel: string, payload: unknown): void {
		try {
			this._events?.emit(channel, payload);
		} catch {
			/* never let event-bus listeners break streaming */
		}
	}
}

/** Factory helper for providers creating one recorder per stream call. */
export function createTimingRecorder(options?: TimingRecorderOptions): StreamTimingRecorder {
	return new StreamTimingRecorder(options);
}

// ── Diagnostic extraction (v2 + v1 + legacy *_timing) ───────────────────────

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFinitePositive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function finiteShare(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function parseSource(value: unknown): TimingSource | undefined {
	if (value === "server" || value === "client_wire" || value === "client_events") return value;
	return undefined;
}

function parseDelivery(value: unknown): TimingDelivery | undefined {
	if (value === "streamed" || value === "buffered" || value === "non_streaming") return value;
	return undefined;
}

function parseTimingKind(value: unknown): TimingKind | undefined {
	if (value === "decode" || value === "turn") return value;
	if (value === "whole-turn" || value === "whole_turn") return "turn";
	return undefined;
}

/**
 * Extract normalized `ProviderTiming` from `AssistantMessage.diagnostics`.
 * Prefers `pi.timing` (highest schema version) over legacy `devin_timing` / `*_timing`.
 */
export function extractProviderTiming(message: { diagnostics?: unknown }): ProviderTiming | undefined {
	if (!Array.isArray(message.diagnostics)) return undefined;
	let modern: ProviderTiming | undefined;
	let legacy: ProviderTiming | undefined;

	for (const d of message.diagnostics as Array<{ type?: unknown; details?: unknown }>) {
		if (!d || typeof d.type !== "string") continue;
		const type = d.type;
		if (type !== PI_TIMING_DIAGNOSTIC_TYPE && type !== "devin_timing" && !type.endsWith("_timing")) continue;
		const details = d.details;
		if (!details || typeof details !== "object") continue;

		const f = details as Record<string, unknown>;
		const schema = isFinitePositive(f.schema) ? f.schema : undefined;
		const ttftMs = isFiniteNonNegative(f.ttft_ms) ? f.ttft_ms : undefined;
		const decodeMs = isFiniteNonNegative(f.decode_ms) ? f.decode_ms : undefined;
		const turnMs = isFiniteNonNegative(f.turn_ms)
			? f.turn_ms
			: isFiniteNonNegative(f.total_ms)
				? f.total_ms
				: isFiniteNonNegative(f.server_total_ms)
					? f.server_total_ms
					: undefined;
		const outputTokens = isFiniteNonNegative(f.output_tokens) ? f.output_tokens : undefined;
		const tps = isFiniteNonNegative(f.tps) ? f.tps : undefined;

		let kind = parseTimingKind(f.tps_kind);
		if (kind === undefined) {
			if (type === "devin_timing") kind = "turn";
			else if (tps !== undefined && turnMs !== undefined && decodeMs === undefined) kind = "turn";
			else if (tps !== undefined) kind = "decode";
		}

		const timing: ProviderTiming = {
			schema,
			source: parseSource(f.source),
			delivery: parseDelivery(f.delivery) ?? (type === "devin_timing" ? "buffered" : undefined),
			queueWaitMs: isFiniteNonNegative(f.queue_wait_ms) ? f.queue_wait_ms : undefined,
			retryCount: isFiniteNonNegative(f.retry_count) ? f.retry_count : undefined,
			ttfbMs: isFiniteNonNegative(f.ttfb_ms) ? f.ttfb_ms : undefined,
			ttftMs,
			decodeMs,
			turnMs,
			serverTtftMs: isFiniteNonNegative(f.server_ttft_ms) ? f.server_ttft_ms : undefined,
			serverDecodeMs: isFiniteNonNegative(f.server_decode_ms) ? f.server_decode_ms : undefined,
			serverTotalMs: isFiniteNonNegative(f.server_total_ms) ? f.server_total_ms : undefined,
			serverTps: isFinitePositive(f.server_tps) ? f.server_tps : undefined,
			distinctTicks: isFiniteNonNegative(f.distinct_ticks) ? f.distinct_ticks : undefined,
			contentEvents: isFiniteNonNegative(f.content_events) ? f.content_events : undefined,
			firstChunkShare: finiteShare(f.first_chunk_share),
			maxTailChunkShare: finiteShare(f.max_tail_chunk_share),
			thinkingActiveMs: isFiniteNonNegative(f.thinking_active_ms) ? f.thinking_active_ms : undefined,
			thinkingTicks: isFiniteNonNegative(f.thinking_ticks) ? f.thinking_ticks : undefined,
			thinkingUnits: isFiniteNonNegative(f.thinking_units) ? f.thinking_units : undefined,
			answerActiveMs: isFiniteNonNegative(f.answer_active_ms) ? f.answer_active_ms : undefined,
			answerTicks: isFiniteNonNegative(f.answer_ticks) ? f.answer_ticks : undefined,
			answerUnits: isFiniteNonNegative(f.answer_units) ? f.answer_units : undefined,
			answerFirstChunkShare: finiteShare(f.answer_first_chunk_share),
			answerMaxTailChunkShare: finiteShare(f.answer_max_tail_chunk_share),
			outputTokens,
			reasoningTokens: isFiniteNonNegative(f.reasoning_tokens) ? f.reasoning_tokens : undefined,
			observedUnits: isFiniteNonNegative(f.observed_units) ? f.observed_units : undefined,
			complete: typeof f.complete === "boolean" ? f.complete : undefined,
			tps,
			tpsKind: kind,
			answerDecodeMs: isFiniteNonNegative(f.answer_decode_ms) ? f.answer_decode_ms : undefined,
			answerTokens: isFiniteNonNegative(f.answer_tokens) ? f.answer_tokens : undefined,
			answerTps: isFiniteNonNegative(f.answer_tps) ? f.answer_tps : undefined,
		};

		if (type === PI_TIMING_DIAGNOSTIC_TYPE) {
			// Prefer the latest / highest-schema pi.timing entry if multiple exist.
			if (!modern || (timing.schema ?? 1) >= (modern.schema ?? 1)) modern = timing;
		} else {
			legacy ??= timing;
		}
	}

	return modern ?? legacy;
}

// ── Raw `provider_stream_event` chunk & server-timing extractors ─────────────

export interface ExtractedWirePiece {
	kind: TimingContentKind;
	text: string;
}

export interface ExtractedServerTiming {
	serverDecodeMs?: number;
	serverTtftMs?: number;
	serverTps?: number;
	outputTokens?: number;
}

const OPENAI_REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;

/**
 * Extract content deltas from a raw provider stream event (from Pi's
 * `provider_stream_event` hook, which runs inside built-in API loops BEFORE
 * `EventStream.push()` and TUI render backpressure).
 */
export function extractRawStreamPieces(api: string, data: unknown): ExtractedWirePiece[] {
	if (!data || typeof data !== "object") return [];
	const obj = data as Record<string, any>;
	const out: ExtractedWirePiece[] = [];

	switch (api) {
		case "openai-completions":
		case "mistral-conversations": {
			const root = obj.data && typeof obj.data === "object" ? obj.data : obj;
			// Mistral v2 conversations delta event
			if (obj.type === "message.output.delta" && typeof obj.content === "string" && obj.content.length > 0) {
				out.push({ kind: "text", text: obj.content });
				return out;
			}
			const choice = Array.isArray(root.choices) ? root.choices[0] : undefined;
			const delta = choice?.delta;
			if (!delta || typeof delta !== "object") return out;
			for (const field of OPENAI_REASONING_FIELDS) {
				const v = delta[field];
				if (typeof v === "string" && v.length > 0) {
					out.push({ kind: "thinking", text: v });
					break;
				}
			}
			if (typeof delta.content === "string" && delta.content.length > 0) {
				out.push({ kind: "text", text: delta.content });
			}
			if (Array.isArray(delta.tool_calls)) {
				for (const tc of delta.tool_calls) {
					const args = tc?.function?.arguments ?? tc?.custom?.input ?? "";
					const name = tc?.function?.name ?? tc?.custom?.name ?? "";
					const combined = (typeof name === "string" ? name : "") + (typeof args === "string" ? args : "");
					if (combined.length > 0 || tc?.id) {
						out.push({ kind: "toolcall", text: combined });
					}
				}
			}
			return out;
		}

		case "anthropic-messages": {
			if (obj.type === "content_block_delta" && obj.delta && typeof obj.delta === "object") {
				const d = obj.delta;
				if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking.length > 0) {
					out.push({ kind: "thinking", text: d.thinking });
				} else if (d.type === "text_delta" && typeof d.text === "string" && d.text.length > 0) {
					out.push({ kind: "text", text: d.text });
				} else if (d.type === "input_json_delta" && typeof d.partial_json === "string" && d.partial_json.length > 0) {
					out.push({ kind: "toolcall", text: d.partial_json });
				}
			} else if (obj.type === "content_block_start" && obj.content_block?.type === "tool_use") {
				const name = typeof obj.content_block.name === "string" ? obj.content_block.name : "";
				out.push({ kind: "toolcall", text: name });
			}
			return out;
		}

		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses": {
			const t = obj.type;
			if (t === "response.output_text.delta" && typeof obj.delta === "string" && obj.delta.length > 0) {
				out.push({ kind: "text", text: obj.delta });
			} else if (
				(t === "response.reasoning_summary_text.delta" || t === "response.reasoning_text.delta") &&
				typeof obj.delta === "string" &&
				obj.delta.length > 0
			) {
				out.push({ kind: "thinking", text: obj.delta });
			} else if (
				(t === "response.function_call_arguments.delta" || t === "response.custom_tool_call_input.delta") &&
				typeof obj.delta === "string" &&
				obj.delta.length > 0
			) {
				out.push({ kind: "toolcall", text: obj.delta });
			} else if (t === "response.output_item.added" && (obj.item?.type === "function_call" || obj.item?.type === "custom_tool_call")) {
				out.push({ kind: "toolcall", text: typeof obj.item.name === "string" ? obj.item.name : "" });
			}
			return out;
		}

		case "google-generative-ai":
		case "google-vertex": {
			const parts = obj.candidates?.[0]?.content?.parts;
			if (!Array.isArray(parts)) return out;
			for (const p of parts) {
				if (!p || typeof p !== "object") continue;
				if (typeof p.text === "string" && p.text.length > 0) {
					out.push({ kind: p.thought ? "thinking" : "text", text: p.text });
				} else if (p.functionCall) {
					const name = typeof p.functionCall.name === "string" ? p.functionCall.name : "";
					let args = "";
					try {
						if (p.functionCall.args) args = JSON.stringify(p.functionCall.args);
					} catch {}
					out.push({ kind: "toolcall", text: name + args });
				}
			}
			return out;
		}

		case "google-interactions": {
			const delta = obj.delta;
			if (delta && typeof delta === "object") {
				if (delta.type === "text" && typeof delta.text === "string" && delta.text.length > 0) {
					out.push({ kind: "text", text: delta.text });
				} else if (delta.type === "thought_summary" && typeof delta.text === "string" && delta.text.length > 0) {
					out.push({ kind: "thinking", text: delta.text });
				} else if (delta.type === "function_call" && typeof delta.arguments === "string" && delta.arguments.length > 0) {
					out.push({ kind: "toolcall", text: delta.arguments });
				}
			}
			return out;
		}

		case "bedrock-converse-stream": {
			const delta = obj.contentBlockDelta?.delta;
			if (delta && typeof delta === "object") {
				if (typeof delta.text === "string" && delta.text.length > 0) {
					out.push({ kind: "text", text: delta.text });
				} else if (typeof delta.reasoningContent?.text === "string" && delta.reasoningContent.text.length > 0) {
					out.push({ kind: "thinking", text: delta.reasoningContent.text });
				} else if (typeof delta.toolUse?.input === "string" && delta.toolUse.input.length > 0) {
					out.push({ kind: "toolcall", text: delta.toolUse.input });
				}
			} else if (obj.contentBlockStart?.start?.toolUse) {
				const name = typeof obj.contentBlockStart.start.toolUse.name === "string"
					? obj.contentBlockStart.start.toolUse.name
					: "";
				out.push({ kind: "toolcall", text: name });
			}
			return out;
		}

		case "pi-messages": {
			if (obj.type === "text_delta" && typeof obj.delta === "string" && obj.delta.length > 0) {
				out.push({ kind: "text", text: obj.delta });
			} else if (obj.type === "thinking_delta" && typeof obj.delta === "string" && obj.delta.length > 0) {
				out.push({ kind: "thinking", text: obj.delta });
			} else if (obj.type === "toolcall_delta" && typeof obj.delta === "string" && obj.delta.length > 0) {
				out.push({ kind: "toolcall", text: obj.delta });
			} else if (obj.type === "toolcall_start") {
				out.push({ kind: "toolcall", text: typeof obj.toolName === "string" ? obj.toolName : "" });
			}
			return out;
		}

		default:
			return out;
	}
}

/**
 * Opportunistically extract upstream server-reported timing from raw provider
 * chunks (llama.cpp `timings`, Ollama `eval_duration`, Groq `x_groq.usage`,
 * Cerebras `time_info`).
 */
export function extractRawServerTiming(data: unknown): ExtractedServerTiming | undefined {
	if (!data || typeof data !== "object") return undefined;
	const obj = data as Record<string, any>;

	// llama.cpp server: chunk.timings = { predicted_ms, predicted_n, predicted_per_second, prompt_ms }
	if (obj.timings && typeof obj.timings === "object") {
		const t = obj.timings;
		const predictedMs = isFinitePositive(t.predicted_ms) ? t.predicted_ms : undefined;
		const predictedPerSec = isFinitePositive(t.predicted_per_second) ? t.predicted_per_second : undefined;
		const promptMs = isFiniteNonNegative(t.prompt_ms) ? t.prompt_ms : undefined;
		const predictedN = isFinitePositive(t.predicted_n) ? t.predicted_n : undefined;
		if (predictedMs !== undefined || predictedPerSec !== undefined) {
			return {
				serverDecodeMs: predictedMs,
				serverTtftMs: promptMs,
				serverTps: predictedPerSec,
				outputTokens: predictedN,
			};
		}
	}

	// Ollama native/compat: eval_duration (ns), prompt_eval_duration (ns), eval_count
	if (isFinitePositive(obj.eval_duration)) {
		const serverDecodeMs = obj.eval_duration / 1e6;
		const serverTtftMs = isFiniteNonNegative(obj.prompt_eval_duration) ? obj.prompt_eval_duration / 1e6 : undefined;
		const outputTokens = isFinitePositive(obj.eval_count) ? obj.eval_count : undefined;
		const serverTps = outputTokens !== undefined && serverDecodeMs > 0
			? outputTokens / (serverDecodeMs / 1000)
			: undefined;
		return { serverDecodeMs, serverTtftMs, serverTps, outputTokens };
	}

	// Groq: x_groq.usage = { completion_time (sec), prompt_time (sec), completion_tokens }
	const groqUsage = obj.x_groq?.usage ?? obj.usage;
	if (groqUsage && typeof groqUsage === "object" && isFinitePositive(groqUsage.completion_time)) {
		const serverDecodeMs = groqUsage.completion_time * 1000;
		const serverTtftMs = isFiniteNonNegative(groqUsage.prompt_time) ? groqUsage.prompt_time * 1000 : undefined;
		const outputTokens = isFinitePositive(groqUsage.completion_tokens) ? groqUsage.completion_tokens : undefined;
		return { serverDecodeMs, serverTtftMs, outputTokens };
	}

	// Cerebras: time_info = { completion_time (sec), prompt_time (sec) }
	if (obj.time_info && typeof obj.time_info === "object" && isFinitePositive(obj.time_info.completion_time)) {
		const serverDecodeMs = obj.time_info.completion_time * 1000;
		const serverTtftMs = isFiniteNonNegative(obj.time_info.prompt_time) ? obj.time_info.prompt_time * 1000 : undefined;
		return { serverDecodeMs, serverTtftMs };
	}

	return undefined;
}
