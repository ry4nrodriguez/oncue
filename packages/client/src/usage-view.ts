/**
 * What the usage screens show, shared by the browser and the phone so both
 * say the same thing (record 03, "Usage"): the ranges offered, each row's
 * label, tokens in and out, the estimated cost, sandbox time, and the notes
 * that say what the figures leave out.
 */

import { isRuntimeId, runtimeDescriptor } from "@oncue/protocol";
import type { UsageFigures, UsageGroup, UsageReport, UsageRow } from "./api/usage";
import { compactTokens, formatUsd } from "./context-meter";
import { formatWholeElapsed } from "./sandbox-time";

export interface UsageRangeChoice {
  readonly days: number;
  readonly label: string;
}

/** The ranges a screen offers; 30 days first opens. */
export const USAGE_RANGE_CHOICES: readonly UsageRangeChoice[] = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
];
export const DEFAULT_USAGE_DAYS = 30;

export const USAGE_GROUP_LABELS: Readonly<Record<UsageGroup, string>> = {
  day: "By day",
  model: "By model",
  harness: "By harness",
  session: "By session",
};

/** Every token the model read: uncached input, cache reads, and both cache writes. */
export function tokensIn(figures: UsageFigures): number {
  return (
    figures.inputTokens +
    figures.cachedInputTokens +
    figures.cacheWriteTokens +
    figures.cacheWrite1hTokens
  );
}

/** Every token the model wrote, reasoning included. */
export function tokensOut(figures: UsageFigures): number {
  return figures.outputTokens + figures.reasoningTokens;
}

export function tokensText(value: number): string {
  return compactTokens(value);
}

/** The estimate in dollars, or a dash where nothing had a price. */
export function costText(figures: UsageFigures): string {
  return figures.estimatedUsd === null ? "—" : formatUsd(figures.estimatedUsd);
}

/** Sandbox time, or a dash where it cannot be told apart (by model, by harness). */
export function sandboxText(figures: UsageFigures): string {
  return figures.sandboxSeconds === null ? "—" : formatWholeElapsed(figures.sandboxSeconds * 1000);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A UTC day as "Dec 2", or "Dec 2, 2025" outside the year of `today`. */
export function dayText(day: string, today: string): string {
  const [year, month, date] = day.split("-");
  const name = MONTHS[Number(month) - 1] ?? month;
  const short = `${name} ${Number(date)}`;
  return year === today.slice(0, 4) ? short : `${short}, ${year}`;
}

/** A harness's own name, or its id for one this build does not know. */
function harnessName(id: string): string {
  return isRuntimeId(id) ? runtimeDescriptor(id).name : id;
}

/** A row's name in its view: the day, the model, the harness, or the session's title. */
export function rowLabel(row: UsageRow, group: UsageGroup, today: string): string {
  switch (group) {
    case "day":
      return dayText(row.key, today);
    case "model":
      return row.modelName ?? row.modelId ?? row.key;
    case "harness":
      return harnessName(row.runtimeId ?? row.key);
    case "session":
      return row.title ?? "Untitled session";
  }
}

/** Runs where a run counts once, otherwise nothing to show. */
export function runsText(figures: UsageFigures): string | null {
  return figures.runs === null ? null : `${figures.runs} ${figures.runs === 1 ? "run" : "runs"}`;
}

/** What the estimate is, then each way it can fall short. */
export function estimateNotes(report: UsageReport): readonly string[] {
  const notes = [
    report.pricesAsOf === null
      ? "Estimated cost, from list prices."
      : `Estimated cost, from list prices as of ${report.pricesAsOf}. Your provider's bill may differ.`,
  ];
  if (report.totals.unpriced) {
    notes.push("Some calls were to a model with no listed price and are not in the estimate.");
  }
  if (report.totals.costLow) {
    notes.push("One-hour cache writes are priced at the 5-minute rate, so the estimate is low.");
  }
  if (report.totals.longContext) {
    notes.push("Some calls were past a long-context limit, where prices are higher than listed.");
  }
  return notes;
}

/** Where the record starts, so a session from before it is not read as free. */
export function historyNote(report: UsageReport, today: string): string {
  return report.recordedSince === null
    ? "No usage recorded yet. Sessions from before usage was recorded have no history here."
    : `Usage is recorded from ${dayText(report.recordedSince, today)}. Sessions from before then have no history here.`;
}
