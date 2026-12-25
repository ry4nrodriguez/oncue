/**
 * Settings, Spending limit (record 06): the model spend at which every session
 * of this workspace is warned, and at which its run pauses until someone
 * allows more. Modal's compute is not counted. A change reaches each session
 * at its next run; the control plane enforces it, and the page only reads and
 * changes it.
 */

import { centsFromDollars, type LimitsResult, type SpendLimits } from "@oncue/client";
import { type FormEvent, useEffect, useState } from "react";
import { GROUP } from "@/components/ui/button-classes";
import { readLimits, setSpendLimits } from "@/lib/api/limits";
import { cn } from "@/lib/utils";

export interface SpendingSectionProps {
  /** Tests pass their own; the page uses the Worker's routes. */
  readonly api?: {
    readonly read: () => Promise<LimitsResult>;
    readonly setSpend: (spend: SpendLimits) => Promise<LimitsResult>;
  };
}

const REAL_API = { read: readLimits, setSpend: setSpendLimits };

/** An amount as the form shows it: "2" for whole dollars, "2.50" otherwise. */
function shown(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

const FIELD =
  "w-24 rounded-md border border-border bg-canvas px-2 py-1 text-[13px] text-text outline-none focus-visible:outline-2 focus-visible:outline-text/60";

export function SpendingSection({ api = REAL_API }: SpendingSectionProps) {
  const [saved, setSaved] = useState<SpendLimits | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [warn, setWarn] = useState("");
  const [pause, setPause] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let live = true;
    void api.read().then((result) => {
      if (!live) {
        return;
      }
      if (result.kind === "read") {
        setSaved(result.limits.spend);
        setWarn(shown(result.limits.spend.warnCents));
        setPause(shown(result.limits.spend.pauseCents));
      } else {
        setReadFailed(true);
      }
    });
    return () => {
      live = false;
    };
  }, [api]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const warnCents = centsFromDollars(warn);
    const pauseCents = centsFromDollars(pause);
    setDone(false);
    if (warnCents === null || pauseCents === null || pauseCents < 1) {
      setProblem("Enter each amount in dollars, up to $1000.");
      return;
    }
    if (warnCents > pauseCents) {
      setProblem("The warning has to come at or before the pause.");
      return;
    }
    setProblem(null);
    setBusy(true);
    void api.setSpend({ warnCents, pauseCents }).then((result) => {
      setBusy(false);
      if (result.kind === "read") {
        setSaved(result.limits.spend);
        setDone(true);
      } else {
        setProblem("OnCue couldn't save that. Try again.");
      }
    });
  };

  return (
    <div className="h-full overflow-y-auto px-4 pt-12 pb-10 sm:px-8">
      <div className="mx-auto max-w-[760px]">
        <h1 className="font-semibold text-[20px] text-text tracking-tight">Spending limit</h1>
        <p className="mt-1 text-[14px] text-muted-foreground leading-6">
          Model spend per session. Modal compute is not counted.
        </p>

        {saved === null ? (
          <p data-testid="spending-loading" className="mt-6 text-[13px] text-muted-foreground">
            {readFailed ? "Could not read this setting." : "Loading…"}
          </p>
        ) : (
          <form
            data-testid="spending-form"
            onSubmit={submit}
            className={cn(GROUP, "mt-6 flex flex-col divide-y divide-border")}
          >
            <label className="flex items-center justify-between gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] text-text">Warn at</span>
              </span>
              <span className="flex items-center gap-1 text-[13px] text-muted-foreground">
                $
                <input
                  data-testid="spending-warn"
                  inputMode="decimal"
                  value={warn}
                  disabled={busy}
                  onChange={(event) => setWarn(event.target.value)}
                  className={FIELD}
                />
              </span>
            </label>
            <label className="flex items-center justify-between gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] text-text">Pause at</span>
                <span className="block text-[12px] text-faint">The run waits for you.</span>
              </span>
              <span className="flex items-center gap-1 text-[13px] text-muted-foreground">
                $
                <input
                  data-testid="spending-pause"
                  inputMode="decimal"
                  value={pause}
                  disabled={busy}
                  onChange={(event) => setPause(event.target.value)}
                  className={FIELD}
                />
              </span>
            </label>
            <div className="flex items-center justify-end gap-3 px-4 py-3">
              {done ? (
                <span role="status" className="text-[12.5px] text-muted-foreground">
                  Saved
                </span>
              ) : null}
              <button
                type="submit"
                data-testid="spending-save"
                disabled={busy}
                className="rounded-md bg-text px-3 py-1 text-[13px] text-canvas disabled:opacity-60"
              >
                Save
              </button>
            </div>
          </form>
        )}

        {problem === null ? null : (
          <p
            role="status"
            data-testid="spending-form-problem"
            className="mt-3 text-[13px] text-danger"
          >
            {problem}
          </p>
        )}
      </div>
    </div>
  );
}
