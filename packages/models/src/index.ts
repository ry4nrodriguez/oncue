// The one source of model facts and of the rules that count and price a
// call. The Worker reads the data; the clients read the data from the API and
// the functions from here, so a price is never bundled into an app.

import { ANTHROPIC_ENTRIES } from "./data/anthropic";
import { GOOGLE_ENTRIES } from "./data/google";
import { META_EMBER_LONG_TIER_START, META_ENTRIES } from "./data/meta";
import { OPENAI_ENTRIES, OPENAI_LONG_TIER_START } from "./data/openai";
import { XAI_ENTRIES, XAI_LONG_TIER_START } from "./data/xai";
import type { ModelEntry, ModelProvider } from "./entry";

export { inputLimit } from "./context";
export {
  type CountedCall,
  countCall,
  inputSide,
  type RawUsage,
  withoutOutput,
} from "./count";
export {
  type CountingRuleId,
  MODEL_PROVIDERS,
  type ModelEntry,
  type ModelProvider,
  type ModelStatus,
  type PriceSchedule,
  type PriceTier,
  type TierStart,
} from "./entry";
export { type CallCost, costOfCall, reaches, scheduleAt, tierFor } from "./price";
export { META_EMBER_LONG_TIER_START, OPENAI_LONG_TIER_START, XAI_LONG_TIER_START };

/** Every model OnCue carries, by provider, in the order the picker lists them. */
export const MODEL_ENTRIES: Readonly<Record<ModelProvider, readonly ModelEntry[]>> = {
  anthropic: ANTHROPIC_ENTRIES,
  openai: OPENAI_ENTRIES,
  google: GOOGLE_ENTRIES,
  xai: XAI_ENTRIES,
  meta: META_ENTRIES,
};

/** A model by the id a request names, or by one of its aliases; `null` when the provider has none. */
export function findEntry(provider: ModelProvider, modelId: string): ModelEntry | null {
  const entries = MODEL_ENTRIES[provider];
  return (
    entries.find((entry) => entry.modelId === modelId) ??
    entries.find((entry) => entry.aliases.includes(modelId)) ??
    null
  );
}
