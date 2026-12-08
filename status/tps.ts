/**
 * Token Speed Engine — TPS + TTFT Tracking
 *
 * Two rates are deliberately kept apart:
 *
 *   decode TPS = output tokens / (last content event - first content event)
 *   turn TPS   = output tokens / (request start - last content event)
 *
 * Decode TPS describes generation after the first token; turn TPS is the rate
 * the user actually experiences (it includes TTFT, queue waits and retries).
 * When a provider buffers output or hides reasoning, decode time collapses or
 * misses tokens, so the engine reports turn TPS instead and the header marks it
 * with `~`.
 *
 * TTFT is the wall-clock time from the request being sent to the first
 * generated content event. Content includes text, thinking and tool-call
 * arguments: a tool-only response has a first token too.
 *
 * Providers that know more than the event stream exposes (queue time, retries,
 * server-side timing, a buffered stream) can attach a `pi.timing` diagnostic to
 * the final AssistantMessage. Its fields are defined by ProviderTiming below.
 */

export type TimingKind = "decode" | "turn";

export interface ProviderTiming {
    /** Model TTFT: actual upstream send (after queue/retry) -> first content. */
    ttftMs?: number;
    /** Provider-computed TPS. `tpsKind` defines its denominator. */
    tps?: number;
    tpsKind?: TimingKind;
    /** Decode window: first content -> last content. */
    decodeMs?: number;
    /** Whole-turn window: actual upstream send -> last content. Excludes queueMs. */
    turnMs?: number;
    /** Queue/retry wait excluded from ttftMs and turnMs. */
    queueMs?: number;
    /** Final output token count, when usage.output is unavailable. */
    outputTokens?: number;
    /** False when the provider knows some output was not streamed/observed. */
    complete?: boolean;
}

export interface UsageSnapshot {
    output?: number;
    reasoning?: number;
}

type ContentKind = "text" | "thinking" | "toolcall";

interface BlockStats {
    chars: number;
    units: number;
}

interface TokenSample {
    at: number;
    tokens: number;
}

/**
 * Character weight for the live estimate. Pi uses a flat chars/4 heuristic;
 * that badly undercounts CJK, where one character is usually one token. ASCII
 * keeps the 4-chars-per-token shape, wide characters and emoji count as one.
 * This is only a streaming estimate: the final rate uses usage.output whenever
 * the provider reports it.
 */
function textUnits(text: string): number {
    let units = 0;
    for (const char of text) {
        const cp = char.codePointAt(0) ?? 0;
        units += isWideCodePoint(cp) ? 1 : 0.25;
    }
    return units;
}

function isWideCodePoint(cp: number): boolean {
    return (
        (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
        (cp >= 0x2e80 && cp <= 0x9fff) || // CJK radicals, kana, CJK unified ideographs
        (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
        (cp >= 0xac00 && cp <= 0xd7af) || // Hangul syllables
        (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
        (cp >= 0xfe10 && cp <= 0xfe6f) || // CJK compatibility forms
        (cp >= 0xff00 && cp <= 0xffef) || // Fullwidth forms
        (cp >= 0x1f000 && cp <= 0x1faff) || // Emoji and pictographs
        (cp >= 0x20000 && cp <= 0x3ffff) // CJK Extension B and beyond
    );
}

/** Token estimate for a whole string, using the same weights as the engine. */
export function estimateTokensFromText(text: string): number {
    return Math.ceil(textUnits(text));
}

export class TokenSpeedEngine {
    private _waiting = false;
    private _isStreaming = false;
    private _finished = false;

    /** Request start: before_provider_request, or AssistantMessage.timestamp. */
    private _requestStartTime = 0;
    /** First successful HTTP response; splits queue/retry wait from model TTFT. */
    private _responseStartTime = 0;

    private _firstContentAt = 0;
    private _lastContentAt = 0;
    private _ttftMs = 0;
    private _generationStartTime = 0;
    private _generationEndTime = 0;
    private _finishedAt = 0;
    private _durationMs: number | undefined;

    // Approximate streaming token count (cumulative, not per-delta).
    private _charCount = 0;
    private _units = 0;
    private _approxTokenCount = 0;
    private _realOutputTokens = 0;
    private _samples: TokenSample[] = [];
    private _blocks = new Map<string, BlockStats>();
    private _kindUnits: Record<ContentKind, number> = { text: 0, thinking: 0, toolcall: 0 };

    // Provider-authoritative timing (message diagnostics, e.g. pi.timing).
    private _providerTtftMs: number | undefined;
    private _providerWaitMs: number | undefined;
    private _providerTps: number | undefined;
    private _providerTpsKind: TimingKind | undefined;
    private _providerDecodeMs: number | undefined;
    private _providerTurnMs: number | undefined;
    private _providerComplete: boolean | undefined;

    /** True when `tps` uses the whole-turn denominator, not the decode window. */
    private _wholeTurnTps = false;

    private readonly TPS_WINDOW_MS = 1000;
    private readonly SAMPLE_COMPACTION_THRESHOLD = 5000;
    private readonly BURST_WINDOW_MS = 250;
    private readonly BURST_MIN_OUTPUT_TOKENS = 8;

    get isWaiting() { return this._waiting; }
    get isStreaming() { return this._isStreaming; }
    get hasFirstContent() { return this._firstContentAt > 0; }

    /** True when `tps` is a whole-turn rate, not a decode-window rate. */
    get isWholeTurnTps() { return this._wholeTurnTps; }

    /** Final rate is based on the character estimate because usage.output was absent. */
    get isEstimated() { return this._finished && this._realOutputTokens <= 0; }

    /** Best token count available: provider usage when finished, otherwise the estimate. */
    get tokenCount(): number {
        return this._finished && this._realOutputTokens > 0
            ? this._realOutputTokens
            : this._approxTokenCount;
    }

    /** Decode elapsed ms (first content -> last content). Frozen at finish(). */
    get elapsedMs(): number {
        if (this._firstContentAt === 0) return 0;
        const end = this._finished
            ? (this._generationEndTime || this._finishedAt || Date.now())
            : Date.now();
        return Math.max(0, end - this._firstContentAt);
    }
    get elapsedSeconds(): number { return this.elapsedMs / 1000; }

    /** Provider decode window when supplied, otherwise first -> last content. */
    get decodeMs(): number {
        if (this._providerDecodeMs !== undefined) return this._providerDecodeMs;
        if (this._firstContentAt === 0) return 0;
        const end = this._lastContentAt || (this._finished ? this._finishedAt : Date.now());
        return Math.max(0, end - this._firstContentAt);
    }

    /** Whole-turn window: request start (or provider turn window) -> last content. */
    get turnMs(): number {
        if (this._providerTurnMs !== undefined) {
            return this._providerTurnMs + (this._providerWaitMs ?? 0);
        }
        if (this._durationMs !== undefined) return this._durationMs;
        if (this._requestStartTime === 0) return 0;
        const end = this._finishedAt || Date.now();
        return Math.max(0, end - this._requestStartTime);
    }

    /**
     * Time spent waiting before the provider started responding: queue, retry
     * backoff and HTTP setup. When a provider publishes queue_ms that wins;
     * otherwise the first 2xx after_provider_response is the marker.
     */
    get waitSec(): number {
        if (this._providerWaitMs !== undefined) return this._providerWaitMs / 1000;
        if (this._responseStartTime > 0 && this._requestStartTime > 0) {
            return Math.max(0, this._responseStartTime - this._requestStartTime) / 1000;
        }
        return 0;
    }

    /**
     * TTFT in seconds.
     *
     * Waiting: live count-up from the request start.
     * Streaming/finished: frozen at the first content event.
     * A provider timing diagnostic wins when it is present.
     */
    get ttftSec(): number {
        if (this._providerTtftMs !== undefined) return this._providerTtftMs / 1000;
        if (this._firstContentAt > 0) {
            if (this._requestStartTime === 0) return this._ttftMs / 1000;
            return Math.max(0, this._firstContentAt - this._requestStartTime) / 1000;
        }
        if ((this._waiting || this._isStreaming) && this._requestStartTime > 0) {
            return Math.max(0, Date.now() - this._requestStartTime) / 1000;
        }
        return this._ttftMs / 1000;
    }

    /**
     * Tokens per second.
     *
     * During streaming: sliding-window estimate over the last second.
     * After finish(): provider TPS, else usage.output over decode/turn window.
     * The turn window is used when content events cannot account for the output
     * (buffered stream, hidden reasoning, tool-only response with no deltas).
     */
    get tps(): number {
        if (this._providerTps !== undefined) return this._providerTps;

        if (this._finished) {
            const tokens = this._realOutputTokens > 0
                ? this._realOutputTokens
                : this._approxTokenCount;
            if (tokens <= 0) return 0;

            if (this._wholeTurnTps) {
                const ms = this.turnMs;
                return ms > 0 ? tokens / (ms / 1000) : 0;
            }

            const decode = this.decodeMs;
            if (decode > 0) return tokens / (decode / 1000);

            const ms = this.turnMs;
            return ms > 0 ? tokens / (ms / 1000) : 0;
        }

        if (this._firstContentAt === 0) return 0;
        if (this.elapsedMs < this.TPS_WINDOW_MS) return this.tps_avg;

        const windowStart = Date.now() - this.TPS_WINDOW_MS;
        let windowTokens = 0;
        for (let i = this._samples.length - 1; i >= 0; i--) {
            if (this._samples[i].at < windowStart) break;
            windowTokens += this._samples[i].tokens;
        }
        if (windowTokens === 0) return this.tps_avg;

        // A one-second window, even when the burst arrived at its very end.
        // Dividing by the distance to the oldest sample collapses to zero and
        // turns a single flush into a phantom rate.
        return windowTokens;
    }

    /** Overall average TPS (used as fallback when < 1 s of data). */
    get tps_avg(): number {
        return this.elapsedSeconds === 0 ? 0 : this.tokenCount / this.elapsedSeconds;
    }

    /**
     * Call on before_provider_request. Enters the waiting phase immediately so
     * the header can show a live TTFT and does not keep the previous turn's
     * metrics on screen while the new request is queued.
     */
    beginRequest(at = Date.now()) {
        this.resetTurnStats();
        this._requestStartTime = at;
        this._responseStartTime = 0;
        this._waiting = true;
        this._isStreaming = false;
        this._finished = false;
    }

    /** Backwards-compatible name. */
    recordHttpRequest(at = Date.now()) {
        this.beginRequest(at);
    }

    /**
     * Call on after_provider_response for a 2xx. The first successful response
     * marks where queue/retry wait ends and model TTFT begins.
     */
    recordResponse(at = Date.now()) {
        if (this._responseStartTime !== 0) return;
        if (!this._waiting && !this._isStreaming) return;
        this._responseStartTime = at;
    }

    /**
     * Call on message_start (assistant). `timestamp` is Pi's request-start
     * timestamp and is used when no before_provider_request hook fired.
     */
    start(messageTimestamp?: number) {
        // A before_provider_request hook already opened this request. Without
        // one, AssistantMessage.timestamp is the only request-start marker;
        // never reuse the previous turn's timestamp.
        if (!this._waiting) {
            this._requestStartTime = typeof messageTimestamp === "number" && messageTimestamp > 0
                ? messageTimestamp
                : Date.now();
            this._responseStartTime = 0;
        } else if (this._requestStartTime === 0) {
            this._requestStartTime = typeof messageTimestamp === "number" && messageTimestamp > 0
                ? messageTimestamp
                : Date.now();
        }
        this.resetTurnStats();
        this._waiting = false;
        this._isStreaming = true;
        this._finished = false;
    }

    /**
     * Record a content block start. `text` is the block's current full content
     * (empty for ordinary text/thinking starts, complete for redacted thinking).
     */
    recordBlockStart(kind: ContentKind, contentIndex: number, text: string) {
        if (this._finished) return;
        const mark = kind === "toolcall" || text.length > 0;
        this.updateBlock(kind, contentIndex, text, Date.now(), mark);
    }

    /** Record a streaming delta (text, thinking or tool-call JSON). */
    recordBlockDelta(kind: ContentKind, contentIndex: number, delta: string) {
        if (this._finished || delta.length === 0) return;
        this.updateBlock(kind, contentIndex, delta, Date.now(), true);
    }

    /**
     * Record a block end with its authoritative content. This also covers
     * providers that send content only in start/end and never emit deltas.
     */
    recordBlockEnd(kind: ContentKind, contentIndex: number, text: string) {
        if (this._finished) return;
        this.updateBlock(kind, contentIndex, text, Date.now(), text.length > 0);
    }

    /** Backwards-compatible text-only wrapper. */
    recordToken(delta: string) {
        this.recordBlockDelta("text", 0, delta);
    }

    /**
     * Call on message_end (assistant).
     *
     * `usage` carries the provider's final output/reasoning counts, `timing`
     * carries a provider-authoritative `pi.timing` diagnostic, and `durationMs`
     * is Pi's monotonic whole-response duration.
     */
    finish(usage?: UsageSnapshot, timing?: ProviderTiming, durationMs?: number) {
        this._waiting = false;
        this._isStreaming = false;
        this._finished = true;
        this._finishedAt = Date.now();
        this._generationEndTime = this._lastContentAt > 0 ? this._lastContentAt : this._finishedAt;
        this._durationMs = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
            ? durationMs
            : undefined;

        const outputTokens = usage?.output ?? 0;
        this._realOutputTokens = outputTokens > 0
            ? outputTokens
            : (timing?.outputTokens ?? 0);

        const queueMs = timing?.queueMs ?? 0;
        this._providerWaitMs = timing?.queueMs;
        this._providerTtftMs = timing?.ttftMs !== undefined
            ? timing.ttftMs + queueMs
            : undefined;
        this._providerTps = timing?.tps;
        this._providerTpsKind = timing?.tpsKind ?? (
            timing?.tps !== undefined && timing.turnMs !== undefined && timing.decodeMs === undefined
                ? "turn"
                : timing?.tps !== undefined
                    ? "decode"
                    : undefined
        );
        this._providerDecodeMs = timing?.decodeMs;
        this._providerTurnMs = timing?.turnMs;
        this._providerComplete = timing?.complete;

        const decodeMs = this.decodeMs;
        const realTokens = this._realOutputTokens;
        const observedTokens = this._approxTokenCount;
        const reasoningTokens = usage?.reasoning ?? 0;
        const thinkingTokens = Math.ceil(this._kindUnits.thinking);

        // Hidden reasoning is included in usage.output but never streamed as
        // thinking deltas. The decode window then misses the time spent on it.
        const hiddenReasoning = reasoningTokens > 0 && thinkingTokens < reasoningTokens * 0.5;
        const coverage = realTokens > 0 && observedTokens > 0
            ? observedTokens / realTokens
            : realTokens > 0
                ? 0
                : 1;
        const incompleteCoverage =
            realTokens > 0 &&
            (observedTokens === 0 || coverage < 0.5 || hiddenReasoning);

        this._wholeTurnTps =
            this._providerTps !== undefined
                ? this._providerTpsKind === "turn"
                : this._providerComplete === false ||
                    this._firstContentAt === 0 ||
                    incompleteCoverage ||
                    (realTokens >= this.BURST_MIN_OUTPUT_TOKENS &&
                        decodeMs > 0 &&
                        decodeMs < this.BURST_WINDOW_MS) ||
                    (realTokens > 0 && decodeMs <= 0);
        // Keep stats alive so the final status render reads the final rate.
    }

    /** Drop a waiting request that never produced an assistant message. */
    cancelWaiting() {
        if (!this._waiting) return;
        this._waiting = false;
        this._isStreaming = false;
        this._requestStartTime = 0;
        this._responseStartTime = 0;
        this.resetTurnStats();
    }

    /** Full reset (e.g. on session_shutdown). */
    stop() {
        this._waiting = false;
        this._isStreaming = false;
        this._finished = false;
        this._requestStartTime = 0;
        this._responseStartTime = 0;
        this._finishedAt = 0;
        this._durationMs = undefined;
        this.resetTurnStats();
    }

    private resetTurnStats() {
        this._firstContentAt = 0;
        this._lastContentAt = 0;
        this._finishedAt = 0;
        this._durationMs = undefined;
        this._charCount = 0;
        this._units = 0;
        this._approxTokenCount = 0;
        this._realOutputTokens = 0;
        this._samples = [];
        this._blocks.clear();
        this._kindUnits = { text: 0, thinking: 0, toolcall: 0 };
        this._ttftMs = 0;
        this._generationStartTime = 0;
        this._generationEndTime = 0;
        this._providerTtftMs = undefined;
        this._providerWaitMs = undefined;
        this._providerTps = undefined;
        this._providerTpsKind = undefined;
        this._providerDecodeMs = undefined;
        this._providerTurnMs = undefined;
        this._providerComplete = undefined;
        this._wholeTurnTps = false;
    }

    private updateBlock(
        kind: ContentKind,
        contentIndex: number,
        text: string,
        at: number,
        markFirst: boolean,
    ) {
        const key = `${kind}:${contentIndex}`;
        const previous = this._blocks.get(key) ?? { chars: 0, units: 0 };
        const chars = text.length;
        const units = textUnits(text);

        // A block may be seen at start, through deltas, and again at end. Keep
        // the maximum so the same content is never counted twice.
        const nextChars = Math.max(previous.chars, chars);
        const nextUnits = Math.max(previous.units, units);
        const charsDelta = nextChars - previous.chars;
        const unitsDelta = nextUnits - previous.units;

        if (charsDelta > 0 || unitsDelta > 0) {
            this._blocks.set(key, { chars: nextChars, units: nextUnits });
            this._charCount += charsDelta;
            this._units += unitsDelta;
            this._kindUnits[kind] += unitsDelta;

            const nextTokens = Math.ceil(this._units);
            if (nextTokens > this._approxTokenCount) {
                this._samples.push({ at, tokens: nextTokens - this._approxTokenCount });
                this._approxTokenCount = nextTokens;
                if (this._samples.length > this.SAMPLE_COMPACTION_THRESHOLD) {
                    const cutoff = Date.now() - this.TPS_WINDOW_MS * 5;
                    this._samples = this._samples.filter((sample) => sample.at >= cutoff);
                }
            }
        }

        if (markFirst && this._firstContentAt === 0) {
            this._firstContentAt = at;
            this._generationStartTime = at;
            this._ttftMs = this._requestStartTime > 0
                ? Math.max(0, at - this._requestStartTime)
                : 0;
            this._waiting = false;
        }
        if (this._lastContentAt === 0 || at > this._lastContentAt) {
            this._lastContentAt = at;
        }
    }
}
