// The one place usage is priced (record 03, "Usage"). Every reader of the
// usage tables and the session's cost so far prices through `estimateCost`,
// so the model catalog's prices can be replaced here and nowhere else.
//
// List prices only: a provider's discounts, credits, and minimums are not
// known here, so the figure is an estimate and is labelled as one.

import { CACHE_PRICES_AS_OF, findModel, PRICES_AS_OF } from "../broker/providers/catalog";

/** The ledger's token kinds, none overlapping another, and its count of long-context calls. */
export interface PricedTokens {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly longContextCalls: number;
}

export interface CostEstimate {
  /** US dollars at list prices, or `null` for a model with no listed price. */
  readonly usd: number | null;
  /** The model's display name, or `null` for a model the catalog does not list. */
  readonly modelName: string | null;
  /**
   * One-hour cache writes were priced at the short write's price, because the
   * catalog lists none of their own; the estimate is low by the difference.
   */
  readonly oneHourAtShortPrice: boolean;
  /** Some calls were past the provider's long-context line, where list prices rise. */
  readonly longContext: boolean;
}

/** When the prices `estimateCost` uses were read from the providers' pages. */
export const PRICES_READ_ON: { readonly prices: string; readonly cachePrices: string } = {
  prices: PRICES_AS_OF,
  cachePrices: CACHE_PRICES_AS_OF,
};

/**
 * One model's tokens at its list prices. The rules match the browser's
 * estimate (`costOf` in `packages/client/src/context-meter.ts`): a missing
 * cache price is charged as input, a one-hour write with no price of its own
 * at the short write's, and reasoning at the output price.
 */
export function estimateCost(
  provider: string,
  modelId: string,
  tokens: PricedTokens,
): CostEstimate {
  const spec = findModel(provider, modelId);
  const longContext = tokens.longContextCalls > 0;
  if (spec === null) {
    return { usd: null, modelName: null, oneHourAtShortPrice: false, longContext };
  }
  const price = spec.price;
  const writePerMTok = price.cacheWritePerMTok;
  const oneHourPerMTok = price.cacheWrite1hPerMTok ?? writePerMTok;
  const perMillion =
    tokens.inputTokens * price.inputPerMTok +
    tokens.cachedInputTokens * price.cacheReadPerMTok +
    tokens.cacheWriteTokens * writePerMTok +
    tokens.cacheWrite1hTokens * oneHourPerMTok +
    (tokens.outputTokens + tokens.reasoningTokens) * price.outputPerMTok;
  return {
    usd: perMillion / 1_000_000,
    modelName: spec.name,
    oneHourAtShortPrice: tokens.cacheWrite1hTokens > 0 && price.cacheWrite1hPerMTok === undefined,
    longContext,
  };
}
