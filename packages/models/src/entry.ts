// What OnCue knows about one model, in one shape for every provider. The data
// files hold the entries; `price.ts`, `count.ts` and `context.ts` hold the
// rules, so a fact is written once and every reader takes it from here.

import type { EffortLevel } from "@oncue/protocol";

/** The providers whose models OnCue carries. */
export const MODEL_PROVIDERS = ["anthropic", "openai", "google", "xai", "meta"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/**
 * `current` rows are offered, `legacy` rows are offered under a label, and
 * `history_only` rows are a retired model's name and prices, kept so old
 * sessions still read and price, and never started on again.
 */
export type ModelStatus = "current" | "legacy" | "history_only";

/**
 * Where a price tier starts: at a call whose whole input, cached or not,
 * reaches `tokens`. The edge is the provider's own: "over" a number is
 * exclusive, "at or over" is inclusive.
 */
export interface TierStart {
  readonly tokens: number;
  readonly inclusive: boolean;
}

/** One tier's prices, in USD per million tokens. */
export interface PriceTier {
  /** `null` for the first tier, which holds from the first token. */
  readonly startsAt: TierStart | null;
  readonly input: number;
  readonly cacheRead: number;
  /** The short-lived cache write (Anthropic's 5 minutes, OpenAI's 30); `null` where the provider charges none. */
  readonly cacheWriteShort: number | null;
  /** The long-lived cache write (Anthropic's 1 hour, OpenAI's 12); `null` where there is none. */
  readonly cacheWriteLong: number | null;
  /** Output, reasoning included: every provider carried bills reasoning at the output rate. */
  readonly output: number;
}

/** The prices in force from one date, the whole request taking one tier's prices. */
export interface PriceSchedule {
  /** The first day these prices apply, `YYYY-MM-DD` in UTC. */
  readonly from: string;
  /** Lowest first; each later tier starts at a larger input. */
  readonly tiers: readonly PriceTier[];
}

/** How a provider's raw usage is turned into token kinds that do not overlap (`count.ts`). */
export type CountingRuleId = "anthropic" | "openai-responses" | "google";

export interface ModelEntry {
  readonly provider: ModelProvider;
  /** The provider's own id, sent as `model` on every request. */
  readonly modelId: string;
  /** Other ids the provider answers to; recognised in history, never sent. */
  readonly aliases: readonly string[];
  /** The provider's own display name. */
  readonly name: string;
  readonly status: ModelStatus;
  /** A `legacy` row that is a provider's preview, not a retired model: labelled "Preview" and still listed. */
  readonly preview?: boolean;
  /** A published shutdown date, `YYYY-MM-DD`, or `null` where none is published. */
  readonly endsOn: string | null;
  readonly context: {
    readonly window: number;
    /** The most input one request may carry, where the provider caps it below the window less the output. */
    readonly maxInput: number | null;
    /** The synchronous max output. */
    readonly maxOutput: number;
  };
  /** Whether the model reads a message's images; true only where a source says so. */
  readonly imageInput: boolean;
  /** The documented levels and where the slider opens; `null` where the model has no effort parameter. */
  readonly effort: {
    readonly levels: readonly EffortLevel[];
    readonly default: EffortLevel;
  } | null;
  /** How the model thinks: steered by effort (`adaptive`), by a token budget (`extended`), or not at all. */
  readonly thinking: "adaptive" | "extended" | "none";
  readonly counting: CountingRuleId;
  /** Oldest first. */
  readonly prices: readonly PriceSchedule[];
  /** The model a fresh connection starts on; exactly one per provider. */
  readonly recommended: boolean;
  /** The pages each fact was read from, and when. */
  readonly sources: readonly { readonly url: string; readonly readOn: string }[];
}
