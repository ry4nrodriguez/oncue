/**
 * A ranked list on the usage page: models, harnesses, or sessions, each with
 * its estimated cost and a bar for its share of the largest. Where nothing in
 * the list has a price, the bars measure tokens instead, so they never all
 * read as empty.
 */

import {
  costText,
  isModelProvider,
  rowLabel,
  runsText,
  tokensIn,
  tokensOut,
  tokensText,
  type UsageGroup,
  type UsageRow,
} from "@oncue/client";
import { isRuntimeId } from "@oncue/protocol";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { GROUP } from "@/components/ui/button-classes";
import { HarnessMark } from "@/features/harnesses/HarnessMark";
import { RowMark } from "@/features/session/ModelPicker";
import { cn } from "@/lib/utils";

const MARK = "h-3.5 w-auto shrink-0 text-text";

/** One colour per row of a breakdown, in order; literals so Tailwind sees them. */
const SERIES = ["bg-viz-1", "bg-viz-2", "bg-viz-3", "bg-viz-4", "bg-viz-5"] as const;

function tokens(row: UsageRow): number {
  return tokensIn(row) + tokensOut(row);
}

/** The mark beside a model's or a harness's name; a session has none. */
function mark(row: UsageRow, group: UsageGroup): ReactNode {
  if (group === "model" && row.provider !== null && isModelProvider(row.provider)) {
    return (
      <span className="flex size-4 shrink-0 items-center justify-center">
        <RowMark provider={row.provider} className={MARK} />
      </span>
    );
  }
  const runtime = row.runtimeId ?? row.key;
  if (group === "harness" && isRuntimeId(runtime)) {
    return <HarnessMark id={runtime} box="size-4" className={MARK} />;
  }
  return null;
}

function Name({ row, group, today }: { row: UsageRow; group: UsageGroup; today: string }) {
  const label = rowLabel(row, group, today);
  // A deleted session has no rows at all; one whose index row is gone has nowhere to go.
  if (group === "session" && row.sessionId !== null && row.sessionState !== null) {
    return (
      <Link
        to={`/sessions/${encodeURIComponent(row.sessionId)}`}
        className="truncate text-text underline-offset-2 hover:underline"
      >
        {label}
      </Link>
    );
  }
  return <span className="truncate text-text">{label}</span>;
}

export function Breakdown(props: {
  readonly title: string;
  readonly group: UsageGroup;
  /** `null` while the read has not answered, or when it failed. */
  readonly rows: readonly UsageRow[] | null;
  readonly today: string;
  /** How many rows to list; the rest are left to the count beside the title. */
  readonly limit?: number;
  readonly note?: string | undefined;
  readonly className?: string;
}) {
  const { title, group, rows, today, limit = 6, note, className } = props;
  const listed = rows === null ? [] : rows.slice(0, limit);
  const priced = listed.some((row) => (row.estimatedUsd ?? 0) > 0);
  const size = (row: UsageRow) => (priced ? (row.estimatedUsd ?? 0) : tokens(row));
  const largest = Math.max(...listed.map(size), 0);

  return (
    <section
      aria-label={title}
      data-testid={`usage-${group}s`}
      className={cn(GROUP, "px-4 pt-3.5 pb-2", className)}
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-medium text-[13px] text-text">{title}</h2>
        {rows !== null && rows.length > limit ? (
          <span className="shrink-0 whitespace-nowrap text-[12px] text-faint tabular-nums">{`Top ${limit} of ${rows.length}`}</span>
        ) : null}
      </div>

      {rows === null ? (
        <p className="py-6 text-center text-[12.5px] text-faint">Not available</p>
      ) : listed.length === 0 ? (
        <p className="py-6 text-center text-[12.5px] text-faint">Nothing yet</p>
      ) : (
        <ul className="mt-2 list-none p-0">
          {listed.map((row, index) => {
            const runs = runsText(row);
            return (
              <li key={row.key} data-testid={`usage-${group}-${row.key}`} className="py-2">
                <div className="flex items-center gap-2 text-[13px]">
                  {mark(row, group)}
                  <span className="flex min-w-0 flex-1 items-baseline gap-2">
                    <Name row={row} group={group} today={today} />
                    {runs === null ? null : (
                      <span className="hidden shrink-0 text-[12px] text-faint tabular-nums sm:inline">
                        {runs}
                      </span>
                    )}
                  </span>
                  <span className="hidden shrink-0 text-[12px] text-muted-foreground tabular-nums sm:inline">
                    {tokensText(tokens(row))}
                  </span>
                  <span className="w-14 shrink-0 text-right text-text tabular-nums">
                    {costText(row)}
                  </span>
                </div>
                <div
                  aria-hidden="true"
                  className="mt-1.5 h-1 overflow-hidden rounded-full bg-track"
                >
                  <div
                    className={cn(
                      "h-full rounded-full",
                      // Sessions are one series; models and harnesses get a colour each.
                      group === "session" ? "bg-viz-1" : SERIES[index % SERIES.length],
                    )}
                    style={{ width: `${largest <= 0 ? 0 : (size(row) / largest) * 100}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {note === undefined ? null : <p className="pb-1.5 text-[12px] text-faint">{note}</p>}
    </section>
  );
}
