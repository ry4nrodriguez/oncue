// Anthropic, from each model's overview page, the effort page, the pricing
// page and the deprecations page. Every row reads images. A model with no
// default effort has no effort parameter and thinks on a token budget.

import type { EffortLevel } from "@oncue/protocol";
import type { ModelEntry, ModelStatus, PriceTier } from "../entry";

const READ_ON = "2026-12-03";
const PRICING = "https://platform.claude.com/docs/en/about-claude/pricing";
const EFFORT = "https://platform.claude.com/docs/en/build-with-claude/effort";
const DEPRECATIONS = "https://platform.claude.com/docs/en/about-claude/model-deprecations";
const LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** Base input, cache read, 5-minute write, 1-hour write, output, USD per million tokens. */
type Prices = readonly [number, number, number, number, number];

function tier(prices: Prices, startsAt: PriceTier["startsAt"] = null): PriceTier {
  const [input, cacheRead, write5m, write1h, output] = prices;
  return { startsAt, input, cacheRead, cacheWriteShort: write5m, cacheWriteLong: write1h, output };
}

interface Row {
  readonly modelId: string;
  readonly aliases?: readonly string[];
  readonly name: string;
  readonly page: string;
  readonly window: number;
  readonly maxOutput: number;
  readonly defaultEffort: EffortLevel | null;
  readonly tiers: readonly PriceTier[];
  readonly status: ModelStatus;
  readonly endsOn?: string;
  readonly recommended?: boolean;
}

function anthropic(row: Row): ModelEntry {
  return {
    provider: "anthropic",
    modelId: row.modelId,
    aliases: row.aliases ?? [],
    name: row.name,
    status: row.status,
    endsOn: row.endsOn ?? null,
    context: { window: row.window, maxInput: null, maxOutput: row.maxOutput },
    imageInput: true,
    effort: row.defaultEffort === null ? null : { levels: LEVELS, default: row.defaultEffort },
    thinking: row.defaultEffort === null ? "extended" : "adaptive",
    counting: "anthropic",
    prices: [{ from: "2026-01-01", tiers: row.tiers }],
    recommended: row.recommended ?? false,
    sources: [
      { url: `https://platform.claude.com/docs/en/models/${row.page}/overview`, readOn: READ_ON },
      { url: PRICING, readOn: READ_ON },
      ...(row.defaultEffort === null ? [] : [{ url: EFFORT, readOn: READ_ON }]),
      ...(row.status === "current" ? [] : [{ url: DEPRECATIONS, readOn: READ_ON }]),
    ],
  };
}

// Cache reads are 0.1 times input except where the pricing page's footnotes
// say otherwise: 0.025 on Fable 5.2 and 5.1, 0.05 on Opus 5.5 and Sonnet 5.5.
// Haiku 5.5's prices hold for prompts "up to 100,000 tokens", cache included;
// a longer prompt pays five times as much for the whole request.
export const ANTHROPIC_ENTRIES: readonly ModelEntry[] = [
  anthropic({
    modelId: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    page: "fable-5-2",
    window: 1_000_000,
    maxOutput: 128_000,
    defaultEffort: "high",
    tiers: [tier([8, 0.2, 10, 16, 40])],
    status: "current",
  }),
  anthropic({
    modelId: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    page: "opus-5-5",
    window: 1_000_000,
    maxOutput: 128_000,
    defaultEffort: "medium",
    tiers: [tier([4, 0.2, 5, 8, 20])],
    status: "current",
    recommended: true,
  }),
  anthropic({
    modelId: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    page: "sonnet-5-5",
    window: 1_000_000,
    maxOutput: 128_000,
    defaultEffort: "high",
    tiers: [tier([2, 0.1, 2.5, 4, 10])],
    status: "current",
  }),
  anthropic({
    modelId: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    page: "haiku-5-5",
    window: 1_000_000,
    maxOutput: 128_000,
    defaultEffort: "medium",
    tiers: [
      tier([0.1, 0.01, 0.125, 0.2, 0.5]),
      tier([0.5, 0.05, 0.625, 1, 2.5], { tokens: 100_000, inclusive: false }),
    ],
    status: "current",
  }),
  anthropic({
    modelId: "claude-sonnet-5",
    name: "Claude Sonnet 5",
    page: "sonnet-5",
    window: 1_000_000,
    maxOutput: 128_000,
    defaultEffort: "high",
    tiers: [tier([2, 0.2, 2.5, 4, 10])],
    status: "legacy",
  }),
  anthropic({
    modelId: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    page: "fable-5-1",
    window: 1_000_000,
    maxOutput: 128_000,
    defaultEffort: "high",
    tiers: [tier([10, 0.25, 12.5, 20, 50])],
    status: "legacy",
  }),
  anthropic({
    modelId: "claude-haiku-4-5-20251001",
    aliases: ["claude-haiku-4-5"],
    name: "Claude Haiku 4.5",
    page: "haiku-4-5",
    window: 200_000,
    maxOutput: 64_000,
    defaultEffort: null,
    tiers: [tier([1, 0.1, 1.25, 2, 5])],
    status: "legacy",
  }),
  anthropic({
    modelId: "claude-sonnet-4-5-20250929",
    aliases: ["claude-sonnet-4-5"],
    name: "Claude Sonnet 4.5",
    page: "sonnet-4-5",
    window: 200_000,
    maxOutput: 64_000,
    defaultEffort: null,
    tiers: [tier([3, 0.3, 3.75, 6, 15])],
    status: "history_only",
    endsOn: "2026-11-30",
  }),
];
