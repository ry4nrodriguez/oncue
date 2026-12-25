// OpenAI, from each model's page, the reasoning guide and the pricing page.
// Every GPT-6 row has a 1,050,000-token window of which at most 922,000 is
// input, 128,000 output tokens, images, and documents `medium` as its default.
// Above 272,000 input tokens the whole request costs twice the input and
// cache prices and 1.5 times the output price.

import type { EffortLevel } from "@oncue/protocol";
import type { ModelEntry, ModelStatus, PriceTier } from "../entry";

const READ_ON = "2026-12-03";
const PRICING = "https://developers.openai.com/api/docs/pricing";
const REASONING = "https://developers.openai.com/api/docs/guides/reasoning";

/** GPT-6's levels; the Astra and Sol models from GPT-6.1 Sol on return 400 on `none`. */
const WITH_NONE: readonly EffortLevel[] = ["none", "low", "medium", "high", "xhigh", "max"];
const WITHOUT_NONE: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** Where the long-context tier starts: "more than 272K input tokens". */
export const OPENAI_LONG_TIER_START = { tokens: 272_000, inclusive: false } as const;

/** Base input, cache read, 30-minute write, 12-hour write, output, USD per million tokens. */
type Prices = readonly [number, number, number, number, number];

/** Both tiers from the short prices, the long one by the pricing page's rule. */
function tiers(prices: Prices): readonly PriceTier[] {
  const [input, cacheRead, write30m, write12h, output] = prices;
  return [
    {
      startsAt: null,
      input,
      cacheRead,
      cacheWriteShort: write30m,
      cacheWriteLong: write12h,
      output,
    },
    {
      startsAt: OPENAI_LONG_TIER_START,
      input: input * 2,
      cacheRead: cacheRead * 2,
      cacheWriteShort: write30m * 2,
      cacheWriteLong: write12h * 2,
      output: output * 1.5,
    },
  ];
}

interface Row {
  readonly modelId: string;
  readonly name: string;
  readonly levels: readonly EffortLevel[];
  readonly prices: Prices;
  readonly status: ModelStatus;
  readonly recommended?: boolean;
}

function openai(row: Row): ModelEntry {
  return {
    provider: "openai",
    modelId: row.modelId,
    aliases: [],
    name: row.name,
    status: row.status,
    endsOn: null,
    context: { window: 1_050_000, maxInput: 922_000, maxOutput: 128_000 },
    imageInput: true,
    effort: { levels: row.levels, default: "medium" },
    thinking: "adaptive",
    counting: "openai-responses",
    prices: [{ from: "2026-01-01", tiers: tiers(row.prices) }],
    recommended: row.recommended ?? false,
    sources: [
      { url: `https://developers.openai.com/api/docs/models/${row.modelId}`, readOn: READ_ON },
      { url: PRICING, readOn: READ_ON },
      { url: REASONING, readOn: READ_ON },
    ],
  };
}

export const OPENAI_ENTRIES: readonly ModelEntry[] = [
  openai({
    modelId: "gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    levels: WITHOUT_NONE,
    prices: [8, 0.4, 10, 20, 40],
    status: "current",
  }),
  openai({
    modelId: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    levels: WITHOUT_NONE,
    prices: [2, 0.1, 2.5, 5, 10],
    status: "current",
    recommended: true,
  }),
  openai({
    modelId: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    levels: WITH_NONE,
    prices: [1, 0.05, 1.25, 2.5, 5],
    status: "current",
  }),
  openai({
    modelId: "gpt-6-luna",
    name: "GPT-6 Luna",
    levels: WITH_NONE,
    prices: [0.1, 0.01, 0.125, 0.25, 0.5],
    status: "current",
  }),
  openai({
    modelId: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    levels: WITHOUT_NONE,
    prices: [2, 0.1, 2.5, 5, 10],
    status: "legacy",
  }),
  openai({
    modelId: "gpt-6-sol",
    name: "GPT-6 Sol",
    levels: WITH_NONE,
    prices: [2, 0.2, 2.5, 5, 10],
    status: "legacy",
  }),
  openai({
    modelId: "gpt-6-astra",
    name: "GPT-6 Astra",
    levels: WITHOUT_NONE,
    prices: [10, 1, 12.5, 25, 50],
    status: "legacy",
  }),
];
