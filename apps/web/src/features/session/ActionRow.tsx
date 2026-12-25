/**
 * The one row for everything OnCue does on the user's behalf: tool calls and
 * sandbox lifecycles share it so the timeline has a single vocabulary. It
 * composes `Collapsible` and `CodeBlock` directly because the vendored
 * `ai-elements` task and tool rows label by state adjective, which record 13
 * forbids. The header is a `CollapsibleTrigger` so an expandable row is a real
 * button with an accessible name, `aria-expanded`, and keyboard operation.
 */

import { firstLine, splitPath, type ToolSummary } from "@oncue/client";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChangeCounts } from "@/features/diff/ChangeCard";
import { TONE_TEXT_CLASS } from "@/features/status-tone";
import { cn } from "@/lib/utils";
import type { ActionMark } from "./actions";

// `requested` is separate from `running` so a call waiting on approval is not animated as running.

/**
 * Steps and output lines are append-only, so position is a stable key; text
 * can repeat and would not be.
 */
export function keyed<T>(
  items: readonly T[],
): readonly { readonly key: string; readonly item: T }[] {
  return items.map((item, position) => ({ key: String(position), item }));
}

export type ActionRowState = "requested" | "running" | "completed" | "failed";

export type ActionFact = { readonly label: string; readonly value: string };

/** One line of the sequence an action went through, in the event's own words. */
export type ActionStep = {
  readonly label: string;
  readonly detail: string | null;
  /** The offset from the first step, already formatted ("0s", "+2.4s"). */
  readonly offset: string;
  readonly state: ActionRowState;
};

export type ActionOutputLine = {
  /** A short tag for where the line came from, or null for a plain line. */
  readonly tag: string | null;
  readonly text: string;
};

export type ActionOutput = {
  readonly title: string;
  readonly lines: readonly ActionOutputLine[];
  // `tool.output` is ephemeral; the panel says when output is missing rather
  // than drawing an empty box.
  readonly dropped: boolean;
  /** Characters the sandbox cut to stay inside the protocol's inline limit; unlike `dropped`, the cause is size. */
  readonly cut?: number | null | undefined;
};

/**
 * Past this many lines the panel shows only the last ones, where a command says
 * how it ended. Bounds the DOM nodes a long log adds until the reader asks for more.
 */
export const OUTPUT_PREVIEW_LINES = 40;

export type ActionRowProps = {
  readonly mark: ActionMark;
  readonly label: string;
  readonly state: ActionRowState;
  // Readable without expanding; each failure category reads differently.
  readonly failure: { readonly summary: string; readonly tone: string } | null;
  /** The steps so far, oldest first. Empty for an action with a single step. */
  readonly steps: readonly ActionStep[];
  readonly facts: readonly ActionFact[];
  readonly input: unknown;
  readonly output: ActionOutput | null;
  readonly testId: string;
  /**
   * Whether the label shimmers. Unset, it follows `state === "running"`; a
   * sandbox passes its own, since for it running is the settled state.
   */
  readonly live?: boolean | undefined;
  /** A short fact beside the chevron, such as how long the call took. */
  readonly meta?: string | undefined;
  /** Keeps the output behind its own fold inside the expanded row (the sandbox's start-up log). */
  readonly foldOutput?: boolean | undefined;
  /** Stands under the steps, such as the control that shows the ones left out. */
  readonly stepsFooter?: ReactNode | undefined;
  /** The label as a verb and what it acted on, drawn in place of `label`, which stays the accessible name. */
  readonly summary?: ToolSummary | undefined;
  /** Lines added and removed, beside the label. */
  readonly counts?: { readonly additions: number; readonly deletions: number } | undefined;
  /** The command a call ran. It heads the output box, so the open row reads as a terminal does. */
  readonly command?: string | undefined;
  /** Stands first in the open row, such as an edit's diff. */
  readonly body?: ReactNode | undefined;
  /**
   * Facts a reader rarely needs. Given, they and the raw call sit behind a
   * "Details" fold in the open row, leaving the body, the output and `facts`.
   */
  readonly details?: readonly ActionFact[] | undefined;
  /** Opens the row by itself once it has failed, so the reason needs no click. */
  readonly openOnFailure?: boolean | undefined;
};

// Part of the row's accessible name, so a screen reader hears the outcome.
const STATE_WORD: Record<ActionRowState, string> = {
  requested: "waiting to start",
  running: "running",
  completed: "completed",
  failed: "failed",
};

// `shimmer` (globals.css) drops the animation under reduced motion.
const STATE_LABEL_CLASS: Record<ActionRowState, string> = {
  requested: "text-muted-foreground",
  running: "text-text",
  completed: "text-text",
  failed: "text-text",
};

// Only a failed step is coloured, so it stands out in a long sequence.
const STEP_LABEL_CLASS: Record<ActionRowState, string> = {
  requested: "text-muted-foreground",
  running: "text-text",
  completed: "text-text",
  failed: TONE_TEXT_CLASS.danger,
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <h4 className="font-medium text-[11px] text-muted-foreground uppercase tracking-wide">
        {title}
      </h4>
      {children}
    </div>
  );
}

// A plain `pre`: terminal output is not a language, and highlighting would load shiki per row.
function OutputBlock({
  output,
  command,
}: {
  output: ActionOutput | null;
  command?: string | undefined;
}) {
  const [showAll, setShowAll] = useState(false);
  const lines = output?.lines ?? [];
  const hidden = showAll ? 0 : Math.max(0, lines.length - OUTPUT_PREVIEW_LINES);
  const shown = hidden === 0 ? lines : lines.slice(hidden);
  const cut = output?.cut ?? 0;
  if (command !== undefined) {
    // One box, the command over what it printed, each part scrolling inside itself.
    return (
      <>
        <div
          className="overflow-hidden rounded-md border border-border-soft bg-surface font-mono text-[12px] leading-5"
          data-testid="action-terminal"
        >
          <div
            className="flex max-h-32 gap-2 overflow-auto px-2.5 py-1.5"
            data-testid="action-command"
          >
            <span className="shrink-0 select-none text-faint" aria-hidden="true">
              $
            </span>
            <span className="min-w-0 whitespace-pre-wrap break-words text-text">{command}</span>
          </div>
          {shown.length === 0 ? null : (
            <pre
              data-testid="action-output"
              className="max-h-64 overflow-auto border-border-soft border-t px-2.5 py-1.5 font-mono text-[12px] text-muted-foreground leading-5"
            >
              {keyed(shown).map(({ key, item: line }) => (
                <div key={key} className="flex gap-2">
                  {line.tag === null ? null : (
                    <span className="w-[72px] shrink-0 select-none text-faint">{line.tag}</span>
                  )}
                  <span className="min-w-0 whitespace-pre-wrap break-words">{line.text}</span>
                </div>
              ))}
            </pre>
          )}
          {hidden === 0 ? null : (
            <button
              type="button"
              data-testid="action-output-show-all"
              onClick={() => setShowAll(true)}
              className="block w-full border-border-soft border-t px-2.5 py-1 text-left font-sans text-[11px] text-muted-foreground hover:bg-hover hover:text-text focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2"
            >
              Show all {lines.length} lines ({hidden} earlier {hidden === 1 ? "line" : "lines"}{" "}
              hidden)
            </button>
          )}
        </div>
        <OutputNotes cut={cut} dropped={output?.dropped ?? false} />
      </>
    );
  }
  if (output === null) {
    return null;
  }
  return (
    <>
      {hidden === 0 ? null : (
        <button
          type="button"
          data-testid="action-output-show-all"
          onClick={() => setShowAll(true)}
          className="rounded-md text-[11px] text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
        >
          Show all {output.lines.length} lines ({hidden} earlier {hidden === 1 ? "line" : "lines"}{" "}
          hidden)
        </button>
      )}
      {shown.length === 0 ? null : (
        <pre
          data-testid="action-output"
          className="max-h-64 overflow-auto rounded-md border border-border-soft bg-surface p-2 font-mono text-[11px] text-text leading-5"
        >
          {keyed(shown).map(({ key, item: line }) => (
            <div key={key} className="flex gap-2">
              {line.tag === null ? null : (
                <span className="w-[72px] shrink-0 select-none text-faint">{line.tag}</span>
              )}
              <span className="min-w-0 whitespace-pre-wrap break-words">{line.text}</span>
            </div>
          ))}
        </pre>
      )}
      <OutputNotes cut={cut} dropped={output.dropped} />
    </>
  );
}

/** What is missing from the output, and why. */
function OutputNotes({ cut, dropped }: { cut: number; dropped: boolean }) {
  return (
    <>
      {cut > 0 ? (
        <p className="text-[11px] text-faint" data-testid="action-output-cut">
          The sandbox kept the start of this output; the last {cut.toLocaleString("en-US")}{" "}
          {cut === 1 ? "character was" : "characters were"} too long to keep.
        </p>
      ) : null}
      {dropped ? (
        <p className={cn("text-[11px]", TONE_TEXT_CLASS.caution)}>
          Output is not replayed after a reconnect, so some or all of this call's output is no
          longer available.
        </p>
      ) : null}
    </>
  );
}

/**
 * The verb, muted, then what it acted on: a command in monospace, a path with
 * its directory dimmed. A long path gives up its directory first, so the file's
 * name stays on the row.
 */
function SummaryLabel({ summary }: { summary: ToolSummary }) {
  const verb =
    summary.verb === null ? null : (
      // `whitespace-pre` keeps the space after the verb where the label is a flex row.
      <span className="shrink-0 whitespace-pre text-muted-foreground">{summary.verb} </span>
    );
  if (summary.kind === "path") {
    const { directory, name } = splitPath(summary.target);
    return (
      <span className="flex min-w-0 items-baseline" title={summary.target}>
        {verb}
        <span className="min-w-0 truncate font-mono text-[12px] text-muted-foreground">
          {directory}
        </span>
        <span className="shrink-0 font-mono text-[12px] text-text">{name}</span>
      </span>
    );
  }
  return (
    <>
      {verb}
      <span
        className={summary.kind === "command" ? "font-mono text-[12px]" : undefined}
        title={summary.target}
      >
        {firstLine(summary.target)}
      </span>
    </>
  );
}

function FactList({ facts }: { facts: readonly ActionFact[] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {facts.map((fact) => (
        <div key={fact.label} className="contents">
          <dt className="text-faint">{fact.label}</dt>
          <dd className="min-w-0 whitespace-pre-wrap break-words font-mono text-text">
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ActionRow({
  mark: Mark,
  label,
  state,
  failure,
  steps,
  facts,
  input,
  output,
  testId,
  live,
  meta,
  foldOutput = false,
  stepsFooter,
  summary,
  counts,
  command,
  body,
  details,
  openOnFailure = false,
}: ActionRowProps) {
  const [outputOpen, setOutputOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // The reader's own choice wins; until they make one, a failed row may open itself.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? (openOnFailure && state === "failed");
  const accessibleName = `${label}, ${failure?.summary ?? STATE_WORD[state]}`;
  const inTransition = live ?? state === "running";
  const folded = details !== undefined;
  const hasCall = input !== null && input !== undefined;
  return (
    <Collapsible
      className="w-full"
      data-testid={testId}
      data-state-kind={state}
      open={open}
      onOpenChange={setChosen}
    >
      <CollapsibleTrigger
        aria-label={accessibleName}
        className="group flex w-full items-center gap-2 rounded-md py-1.5 pr-2 pl-1 text-left text-[13px] hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
      >
        <Mark className="h-3.5 w-auto shrink-0 text-faint" />
        <span
          className={cn(
            "min-w-0 truncate",
            STATE_LABEL_CLASS[state],
            inTransition ? "shimmer" : "",
          )}
        >
          {summary === undefined ? label : <SummaryLabel summary={summary} />}
        </span>
        {failure === null ? null : (
          <span className={cn("shrink-0 text-[12px]", failure.tone)} data-testid="action-failure">
            {failure.summary}
          </span>
        )}
        {counts === undefined ? null : (
          <ChangeCounts
            additions={counts.additions}
            deletions={counts.deletions}
            hideZero
            className="text-[12px]"
          />
        )}
        {meta === undefined ? null : (
          <span
            className="ml-auto shrink-0 font-mono text-[11px] text-faint tabular-nums"
            data-testid="action-meta"
          >
            {meta}
          </span>
        )}
        <ChevronDown
          className={cn(
            "size-3 shrink-0 text-faint transition-transform group-data-[panel-open]:rotate-180",
            meta === undefined ? "ml-auto" : "",
          )}
          aria-hidden="true"
        />
      </CollapsibleTrigger>

      <CollapsibleContent>
        {/* Indented to the sentence's left edge so the details read as part of the row. */}
        <div
          className="mt-0.5 mb-2 space-y-3 pt-1 pr-2 pb-1 pl-[26px] text-[12px]"
          data-testid="action-panel"
        >
          {steps.length === 0 ? null : (
            <ol className="space-y-1" data-testid="action-steps">
              {keyed(steps).map(({ key, item: step }) => (
                // Plain lines: the row's mark already says whose steps these are.
                <li
                  key={key}
                  className="flex items-baseline gap-2 text-[13px] text-muted-foreground"
                >
                  <span className="min-w-0 flex-1">
                    <span className={STEP_LABEL_CLASS[step.state]}>{step.label}</span>
                    {step.detail === null ? null : (
                      <span className="text-faint"> · {step.detail}</span>
                    )}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-faint tabular-nums">
                    {step.offset}
                  </span>
                </li>
              ))}
            </ol>
          )}
          {stepsFooter}

          {body}

          {command === undefined ? null : <OutputBlock output={output} command={command} />}

          {facts.length === 0 ? null : <FactList facts={facts} />}

          {folded || !hasCall ? null : (
            <Section title="Call">
              <CodeBlock code={JSON.stringify(input, null, 2)} language="json" />
            </Section>
          )}

          {output === null || command !== undefined ? null : foldOutput ? (
            <Collapsible open={outputOpen} onOpenChange={setOutputOpen}>
              <CollapsibleTrigger
                data-testid="action-output-trigger"
                className="group flex w-full items-center gap-2 rounded-md py-1 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
              >
                <span className="font-medium text-[11px] text-muted-foreground uppercase tracking-wide">
                  {output.title}
                </span>
                <span className="text-[11px] text-faint">
                  · {output.lines.length} {output.lines.length === 1 ? "line" : "lines"}
                </span>
                <ChevronDown
                  className="ml-auto size-3 shrink-0 text-faint transition-transform group-data-[panel-open]:rotate-180"
                  aria-hidden="true"
                />
              </CollapsibleTrigger>
              {outputOpen ? (
                <CollapsibleContent>
                  <div className="pt-1.5">
                    <OutputBlock output={output} />
                  </div>
                </CollapsibleContent>
              ) : (
                <div hidden>
                  <OutputBlock output={output} />
                </div>
              )}
            </Collapsible>
          ) : (
            <Section title={output.title}>
              <OutputBlock output={output} />
            </Section>
          )}

          {!folded || (details.length === 0 && !hasCall) ? null : (
            <div>
              <button
                type="button"
                aria-expanded={detailsOpen}
                data-testid="action-details-trigger"
                onClick={() => setDetailsOpen((was) => !was)}
                className="group flex items-center gap-1 rounded-md text-[11px] text-faint hover:text-text focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
              >
                Details
                <ChevronDown
                  className={cn("size-3 transition-transform", detailsOpen ? "rotate-180" : "")}
                  aria-hidden="true"
                />
              </button>
              {/* Mounted only when asked for: the call's highlighter is the row's heaviest part. */}
              {detailsOpen ? (
                <div className="space-y-3 pt-2" data-testid="action-details">
                  {details.length === 0 ? null : <FactList facts={details} />}
                  {hasCall ? (
                    <Section title="Call">
                      <CodeBlock code={JSON.stringify(input, null, 2)} language="json" />
                    </Section>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
