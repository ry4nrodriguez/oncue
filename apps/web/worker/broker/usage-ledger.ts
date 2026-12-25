/**
 * One forwarded model call as the session's usage ledger counts it: the
 * provider's own counters (`stream-usage.ts`) made into token kinds that do
 * not overlap by the model's counting rule, and priced once, when the call
 * ends, by `costOfCall` in `@oncue/models`.
 *
 * Pure, and numbers and ids only: nothing here reads a request, an answer's
 * text, or a credential. The provider and model are the ones the broker
 * authorized the call for, never the answer's own `model` string.
 */

import {
  type CountingRuleId,
  costOfCall,
  countCall,
  findEntry,
  type RawUsage,
  withoutOutput,
} from "@oncue/models";
import type { TokenCounts } from "@oncue/protocol";
import type { ProviderId } from "./providers/adapter";
import type { StreamEnd, StreamUsage } from "./stream-usage";

/** What the broker knows about one call once its answer has stopped passing. */
export interface ModelCall {
  /** The connection's provider, from the broker's own authorization. */
  readonly provider: ProviderId;
  /** The model the call's token was scoped to. */
  readonly modelId: string;
  readonly usage: StreamUsage;
  readonly ended: StreamEnd;
  /** When the answer stopped, ISO 8601: the price in force then is the one charged. */
  readonly at: string;
}

/**
 * Where a call's cost came from: the model's list price, or nowhere because
 * OnCue carries no price for the model on that date.
 */
export type CostSource = "list" | "unpriced";

/**
 * One call's addition to the ledger. Every count is of tokens of one kind
 * only, so no token is in two fields:
 *
 * - `tokens.inputTokens`: input neither read from the cache nor written to it.
 * - `tokens.cachedInputTokens`: input read from the cache.
 * - `tokens.cacheWriteTokens`: input written to the cache at the provider's
 *   short-lived rate (Anthropic's 5-minute write, OpenAI's write).
 * - `cacheWrite1hTokens`: input written to the cache for one hour, which is
 *   priced apart and so is not in `tokens.cacheWriteTokens`.
 * - `tokens.outputTokens`: output, less `tokens.reasoningTokens` where the
 *   provider reports reasoning apart (OpenAI). Anthropic's thinking is inside
 *   its output and its `reasoningTokens` is 0.
 */
export interface UsageReport {
  readonly provider: ProviderId;
  readonly modelId: string;
  readonly tokens: TokenCounts;
  readonly cacheWrite1hTokens: number;
  /**
   * The answer stopped before its end. Its output is not counted, because the
   * provider had not yet said what it came to; whatever input it had reported
   * is.
   */
  readonly interrupted: boolean;
  /** The call read past its model's long-context line, and was priced at the higher tier. */
  readonly longContext: boolean;
  /**
   * What the call cost, in whole nanodollars (a billionth of a US dollar),
   * at the price `costSource` names; 0 when unpriced. Optional so a report
   * from an older Worker still parses.
   */
  readonly costNanoUsd?: number;
  readonly costSource?: CostSource;
  /** The first day of the price schedule that priced the call, `YYYY-MM-DD`; absent when unpriced. */
  readonly priceFrom?: string;
}

/** The ledger's reading of one call, priced when it ended. */
/** How each provider counts a call, for a model OnCue does not carry. */
const PROVIDER_COUNTING: Record<ProviderId, CountingRuleId> = {
  anthropic: "anthropic",
  openai: "openai-responses",
  google: "google",
  xai: "openai-responses",
  meta: "openai-responses",
};

export function usageReportOf(call: ModelCall): UsageReport {
  const entry = findEntry(call.provider, call.modelId);
  const { cacheWrite1hTokens, ...counters } = call.usage;
  // The stream reader names the long-lived write for Anthropic's one hour.
  const raw: RawUsage =
    cacheWrite1hTokens === undefined
      ? counters
      : { ...counters, cacheWriteLongTokens: cacheWrite1hTokens };
  // A model OnCue does not carry is counted as its provider's models are.
  const rule = entry?.counting ?? PROVIDER_COUNTING[call.provider];
  const counted = countCall(rule, raw);
  const interrupted = call.ended === "cancelled";
  const charged = interrupted ? withoutOutput(counted) : counted;
  const cost = entry === null ? null : costOfCall(entry, charged, call.at);
  return {
    provider: call.provider,
    modelId: call.modelId,
    tokens: {
      inputTokens: charged.input,
      cachedInputTokens: charged.cacheRead,
      cacheWriteTokens: charged.cacheWriteShort,
      outputTokens: charged.output,
      reasoningTokens: charged.reasoning,
    },
    cacheWrite1hTokens: charged.cacheWriteLong,
    interrupted,
    longContext: cost?.aboveFirstTier ?? false,
    ...(cost === null
      ? { costNanoUsd: 0, costSource: "unpriced" as const }
      : { costNanoUsd: cost.nanoUsd, costSource: "list" as const, priceFrom: cost.priceFrom }),
  };
}
