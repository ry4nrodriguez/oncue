// The model catalog as the Worker and its API read it: one row per model of
// `@oncue/models`, which holds the facts, their sources and the price rules.
// Static because a run record must be reproducible, the picker must not wait
// on a provider call, and OpenAI's `GET /models` carries no capabilities.
// `catalog.test.ts` holds the Worker's own invariants.
//
// Effort levels are the provider's own words and order, exactly as documented:
// the Astra and Sol models from GPT-6.1 Sol on return 400 on `none`, so it is
// not offered; Haiku 4.5 and Sonnet 4.5 have no effort parameter, so they carry
// `null` and the composer shows no control. The broker sends the recorded level on every request, so
// a provider default never applies; `defaultEffort` is only where the slider
// opens.

import {
  MODEL_ENTRIES,
  type ModelEntry,
  type ModelStatus,
  OPENAI_LONG_TIER_START,
  type PriceSchedule,
  type PriceTier,
  reaches,
  scheduleAt,
  type TierStart,
} from "@oncue/models";
import { EFFORT_LEVELS, type EffortLevel } from "@oncue/protocol";
import type { ProviderId } from "./adapter";

export { EFFORT_LEVELS, type EffortLevel };

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** The date the prices and limits below were read from the providers' pages. */
export const PRICES_AS_OF = "2026-12-03";

/**
 * The date the cache prices were read: Anthropic's pricing page
 * (platform.claude.com/docs/en/about-claude/pricing, "5m cache writes", "1h
 * cache writes" and "Cache hits and refreshes") and OpenAI's
 * (developers.openai.com/api/docs/pricing, "Cached input" and the 30-minute
 * "Cache writes" at short context).
 */
export const CACHE_PRICES_AS_OF = "2026-12-03";

/**
 * OpenAI's short-context prices hold up to this many input tokens in one call;
 * past it the whole call costs more. Every OpenAI row carries it as its
 * `longContext` line.
 */
export const OPENAI_LONG_CONTEXT_ABOVE = OPENAI_LONG_TIER_START.tokens;

/**
 * Where a model's listed prices stop holding: the start of its second price
 * tier in `@oncue/models`, with the provider's own edge.
 */
export type LongContextLine = TierStart;

/** True when a call that read `input` tokens is past the line. */
export function pastLongContextLine(line: LongContextLine | null, input: number): boolean {
  return line !== null && reaches(line, input);
}

export type { ModelStatus };

export interface ModelSpec {
  readonly provider: ProviderId;
  /** The provider's own id, sent as `model` on every request. */
  readonly modelId: string;
  /** The provider's own display name. */
  readonly name: string;
  /** Context window in tokens. */
  readonly contextWindow: number;
  /**
   * The most input one request may carry, where the provider caps it below
   * the window less the output; `null` where the window is the only limit.
   */
  readonly maxInput: number | null;
  /** The synchronous max output in tokens. */
  readonly maxOutput: number;
  /** The levels the provider documents for this model; `null` when it has no effort parameter. */
  readonly effort: readonly EffortLevel[] | null;
  /** Where the slider opens: the documented default, or our choice where none is documented. */
  readonly defaultEffort: EffortLevel | null;
  /** How the model thinks: steered by effort (`adaptive`), by a token budget (`extended`), or not at all. */
  readonly thinking: "adaptive" | "extended" | "none";
  /**
   * The provider's list price on `PRICES_AS_OF`, in USD per million tokens,
   * for a call under `longContext`. The cache prices were read on
   * `CACHE_PRICES_AS_OF`: the short-lived cache write (Anthropic's 5 minutes,
   * OpenAI's 30 minutes), and Anthropic's 1-hour write.
   */
  readonly price: {
    readonly inputPerMTok: number;
    readonly outputPerMTok: number;
    readonly cacheReadPerMTok: number;
    readonly cacheWritePerMTok: number;
    /** Anthropic's 1-hour cache write; absent for a provider whose usage does not report one apart. */
    readonly cacheWrite1hPerMTok?: number;
  };
  /** The input size past which `price` runs low; `null` where it holds at any size. */
  readonly longContext: LongContextLine | null;
  readonly status: ModelStatus;
  /** A `legacy` row that is a provider's preview, not a retired model; absent otherwise. */
  readonly preview?: boolean;
  /** The model a fresh connection starts on; exactly one per provider. */
  readonly recommended: boolean;
  /**
   * Whether the model reads a message's images; true only where a source says
   * so. False sends images to the agent as files it can read but not see.
   */
  readonly imageInput: boolean;
}

/** The Worker's row for one entry of `@oncue/models`, priced at the schedule in force on `PRICES_AS_OF`. */
export function specOf(entry: ModelEntry): ModelSpec {
  const schedule = scheduleAt(entry, PRICES_AS_OF) ?? (entry.prices[0] as PriceSchedule);
  const base = schedule.tiers[0] as PriceTier;
  return {
    provider: entry.provider,
    modelId: entry.modelId,
    name: entry.name,
    contextWindow: entry.context.window,
    maxInput: entry.context.maxInput,
    maxOutput: entry.context.maxOutput,
    effort: entry.effort === null ? null : entry.effort.levels,
    defaultEffort: entry.effort === null ? null : entry.effort.default,
    thinking: entry.thinking,
    price: {
      inputPerMTok: base.input,
      outputPerMTok: base.output,
      cacheReadPerMTok: base.cacheRead,
      cacheWritePerMTok: base.cacheWriteShort ?? base.input,
      // Only Anthropic's usage reports a long-lived write apart today.
      ...(entry.provider === "anthropic" && base.cacheWriteLong !== null
        ? { cacheWrite1hPerMTok: base.cacheWriteLong }
        : {}),
    },
    longContext: schedule.tiers[1]?.startsAt ?? null,
    status: entry.status,
    ...(entry.preview === true ? { preview: true } : {}),
    recommended: entry.recommended,
    imageInput: entry.imageInput,
  };
}

export const ANTHROPIC_MODELS: readonly ModelSpec[] = MODEL_ENTRIES.anthropic.map(specOf);
export const OPENAI_MODELS: readonly ModelSpec[] = MODEL_ENTRIES.openai.map(specOf);

const CATALOG: Readonly<Record<ProviderId, readonly ModelSpec[]>> = {
  anthropic: ANTHROPIC_MODELS,
  openai: OPENAI_MODELS,
  google: MODEL_ENTRIES.google.map(specOf),
  xai: MODEL_ENTRIES.xai.map(specOf),
  meta: MODEL_ENTRIES.meta.map(specOf),
};

/** Every model of a provider, retired ones included, in the provider's own order. */
export function catalogFor(provider: ProviderId): readonly ModelSpec[] {
  return CATALOG[provider];
}

/** The models a session may start or change to: every row but the retired ones. */
export function selectableModels(provider: ProviderId): readonly ModelSpec[] {
  return CATALOG[provider].filter((spec) => spec.status !== "history_only");
}

/** The retired rows, which only price and name old usage. */
export function retiredModels(provider: ProviderId): readonly ModelSpec[] {
  return CATALOG[provider].filter((spec) => spec.status === "history_only");
}

/** Whether a run may start on, or change to, this row. */
export function isSelectable(spec: ModelSpec): boolean {
  return spec.status !== "history_only";
}

/**
 * The row for an id, or `null`: an id is validated against this at every
 * trust boundary. The provider is a string because a stored run record's
 * provider is one (the fake driver's `oncue-fake` among them), and an
 * unknown provider has no rows rather than no table.
 */
export function findModel(provider: string, modelId: string): ModelSpec | null {
  const models = (CATALOG as Readonly<Record<string, readonly ModelSpec[] | undefined>>)[provider];
  return models?.find((spec) => spec.modelId === modelId) ?? null;
}

function recommendedOf(provider: ProviderId): ModelSpec {
  return CATALOG[provider].find((spec) => spec.recommended) as ModelSpec;
}

const RECOMMENDED: Readonly<Record<ProviderId, ModelSpec>> = {
  anthropic: recommendedOf("anthropic"),
  openai: recommendedOf("openai"),
  google: recommendedOf("google"),
  xai: recommendedOf("xai"),
  meta: recommendedOf("meta"),
};

/**
 * The row with `recommended: true`, found once at load so the lookup has no
 * "not found" arm; the catalog test proves every provider has exactly one.
 */
export function recommendedModel(provider: ProviderId): ModelSpec {
  return RECOMMENDED[provider];
}

/** A model with no effort parameter accepts only `null`, which is what its run records. */
export function acceptsEffort(spec: ModelSpec, effort: EffortLevel | null): boolean {
  if (spec.effort === null) {
    return effort === null;
  }
  return effort !== null && spec.effort.includes(effort);
}

/** How much a run's context may hold before the provider refuses the request. */
export function inputLimit(spec: Pick<ModelSpec, "contextWindow" | "maxInput">): number {
  return spec.maxInput ?? spec.contextWindow;
}

/**
 * Whether a harness is held below the provider's long-context line, so a
 * session compacts before a call would be priced at the higher tier. Off for
 * every provider, which tells each harness the provider's whole input cap as
 * before; turning OpenAI's on holds GPT-6 sessions at 272,000 tokens. The
 * lead's default until it is decided.
 */
export const HOLD_UNDER_LONG_CONTEXT: Readonly<Record<ProviderId, boolean>> = {
  anthropic: false,
  openai: false,
  google: false,
  xai: false,
  meta: false,
};

/** The input a harness is told it has where OnCue holds it below the price line; `null` where it is not held. */
export function harnessWindowOf(
  spec: ModelSpec,
  hold: Readonly<Record<ProviderId, boolean>> = HOLD_UNDER_LONG_CONTEXT,
): number | null {
  if (!hold[spec.provider] || spec.longContext === null) {
    return null;
  }
  const below = spec.longContext.inclusive ? spec.longContext.tokens - 1 : spec.longContext.tokens;
  return Math.min(inputLimit(spec), below);
}
