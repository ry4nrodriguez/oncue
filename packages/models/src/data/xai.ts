// xAI's Grok API on its Responses endpoint, from each model's page, the
// reasoning guide and the pricing page. A prompt of 200,000 tokens or more,
// cached ones included, reprices the whole request at twice every rate. No
// cache write is charged. Each model shows 128,000 visible output tokens by
// default.

import type { EffortLevel } from "@oncue/protocol";
import type { ModelEntry, PriceTier } from "../entry";

const READ_ON = "2026-12-03";
const DOCS = "https://docs.grok.com/developers";

/** Where the long-context tier starts: "200K or more" prompt tokens. */
export const XAI_LONG_TIER_START = { tokens: 200_000, inclusive: true } as const;

/** Input, cache read, output, USD per million tokens, below the long tier. */
type Prices = readonly [number, number, number];

function tiers([input, cacheRead, output]: Prices): readonly PriceTier[] {
  return [
    { startsAt: null, input, cacheRead, cacheWriteShort: null, cacheWriteLong: null, output },
    {
      startsAt: XAI_LONG_TIER_START,
      input: input * 2,
      cacheRead: cacheRead * 2,
      cacheWriteShort: null,
      cacheWriteLong: null,
      output: output * 2,
    },
  ];
}

interface Row {
  readonly modelId: string;
  readonly name: string;
  readonly window: number;
  readonly levels: readonly EffortLevel[];
  readonly defaultLevel: EffortLevel;
  readonly prices: Prices;
  readonly recommended?: boolean;
}

function xai(row: Row): ModelEntry {
  return {
    provider: "xai",
    modelId: row.modelId,
    // The `-latest` alias can move to a newer model, so it is recognised in history only.
    aliases: [`${row.modelId}-latest`],
    name: row.name,
    status: "current",
    endsOn: null,
    context: { window: row.window, maxInput: null, maxOutput: 128_000 },
    imageInput: true,
    effort: { levels: row.levels, default: row.defaultLevel },
    thinking: "adaptive",
    counting: "openai-responses",
    prices: [{ from: "2026-01-01", tiers: tiers(row.prices) }],
    recommended: row.recommended ?? false,
    sources: [
      { url: `${DOCS}/models/${row.modelId}`, readOn: READ_ON },
      { url: `${DOCS}/pricing`, readOn: READ_ON },
      { url: `${DOCS}/model-capabilities/text/reasoning`, readOn: READ_ON },
    ],
  };
}

export const XAI_ENTRIES: readonly ModelEntry[] = [
  xai({
    modelId: "grok-4.7",
    name: "Grok 4.7",
    window: 500_000,
    levels: ["low", "medium", "high", "xhigh"],
    defaultLevel: "high",
    prices: [2, 0.5, 6],
    recommended: true,
  }),
  xai({
    modelId: "grok-4.5",
    name: "Grok 4.5",
    window: 500_000,
    // The model page lists xhigh and the reasoning guide treats it as high, so it is not offered.
    levels: ["low", "medium", "high"],
    defaultLevel: "high",
    prices: [2, 0.3, 6],
  }),
  xai({
    modelId: "grok-4.3",
    name: "Grok 4.3",
    window: 1_000_000,
    // The levels both of xAI's pages agree on.
    levels: ["none", "low", "medium"],
    defaultLevel: "low",
    prices: [1.25, 0.2, 2.5],
  }),
];
