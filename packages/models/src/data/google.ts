// Google's Gemini API, from each model's page, the thinking guide and the
// pricing page. Caching is implicit: a cache read is discounted and no write
// is charged. Gemini 4 shares one 1,048,576-token budget between input,
// thinking and output; the earlier Flash models give input and output
// separate budgets. Prices are the Standard tier's.

import type { EffortLevel } from "@oncue/protocol";
import type { ModelEntry, PriceSchedule } from "../entry";

const READ_ON = "2026-12-03";
const DOCS = "https://aistudio.google.com/docs";

/** Input, cache read, output, USD per million tokens. */
type Prices = readonly [number, number, number];

function schedule(from: string, [input, cacheRead, output]: Prices): PriceSchedule {
  return {
    from,
    tiers: [
      { startsAt: null, input, cacheRead, cacheWriteShort: null, cacheWriteLong: null, output },
    ],
  };
}

interface Row {
  readonly modelId: string;
  readonly name: string;
  readonly levels: readonly EffortLevel[];
  readonly defaultLevel: EffortLevel;
  /** `shared`: one window for input, thinking and output; `separate`: 65,536 output beside a full input budget. */
  readonly budget: "shared" | "separate";
  readonly prices: readonly PriceSchedule[];
  readonly recommended?: boolean;
}

const WINDOW = 1_048_576;
const OUTPUT = 65_536;

function google(row: Row): ModelEntry {
  return {
    provider: "google",
    modelId: row.modelId,
    aliases: [],
    name: row.name,
    status: "current",
    endsOn: null,
    context:
      row.budget === "shared"
        ? { window: WINDOW, maxInput: null, maxOutput: OUTPUT }
        : { window: WINDOW + OUTPUT, maxInput: WINDOW, maxOutput: OUTPUT },
    imageInput: true,
    effort: { levels: row.levels, default: row.defaultLevel },
    thinking: "adaptive",
    counting: "google",
    prices: row.prices,
    recommended: row.recommended ?? false,
    sources: [
      { url: `${DOCS}/models/${row.modelId}`, readOn: READ_ON },
      { url: `${DOCS}/pricing`, readOn: READ_ON },
      { url: `${DOCS}/thinking`, readOn: READ_ON },
    ],
  };
}

const FROM = "2026-01-01";

export const GOOGLE_ENTRIES: readonly ModelEntry[] = [
  google({
    modelId: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    levels: ["low", "medium", "high"],
    defaultLevel: "medium",
    budget: "shared",
    // The introductory price ended on 2026-11-30.
    prices: [schedule(FROM, [2, 0.1, 10]), schedule("2026-12-01", [4, 0.2, 20])],
  }),
  google({
    modelId: "gemini-4-neon",
    name: "Gemini 4 Neon",
    levels: ["low", "medium", "high", "xhigh"],
    defaultLevel: "high",
    budget: "shared",
    prices: [schedule(FROM, [3, 0.15, 15])],
  }),
  google({
    modelId: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    levels: ["low", "medium", "high", "xhigh"],
    defaultLevel: "high",
    budget: "shared",
    prices: [schedule(FROM, [1.5, 0.075, 7.5])],
    recommended: true,
  }),
  google({
    modelId: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    levels: ["low", "medium", "high"],
    defaultLevel: "medium",
    budget: "separate",
    prices: [schedule(FROM, [0.75, 0.075, 3.75]), schedule("2027-01-01", [1.5, 0.15, 7.5])],
  }),
  google({
    modelId: "gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash-Lite",
    levels: ["minimal", "low", "medium", "high"],
    defaultLevel: "minimal",
    budget: "separate",
    prices: [schedule(FROM, [0.3, 0.03, 2.5])],
  }),
];
