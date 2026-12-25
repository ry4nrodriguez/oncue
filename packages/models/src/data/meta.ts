// Meta's Model API on its Responses endpoint, from each model's page, the
// reasoning guide and the pricing page. Input and requested output share a
// 1,048,576-token window. Caching is automatic and no write is charged. Only
// Standard-mode ids are carried: the cheaper contributor ids let Meta train on
// the content, which a coding session's repository must not be.

import type { EffortLevel } from "@oncue/protocol";
import type { ModelEntry, PriceTier } from "../entry";

const READ_ON = "2026-12-03";
const DOCS = "https://dev.meta.ai/docs";

/** Muse Ember's long-context tier: "more than 200K" input tokens, the whole request repriced. */
export const META_EMBER_LONG_TIER_START = { tokens: 200_000, inclusive: false } as const;

const ALL_LEVELS: readonly EffortLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Input, cache read, output, USD per million tokens. */
type Prices = readonly [number, number, number];

function tier(startsAt: PriceTier["startsAt"], [input, cacheRead, output]: Prices): PriceTier {
  return { startsAt, input, cacheRead, cacheWriteShort: null, cacheWriteLong: null, output };
}

interface Row {
  readonly modelId: string;
  readonly name: string;
  readonly page: string;
  readonly status: ModelEntry["status"];
  readonly maxOutput: number;
  readonly defaultLevel: EffortLevel;
  readonly tiers: readonly PriceTier[];
  readonly recommended?: boolean;
  readonly preview?: boolean;
}

function meta(row: Row): ModelEntry {
  return {
    provider: "meta",
    modelId: row.modelId,
    aliases: [],
    name: row.name,
    status: row.status,
    ...(row.preview === true ? { preview: true } : {}),
    endsOn: null,
    context: { window: 1_048_576, maxInput: null, maxOutput: row.maxOutput },
    imageInput: true,
    effort: { levels: ALL_LEVELS, default: row.defaultLevel },
    thinking: "adaptive",
    counting: "openai-responses",
    prices: [{ from: "2026-01-01", tiers: row.tiers }],
    recommended: row.recommended ?? false,
    sources: [
      { url: `${DOCS}/${row.page}`, readOn: READ_ON },
      { url: `${DOCS}/pricing-rate-limits`, readOn: READ_ON },
      { url: `${DOCS}/reasoning`, readOn: READ_ON },
    ],
  };
}

export const META_ENTRIES: readonly ModelEntry[] = [
  meta({
    modelId: "muse-spark-1.3",
    name: "Muse Spark 1.3",
    page: "muse-spark",
    status: "current",
    // Meta states no output cap; this is the figure its own coding-agent setup uses.
    maxOutput: 131_072,
    defaultLevel: "high",
    tiers: [tier(null, [1.25, 0.15, 4.25])],
    recommended: true,
  }),
  meta({
    modelId: "muse-wonder-1.0",
    name: "Muse Wonder",
    page: "muse-wonder",
    // Meta calls it a preview; it is offered under that label.
    status: "legacy",
    preview: true,
    maxOutput: 131_072,
    defaultLevel: "max",
    tiers: [tier(null, [4, 0.2, 20])],
  }),
  meta({
    modelId: "muse-ember-1.0",
    name: "Muse Ember",
    page: "muse-ember",
    status: "current",
    maxOutput: 524_288,
    defaultLevel: "max",
    tiers: [tier(null, [0.1, 0.004, 0.5]), tier(META_EMBER_LONG_TIER_START, [0.3, 0.012, 1.5])],
  }),
];
