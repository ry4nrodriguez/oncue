// A provider's raw counters made into token kinds that do not overlap, so each
// kind is summed and priced once. One named rule per provider's usage shape.

import type { CountingRuleId } from "./entry";

/** The counters a provider reported for one call, under OnCue's names; any may be missing. */
export interface RawUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  /** Every token written to the cache, whatever its lifetime. */
  readonly cacheWriteTokens?: number;
  /** The part of `cacheWriteTokens` written for the long lifetime. */
  readonly cacheWriteLongTokens?: number;
  /** Reasoning: inside `outputTokens` under the Responses rule, beside it under Google's. */
  readonly reasoningTokens?: number;
}

/**
 * One call, each token in exactly one field:
 *
 * - `input`: input neither read from the cache nor written to it.
 * - `cacheRead`: input read from the cache.
 * - `cacheWriteShort`, `cacheWriteLong`: input written to the cache at each lifetime.
 * - `output`: output less `reasoning` where the provider reports reasoning apart.
 * - `reasoning`: reasoning reported apart; 0 where it is inside `output`.
 */
export interface CountedCall {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWriteShort: number;
  readonly cacheWriteLong: number;
  readonly output: number;
  readonly reasoning: number;
}

/** A difference of two counters that should never be negative, held at zero if a provider's report disagrees with itself. */
function less(total: number, ...parts: readonly number[]): number {
  return Math.max(0, total - parts.reduce((sum, part) => sum + part, 0));
}

/** Anthropic reports uncached input, cache reads and cache writes apart, and thinking inside output. */
function anthropic(usage: RawUsage): CountedCall {
  const long = usage.cacheWriteLongTokens ?? 0;
  // The long part is inside the write total; a total that is missing or
  // smaller than its part is taken to be that part.
  const writes = Math.max(usage.cacheWriteTokens ?? 0, long);
  return {
    input: usage.inputTokens ?? 0,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWriteShort: writes - long,
    cacheWriteLong: long,
    output: usage.outputTokens ?? 0,
    reasoning: 0,
  };
}

/** OpenAI's Responses API reports cache reads and writes inside input, and reasoning inside output. */
function openaiResponses(usage: RawUsage): CountedCall {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const long = usage.cacheWriteLongTokens ?? 0;
  const writes = Math.max(usage.cacheWriteTokens ?? 0, long);
  const reasoning = usage.reasoningTokens ?? 0;
  return {
    input: less(usage.inputTokens ?? 0, cacheRead, writes),
    cacheRead,
    cacheWriteShort: writes - long,
    cacheWriteLong: long,
    output: less(usage.outputTokens ?? 0, reasoning),
    reasoning,
  };
}

/**
 * Google's generateContent reports cache reads inside the prompt count and
 * thinking apart from the answer's tokens. The prompt count the reader gives
 * already holds the tokens a hosted tool added to it.
 */
function google(usage: RawUsage): CountedCall {
  const cacheRead = usage.cacheReadTokens ?? 0;
  return {
    input: less(usage.inputTokens ?? 0, cacheRead),
    cacheRead,
    cacheWriteShort: 0,
    cacheWriteLong: 0,
    output: usage.outputTokens ?? 0,
    reasoning: usage.reasoningTokens ?? 0,
  };
}

const RULES: Readonly<Record<CountingRuleId, (usage: RawUsage) => CountedCall>> = {
  anthropic,
  "openai-responses": openaiResponses,
  google,
};

/** One call's counters under the rule its model names. */
export function countCall(rule: CountingRuleId, usage: RawUsage): CountedCall {
  return RULES[rule](usage);
}

/** Everything the call read, cached or written or not: what a price tier is drawn on. */
export function inputSide(call: CountedCall): number {
  return call.input + call.cacheRead + call.cacheWriteShort + call.cacheWriteLong;
}

/** A call whose answer stopped before its end: its output is not counted, because the provider had not said what it came to. */
export function withoutOutput(call: CountedCall): CountedCall {
  return { ...call, output: 0, reasoning: 0 };
}
