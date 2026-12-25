// Which price applies to a call, and what the call cost. Costs are worked in
// picodollars, which every listed price is a whole number of per token, and
// rounded once to whole nanodollars, so a ledger's sums are exact integers.

import { type CountedCall, inputSide } from "./count";
import type { ModelEntry, PriceSchedule, PriceTier, TierStart } from "./entry";

/** True when a call that read `input` tokens is at or past where `start` begins. */
export function reaches(start: TierStart | null, input: number): boolean {
  if (start === null) {
    return true;
  }
  return start.inclusive ? input >= start.tokens : input > start.tokens;
}

/** The schedule in force on `at` (an ISO date or time): the latest whose `from` is on or before it. */
export function scheduleAt(entry: ModelEntry, at: string): PriceSchedule | null {
  const day = at.slice(0, 10);
  let found: PriceSchedule | null = null;
  for (const schedule of entry.prices) {
    if (schedule.from <= day) {
      found = schedule;
    }
  }
  return found;
}

/** The tier a call of `input` tokens takes: the last one it reaches. */
export function tierFor(schedule: PriceSchedule, input: number): PriceTier {
  let found = schedule.tiers[0] as PriceTier;
  for (const tier of schedule.tiers) {
    if (reaches(tier.startsAt, input)) {
      found = tier;
    }
  }
  return found;
}

/** Picodollars per token for a price in USD per million tokens. */
function perToken(usdPerMTok: number): number {
  return Math.round(usdPerMTok * 1_000_000);
}

/** What one call cost at list price. */
export interface CallCost {
  readonly nanoUsd: number;
  /** The `from` of the schedule that priced it. */
  readonly priceFrom: string;
  /** Whether it took a tier above the first, which costs more per token. */
  readonly aboveFirstTier: boolean;
}

/**
 * What one call cost at the model's list price on `at`, or `null` when no
 * schedule was in force. The whole request takes one tier, chosen by its
 * whole input with cache reads and writes included. A write with no listed
 * price for its lifetime is priced at the other lifetime's, then at input.
 */
export function costOfCall(entry: ModelEntry, call: CountedCall, at: string): CallCost | null {
  const schedule = scheduleAt(entry, at);
  if (schedule === null) {
    return null;
  }
  const tier = tierFor(schedule, inputSide(call));
  const writeShort = tier.cacheWriteShort ?? tier.cacheWriteLong ?? tier.input;
  const writeLong = tier.cacheWriteLong ?? writeShort;
  const pico =
    call.input * perToken(tier.input) +
    call.cacheRead * perToken(tier.cacheRead) +
    call.cacheWriteShort * perToken(writeShort) +
    call.cacheWriteLong * perToken(writeLong) +
    (call.output + call.reasoning) * perToken(tier.output);
  return {
    nanoUsd: Math.round(pico / 1000),
    priceFrom: schedule.from,
    aboveFirstTier: tier !== schedule.tiers[0],
  };
}
