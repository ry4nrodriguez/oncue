/**
 * The usage page's chart: one bar per UTC day of the range, for the measure
 * chosen above it. Days with no row are drawn as empty, so a gap in the work
 * reads as a gap. A bar under the pointer or the keyboard names its day and
 * value; the same figures are in a table for assistive technology.
 */

import {
  costText,
  dayText,
  formatUsd,
  sandboxText,
  tokensIn,
  tokensOut,
  tokensText,
  type UsageRange,
  type UsageRow,
} from "@oncue/client";
import { useState } from "react";
import { cn } from "@/lib/utils";

export type DailyMeasure = "cost" | "tokens" | "sandbox";

export const DAILY_MEASURES: readonly { readonly value: DailyMeasure; readonly label: string }[] = [
  { value: "cost", label: "Cost" },
  { value: "tokens", label: "Tokens" },
  { value: "sandbox", label: "Sandbox" },
];

/** A day's value on the chosen measure; nothing recorded counts as zero. */
export function measureOf(row: UsageRow | undefined, measure: DailyMeasure): number {
  if (row === undefined) {
    return 0;
  }
  switch (measure) {
    case "cost":
      return row.estimatedUsd ?? 0;
    case "tokens":
      return tokensIn(row) + tokensOut(row);
    case "sandbox":
      return row.sandboxSeconds ?? 0;
  }
}

/** The value as the page writes it, for a day's row or a dash for a day with none. */
export function measureText(row: UsageRow | undefined, measure: DailyMeasure): string {
  if (row === undefined) {
    return "—";
  }
  switch (measure) {
    case "cost":
      return costText(row);
    case "tokens":
      return tokensText(tokensIn(row) + tokensOut(row));
    case "sandbox":
      return sandboxText(row);
  }
}

/** Every UTC day from `from` to `to`, both included, oldest first; bounded at a year. */
export function daysOf(range: UsageRange): readonly string[] {
  const days: string[] = [];
  const end = Date.parse(`${range.to}T00:00:00.000Z`);
  let at = Date.parse(`${range.from}T00:00:00.000Z`);
  if (Number.isNaN(at) || Number.isNaN(end)) {
    return days;
  }
  while (at <= end && days.length < 366) {
    days.push(new Date(at).toISOString().slice(0, 10));
    at += 86_400_000;
  }
  return days;
}

/** The smallest of 1, 2, 2.5, 5 times a power of ten at or above `value`. */
export function niceCeiling(value: number): number {
  if (value <= 0) {
    return 1;
  }
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * power >= value) ?? 10;
  return step * power;
}

function axisText(value: number, measure: DailyMeasure): string {
  switch (measure) {
    case "cost":
      return value === 0 ? "$0" : formatUsd(value);
    case "tokens":
      return tokensText(Math.round(value));
    case "sandbox": {
      const minutes = Math.round(value / 60);
      return minutes < 60 ? `${minutes}m` : `${Math.round((minutes / 60) * 10) / 10}h`;
    }
  }
}

const PLOT_HEIGHT = "h-[168px]";

export function DailyChart(props: {
  readonly range: UsageRange;
  readonly rows: readonly UsageRow[];
  readonly measure: DailyMeasure;
  readonly today: string;
}) {
  const { range, rows, measure, today } = props;
  const [active, setActive] = useState<number | null>(null);
  const byDay = new Map(rows.map((row) => [row.key, row]));
  const days = daysOf(range);
  const values = days.map((day) => measureOf(byDay.get(day), measure));
  const top = niceCeiling(Math.max(...values, 0));
  const dense = days.length > 45;
  const label = DAILY_MEASURES.find((entry) => entry.value === measure)?.label ?? "";
  const activeDay = active === null ? undefined : days[active];

  return (
    <figure data-testid="usage-chart" className="m-0">
      <div className="flex gap-2">
        {/* The scale: top, middle, and the baseline. */}
        <div
          aria-hidden="true"
          className={cn(
            PLOT_HEIGHT,
            "flex w-10 shrink-0 flex-col justify-between text-right text-[11px] text-faint tabular-nums",
          )}
        >
          <span className="-translate-y-1/2">{axisText(top, measure)}</span>
          <span>{axisText(top / 2, measure)}</span>
          <span className="translate-y-1/2">{axisText(0, measure)}</span>
        </div>

        <div className="relative min-w-0 flex-1">
          <div
            aria-hidden="true"
            className={cn(PLOT_HEIGHT, "pointer-events-none absolute inset-x-0 top-0")}
          >
            <div className="absolute inset-x-0 top-0 border-border-soft border-t" />
            <div className="absolute inset-x-0 top-1/2 border-border-soft border-t" />
            <div className="absolute inset-x-0 bottom-0 border-border border-t" />
          </div>

          {/* A hover target is the whole column, so a thin or empty day is still reachable. */}
          <ul
            aria-label={`${label} by day`}
            className={cn(PLOT_HEIGHT, "relative m-0 flex list-none items-stretch p-0")}
            onPointerLeave={() => setActive(null)}
          >
            {days.map((day, index) => {
              const value = values[index] ?? 0;
              const share = value <= 0 ? 0 : Math.max((value / top) * 100, 1.5);
              return (
                <li key={day} className="flex min-w-0 flex-1">
                  <button
                    type="button"
                    data-testid={`usage-bar-${day}`}
                    aria-label={`${dayText(day, today)}: ${measureText(byDay.get(day), measure)}`}
                    onPointerEnter={() => setActive(index)}
                    onFocus={() => setActive(index)}
                    onBlur={() => setActive(null)}
                    className={cn(
                      "flex w-full cursor-default items-end outline-none",
                      // A share of the column, so a bar keeps some width however narrow the plot.
                      dense ? "px-[10%]" : "px-[12%]",
                      active === index && "bg-hover",
                    )}
                  >
                    <span
                      style={{ height: `${share}%` }}
                      className={cn(
                        "block w-full transition-colors",
                        dense ? "rounded-t-[2px]" : "rounded-t-[4px]",
                        active === null || active === index ? "bg-viz-1" : "bg-viz-1/45",
                      )}
                    />
                  </button>
                </li>
              );
            })}
          </ul>

          {active === null || activeDay === undefined ? null : (
            <div
              role="status"
              data-testid="usage-chart-tip"
              style={{
                left: `${Math.min(Math.max(((active + 0.5) / days.length) * 100, 9), 91)}%`,
              }}
              className="pointer-events-none absolute top-1 z-10 -translate-x-1/2 whitespace-nowrap rounded-lg border border-border bg-popover px-2.5 py-1.5 shadow-sm"
            >
              <p className="font-medium text-[13px] text-text tabular-nums">
                {measureText(byDay.get(activeDay), measure)}
              </p>
              <p className="text-[11px] text-muted-foreground">{dayText(activeDay, today)}</p>
            </div>
          )}

          <div
            aria-hidden="true"
            className="mt-2 flex justify-between gap-2 whitespace-nowrap text-[11px] text-faint tabular-nums"
          >
            <span>{days[0] === undefined ? "" : dayText(days[0], today)}</span>
            <span className="hidden sm:inline">
              {days.length < 3 ? "" : dayText(days[Math.floor(days.length / 2)] ?? "", today)}
            </span>
            <span>{days.length < 2 ? "" : dayText(days[days.length - 1] ?? "", today)}</span>
          </div>
        </div>
      </div>

      <table className="sr-only">
        <caption>{`${label} by day`}</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">{label}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-testid={`usage-row-${row.key}`}>
              <th scope="row">{dayText(row.key, today)}</th>
              <td>{measureText(row, measure)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
