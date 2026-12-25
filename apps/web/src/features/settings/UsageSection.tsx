/**
 * Settings, Usage: what the workspace spent over a range of days (record 03,
 * "Usage"): the totals, a bar for each day, and the models, harnesses, and
 * sessions that account for it. Tokens and sandbox time are counted; cost is
 * an estimate from list prices, and says so. The words come from
 * `@oncue/client`, which the phone shares.
 */

import {
  costText,
  DEFAULT_USAGE_DAYS,
  estimateNotes,
  historyNote,
  lastDays,
  type ReadUsageResult,
  sandboxText,
  tokensIn,
  tokensOut,
  tokensText,
  USAGE_RANGE_CHOICES,
  type UsageGroup,
  type UsageRange,
  type UsageReport,
  type UsageRow,
} from "@oncue/client";
import { useEffect, useState } from "react";
import { GROUP, NEUTRAL_BUTTON } from "@/components/ui/button-classes";
import { readUsage } from "@/lib/api/usage";
import { cn } from "@/lib/utils";
import { Breakdown } from "./usage/Breakdown";
import { DAILY_MEASURES, DailyChart, type DailyMeasure } from "./usage/DailyChart";

const CHOICE =
  "whitespace-nowrap rounded-md px-2.5 py-1 text-[12px] text-muted-foreground transition-colors hover:text-text aria-pressed:bg-hover-strong aria-pressed:text-text";

function Choices<T extends string | number>(props: {
  readonly label: string;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly value: T;
  readonly onChange: (value: T) => void;
}) {
  return (
    <fieldset className="flex max-w-full gap-0.5 overflow-x-auto rounded-lg border border-border p-0.5">
      <legend className="sr-only">{props.label}</legend>
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === props.value}
          onClick={() => props.onChange(option.value)}
          className={CHOICE}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

function Stat(props: { label: string; value: string; detail?: string | undefined }) {
  return (
    <div className={cn(GROUP, "min-w-0 px-4 py-3.5")}>
      <p className="text-[12px] text-muted-foreground">{props.label}</p>
      <p className="mt-1 truncate font-semibold text-[24px] text-text tabular-nums leading-8 tracking-tight">
        {props.value}
      </p>
      <p className="truncate text-[12px] text-faint tabular-nums">{props.detail ?? " "}</p>
    </div>
  );
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function Totals({ report, sessions }: { report: UsageReport; sessions: UsageReport | null }) {
  const totals = report.totals;
  const spans = totals.sandboxSpans;
  return (
    <section
      aria-label="Totals"
      className="mt-6 grid grid-cols-1 gap-3 lg:grid-cols-4 min-[560px]:grid-cols-2"
    >
      <Stat
        label="Estimated cost"
        value={costText(totals)}
        detail={
          sessions === null
            ? undefined
            : // The list holds only the costliest when it is cut short.
              `${plural(sessions.rows.length, "session")}${sessions.truncated ? " or more" : ""}`
        }
      />
      <Stat
        label="Tokens"
        value={tokensText(tokensIn(totals) + tokensOut(totals))}
        detail={`${tokensText(tokensIn(totals))} in · ${tokensText(tokensOut(totals))} out`}
      />
      <Stat
        label="Model calls"
        value={totals.calls.toLocaleString("en-US")}
        detail={
          totals.interruptedCalls > 0
            ? `${plural(totals.interruptedCalls, "interrupted call")}`
            : undefined
        }
      />
      <Stat
        label="Sandbox time"
        value={sandboxText(totals)}
        detail={spans === null ? undefined : plural(spans, "sandbox", "sandboxes")}
      />
    </section>
  );
}

/** The four views of one range, read together. Only the by-day one is required. */
interface Views {
  readonly day: ReadUsageResult;
  readonly model: UsageReport | null;
  readonly harness: UsageReport | null;
  readonly session: UsageReport | null;
}

type Loaded = { readonly kind: "loading" } | { readonly kind: "done"; readonly views: Views };

function reportOf(result: ReadUsageResult): UsageReport | null {
  return result.kind === "read" ? result.report : null;
}

/** The page's shape while its figures are read, so nothing jumps when they land. */
function Skeleton() {
  return (
    <div role="status" aria-label="Reading usage…" data-testid="usage-loading">
      <div className="mt-6 grid grid-cols-1 gap-3 lg:grid-cols-4 min-[560px]:grid-cols-2">
        {["cost", "tokens", "calls", "sandbox"].map((key) => (
          <div key={key} className={cn(GROUP, "h-[94px] animate-pulse bg-hover/60")} />
        ))}
      </div>
      <div className={cn(GROUP, "mt-3 h-[268px] animate-pulse bg-hover/60")} />
    </div>
  );
}

export function UsageSection(props: {
  readonly now?: () => Date;
  readonly read?: (range: UsageRange, group: UsageGroup) => Promise<ReadUsageResult>;
}) {
  const now = props.now ?? (() => new Date());
  const read = props.read ?? readUsage;
  const [days, setDays] = useState(DEFAULT_USAGE_DAYS);
  const [measure, setMeasure] = useState<DailyMeasure>("cost");
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const today = now().toISOString().slice(0, 10);
  const range = lastDays(days, now());

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` asks for the same read again.
  useEffect(() => {
    let cancelled = false;
    setLoaded({ kind: "loading" });
    const asked = lastDays(days, now());
    Promise.all([
      read(asked, "day"),
      read(asked, "model"),
      read(asked, "harness"),
      read(asked, "session"),
    ]).then(([day, model, harness, session]) => {
      if (!cancelled) {
        setLoaded({
          kind: "done",
          views: {
            day,
            model: reportOf(model),
            harness: reportOf(harness),
            session: reportOf(session),
          },
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [days, attempt]);

  return (
    <div className="h-full overflow-y-auto px-4 pt-12 pb-10 sm:px-8">
      <div className="mx-auto max-w-[920px]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-semibold text-[20px] text-text tracking-tight">Usage</h1>
          <Choices
            label="Range"
            options={USAGE_RANGE_CHOICES.map((choice) => ({
              value: choice.days,
              label: choice.label,
            }))}
            value={days}
            onChange={setDays}
          />
        </div>

        {loaded.kind === "loading" ? (
          <Skeleton />
        ) : loaded.views.day.kind === "read" ? (
          <Report
            views={loaded.views}
            report={loaded.views.day.report}
            range={range}
            today={today}
            measure={measure}
            onMeasure={setMeasure}
          />
        ) : (
          <div className={cn(GROUP, "mt-6 flex flex-col items-center gap-3 px-4 py-12")}>
            <p className="text-[13px] text-danger" role="alert">
              {loaded.views.day.kind === "denied"
                ? "You are not allowed to read this workspace's usage."
                : "Usage could not be read."}
            </p>
            {loaded.views.day.kind === "denied" ? null : (
              <button
                type="button"
                className={NEUTRAL_BUTTON}
                onClick={() => setAttempt((value) => value + 1)}
              >
                Try again
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function rowsOf(report: UsageReport | null): readonly UsageRow[] | null {
  return report === null ? null : report.rows;
}

function Report(props: {
  readonly views: Views;
  readonly report: UsageReport;
  readonly range: UsageRange;
  readonly today: string;
  readonly measure: DailyMeasure;
  readonly onMeasure: (measure: DailyMeasure) => void;
}) {
  const { views, report, range, today, measure, onMeasure } = props;
  const empty = report.rows.length === 0;
  return (
    <>
      <Totals report={report} sessions={views.session} />

      <section aria-label="By day" className={cn(GROUP, "mt-3 px-4 pt-3.5 pb-4")}>
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-medium text-[13px] text-text">Daily</h2>
          <Choices label="Measure" options={DAILY_MEASURES} value={measure} onChange={onMeasure} />
        </div>
        {empty ? (
          <p
            data-testid="usage-empty"
            className="flex h-[168px] items-center justify-center text-[13px] text-muted-foreground"
          >
            Nothing recorded in this range.
          </p>
        ) : (
          <DailyChart range={range} rows={report.rows} measure={measure} today={today} />
        )}
      </section>

      {empty ? null : (
        <>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <Breakdown title="Models" group="model" rows={rowsOf(views.model)} today={today} />
            <Breakdown
              title="Harnesses"
              group="harness"
              rows={rowsOf(views.harness)}
              today={today}
            />
          </div>
          <Breakdown
            className="mt-3"
            title="Sessions"
            group="session"
            rows={rowsOf(views.session)}
            today={today}
            limit={8}
            note={
              views.session?.truncated === true
                ? "Only the costliest sessions are listed."
                : undefined
            }
          />
        </>
      )}

      <p data-testid="usage-notes" className="mt-4 text-[12px] text-faint leading-5">
        {[...estimateNotes(report), historyNote(report, today)].join(" ")}
      </p>
    </>
  );
}
