/**
 * Groups the timeline into turns. A turn begins at a user message; runs of
 * tool calls, plan steps, and artifacts fold into closed groups where they
 * happened, and a run's checks form their own group. Answers, cards,
 * milestones, change cards, outcome rows, and a pause on a model failure stay
 * on the timeline, so a turn reads answer, files, checks, verdict. Folded rows stay mounted, so their
 * `data-testid`s still resolve.
 */
import {
  type MessageView,
  RUN_OUTCOMES,
  type RunId,
  type RunView,
  type SandboxStepView,
  type SessionView,
  type TimelineItem,
} from "@oncue/protocol";
import { isPicture, PICTURES_OUTSIDE_FOLD } from "./screenshots";

/** What a group holds: the agent's work, or the checks a run ends with. */
export type ActivityPhase = "work" | "checks";

export type TimelineUnit =
  | { readonly kind: "item"; readonly key: string; readonly item: TimelineItem }
  | {
      readonly kind: "activity";
      readonly key: string;
      readonly phase: ActivityPhase;
      readonly items: readonly TimelineItem[];
    }
  /** The end of a turn the agent answered: its answer as markdown, to copy. */
  | { readonly kind: "copy"; readonly key: string; readonly text: string }
  /** A turn whose run the owner started on another model than the run before it. */
  | { readonly kind: "model_change"; readonly key: string; readonly runId: RunId };

/** A message's parts as markdown: text as it is, code fenced with its language. */
export function messageMarkdown(message: MessageView): string {
  return message.parts
    .map((part) =>
      part.type === "text"
        ? part.text
        : part.type === "code"
          ? `\`\`\`${part.language ?? ""}\n${part.code}\n\`\`\``
          : "",
    )
    .filter((chunk) => chunk.length > 0)
    .join("\n\n")
    .trim();
}

/** The kinds that are the agent's work rather than its answer or a milestone. */
const WORK: ReadonlySet<TimelineItem["kind"]> = new Set(["tool", "progress", "plan", "artifact"]);
/** The kinds that are a run's checks and its verdict. */
const CHECKS: ReadonlySet<TimelineItem["kind"]> = new Set(["check", "verification"]);

const RUN_OUTCOME_SET: ReadonlySet<string> = new Set(RUN_OUTCOMES);

/**
 * Which group an item belongs in. Run transitions join whatever is open; an
 * outcome stands on the timeline and closes the group before it, and so does
 * a pause on a model failure, which waits on the person and must not be
 * folded out of sight.
 */
export function phaseOf(item: TimelineItem, current: ActivityPhase | null): ActivityPhase | null {
  if (WORK.has(item.kind)) {
    return "work";
  }
  if (CHECKS.has(item.kind)) {
    return "checks";
  }
  if (item.kind === "run") {
    if (RUN_OUTCOME_SET.has(item.transition) || item.pause?.reason === "model_failure") {
      return null;
    }
    return current ?? "work";
  }
  return null;
}

/** The words received so far for a message still streaming; empty after a reconnect or before the first delta. */
function liveText(view: SessionView, messageId: MessageView["messageId"]): string {
  return (view.live.messages.get(messageId) ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

export function itemKey(item: TimelineItem): string {
  return `${item.kind}-${item.sequence}`;
}

export function groupTimeline(
  view: SessionView,
  items: readonly TimelineItem[],
): readonly TimelineUnit[] {
  const units: TimelineUnit[] = [];
  // The call that started a subagent stands on the timeline as that
  // subagent's row, never inside a group (record 13, "Agents").
  const agentCalls = new Set<string>();
  for (const agent of view.agents.values()) {
    if (agent.parentToolCallId !== null) {
      agentCalls.add(agent.parentToolCallId);
    }
  }
  let fold: {
    kind: "activity";
    key: string;
    phase: ActivityPhase;
    items: TimelineItem[];
  } | null = null;
  // The turn so far: the agent's messages in it, and the run they belong to.
  let answers: MessageView[] = [];
  let turnRun: RunId | null = null;
  let turnKey = "start";

  const endTurn = () => {
    const settled =
      answers.length > 0 &&
      answers.every((message) => !message.streaming) &&
      (turnRun === null || view.runs.get(turnRun)?.outcome != null);
    const text = settled
      ? answers
          .map(messageMarkdown)
          .filter((t) => t.length > 0)
          .join("\n\n")
      : "";
    if (text.length > 0) {
      units.push({ kind: "copy", key: `copy-${turnKey}`, text });
    }
    answers = [];
    turnRun = null;
  };

  for (const item of items) {
    if (item.kind === "message") {
      const message = view.messages.get(item.messageId);
      if (message?.role === "user") {
        // A new turn: the previous one gets its copy control.
        endTurn();
        fold = null;
        turnKey = String(item.sequence);
        units.push({ kind: "item", key: itemKey(item), item });
        // The change is marked where it happened, so a reader scrolling back
        // sees which turns ran on which model.
        const started = message.runId === null ? undefined : view.runs.get(message.runId);
        if (started?.trigger === "model_change" && started.model !== null) {
          units.push({ kind: "model_change", key: `model-${item.sequence}`, runId: started.runId });
        }
        continue;
      }
      if (message !== undefined) {
        // The runtime wraps most tool steps in empty messages. One with no text
        // yet is skipped, so it does not split the work into one-step groups.
        if (messageMarkdown(message).length === 0 && liveText(view, item.messageId).length === 0) {
          continue;
        }
        answers.push(message);
        turnRun ??= message.runId;
      }
    }
    if (item.kind === "tool" && agentCalls.has(item.toolCallId)) {
      fold = null;
      units.push({ kind: "item", key: itemKey(item), item });
      continue;
    }
    const phase = phaseOf(item, fold?.phase ?? null);
    if (phase !== null) {
      // A new group when nothing is open or the phase changes.
      if (fold === null || fold.phase !== phase) {
        fold = { kind: "activity", key: `activity-${item.sequence}`, phase, items: [] };
        units.push(fold);
      }
      fold.items.push(item);
      continue;
    }
    // Anything else is shown in place and closes the open group.
    fold = null;
    units.push({ kind: "item", key: itemKey(item), item });
  }
  endTurn();
  return units;
}

/** The run a fold belongs to: the first of its items that names one. */
export function runOfActivity(view: SessionView, items: readonly TimelineItem[]): RunId | null {
  for (const item of items) {
    switch (item.kind) {
      case "tool": {
        const runId = view.tools.get(item.toolCallId)?.runId;
        if (runId !== undefined) {
          return runId;
        }
        break;
      }
      case "check": {
        const runId = view.verification.checks.get(item.checkId)?.runId;
        if (runId !== undefined) {
          return runId;
        }
        break;
      }
      case "progress": {
        const runId = view.progress.get(item.stepId)?.runId;
        if (runId !== undefined) {
          return runId;
        }
        break;
      }
      case "plan": {
        const runId = view.plans.get(item.planId)?.runId;
        if (runId !== undefined) {
          return runId;
        }
        break;
      }
      case "verification":
      case "run":
        return item.runId;
      default:
        break;
    }
  }
  return null;
}

/** Anything short of an ending: queued, running, waiting, paused, interrupted. */
export function runInProgress(run: RunView | undefined): boolean {
  return run !== undefined && run.ending === null && run.endedAt === null;
}

/** What a turn's fold holds, in order: groups of work, and rows that are part of it. */
export type WorkEntry = Extract<TimelineUnit, { readonly kind: "item" | "activity" }>;

/** One sandbox's steps that happened during one turn. */
export type TurnSandbox = {
  readonly generation: number;
  readonly steps: readonly SandboxStepView[];
  /** Whether these include the generation's newest step, so its state is theirs. */
  readonly latest: boolean;
};

/**
 * Everything the agent and its sandbox did for one of the person's messages,
 * behind one fold. The answer, and anything that waits on the person or
 * records a decision, stays on the timeline under it.
 */
export type WorkUnit = {
  readonly kind: "work";
  readonly key: string;
  readonly runId: RunId | null;
  /** When the person sent the message this turn answers; `null` before any. */
  readonly since: string | null;
  /** When the next message arrived; `null` for the newest turn. */
  readonly until: string | null;
  /** Whether the turn is the newest and its run has not ended. */
  readonly live: boolean;
  /** Whether the answer under the fold is still being written. */
  readonly answering: boolean;
  /** Whether nothing was done: no call, no sandbox step, nothing said along the way, only the run changing state. */
  readonly empty: boolean;
  readonly entries: readonly WorkEntry[];
  readonly sandbox: readonly TurnSandbox[];
};

export type TurnUnit = TimelineUnit | WorkUnit;

type Turn = {
  /** The sequence of the message that opened it; everything before the first message is the first turn's. */
  readonly start: number;
  readonly message: MessageView | null;
  readonly head: TimelineUnit[];
  readonly body: TimelineUnit[];
};

function assistantOf(view: SessionView, unit: TimelineUnit): MessageView | null {
  if (unit.kind !== "item" || unit.item.kind !== "message") {
    return null;
  }
  const message = view.messages.get(unit.item.messageId);
  return message !== undefined && message.role !== "user" ? message : null;
}

/** A group or row that is the agent doing something, as opposed to a run changing state. */
function isWork(unit: TimelineUnit): boolean {
  if (unit.kind === "activity") {
    return unit.phase === "work" && unit.items.some((item) => item.kind !== "run");
  }
  return unit.kind === "item" && unit.item.kind === "commit";
}

/** Each sandbox step, filed under the turn it happened in. */
function sandboxByTurn(
  view: SessionView,
  turns: readonly Turn[],
  firstSeen: ReadonlyMap<number, number>,
): readonly TurnSandbox[][] {
  const filed: TurnSandbox[][] = turns.map(() => []);
  const generations = [...view.sandboxActions.values()].sort((a, b) => a.generation - b.generation);
  for (const action of generations) {
    const perTurn = new Map<number, SandboxStepView[]>();
    for (const step of action.steps) {
      // A step that does not say where it happened is shown where its sandbox first appeared.
      const sequence =
        step.sequence ?? firstSeen.get(action.generation) ?? Number.NEGATIVE_INFINITY;
      let index = 0;
      for (let i = turns.length - 1; i > 0; i -= 1) {
        if ((turns[i]?.start ?? Number.POSITIVE_INFINITY) <= sequence) {
          index = i;
          break;
        }
      }
      const steps = perTurn.get(index) ?? [];
      steps.push(step);
      perTurn.set(index, steps);
    }
    const last = action.steps.at(-1);
    for (const [index, steps] of perTurn) {
      filed[index]?.push({
        generation: action.generation,
        steps,
        latest: steps.at(-1) === last,
      });
    }
  }
  return filed;
}

/**
 * A finished turn's last pictures, which stand under its fold so the reader
 * sees what the agent looked at, and its work without them.
 */
function liftPictures(
  view: SessionView,
  entries: readonly WorkEntry[],
): { readonly pictures: readonly TimelineItem[]; readonly entries: readonly WorkEntry[] } {
  const all: TimelineItem[] = [];
  for (const entry of entries) {
    const items = entry.kind === "activity" ? entry.items : [entry.item];
    for (const item of items) {
      if (item.kind === "artifact" && isPicture(view.artifacts.get(item.artifactId))) {
        all.push(item);
      }
    }
  }
  const pictures = all.slice(-PICTURES_OUTSIDE_FOLD);
  if (pictures.length === 0) {
    return { pictures, entries };
  }
  const lifted = new Set(pictures);
  const kept: WorkEntry[] = [];
  for (const entry of entries) {
    if (entry.kind !== "activity") {
      kept.push(entry);
      continue;
    }
    const items = entry.items.filter((item) => !lifted.has(item));
    if (items.length > 0) {
      kept.push(items.length === entry.items.length ? entry : { ...entry, items });
    }
  }
  return { pictures, entries: kept };
}

/**
 * Gathers each turn's work behind one fold. The answer is what the agent said
 * after its last action; once the run has ended with nothing after it, the
 * last thing it said stands as the answer, so a turn that ends on a command
 * still shows its reply.
 */
export function foldTurns(view: SessionView, units: readonly TimelineUnit[]): readonly TurnUnit[] {
  const turns: Turn[] = [{ start: Number.NEGATIVE_INFINITY, message: null, head: [], body: [] }];
  const firstSeen = new Map<number, number>();
  for (const unit of units) {
    if (unit.kind === "item" && unit.item.kind === "sandbox") {
      // Its steps are filed by turn below, so the row itself is not drawn.
      firstSeen.set(unit.item.generation, unit.item.sequence);
      continue;
    }
    if (unit.kind === "item" && unit.item.kind === "message") {
      const message = view.messages.get(unit.item.messageId);
      if (message?.role === "user") {
        turns.push({ start: unit.item.sequence, message, head: [unit], body: [] });
        continue;
      }
    }
    const turn = turns.at(-1);
    if (turn === undefined) {
      continue;
    }
    if (unit.kind === "model_change" && turn.body.length === 0) {
      turn.head.push(unit);
    } else {
      turn.body.push(unit);
    }
  }
  const sandbox = sandboxByTurn(view, turns, firstSeen);

  const out: TurnUnit[] = [];
  turns.forEach((turn, index) => {
    const newest = index === turns.length - 1;
    let runId: RunId | null = turn.message?.runId ?? null;
    for (const unit of turn.body) {
      if (runId !== null) {
        break;
      }
      runId = assistantOf(view, unit)?.runId ?? null;
      if (runId === null && unit.kind === "activity") {
        runId = runOfActivity(view, unit.items);
      }
    }
    const run = runId === null ? undefined : view.runs.get(runId);
    const live = newest && runInProgress(run);

    let lastWork = -1;
    let lastSaid = -1;
    turn.body.forEach((unit, at) => {
      if (isWork(unit)) {
        lastWork = at;
      } else if (assistantOf(view, unit) !== null) {
        lastSaid = at;
      }
    });
    // With the run over and nothing said after its last action, the last thing said is the answer.
    const promoted = !live && lastSaid !== -1 && lastSaid < lastWork ? lastSaid : -1;

    const entries: WorkEntry[] = [];
    const standing: TimelineUnit[] = [];
    const answers: MessageView[] = [];
    turn.body.forEach((unit, at) => {
      const said = assistantOf(view, unit);
      if (said !== null) {
        if (at > lastWork || at === promoted) {
          answers.push(said);
          standing.push(unit);
        } else if (unit.kind === "item") {
          entries.push(unit);
        }
        return;
      }
      if (unit.kind === "activity" && unit.phase === "work") {
        entries.push(unit);
        return;
      }
      if (unit.kind === "item" && unit.item.kind === "commit") {
        entries.push(unit);
        return;
      }
      if (unit.kind === "copy") {
        // Copies what stands under the fold, which is what the reader sees as the reply.
        const text = answers
          .map(messageMarkdown)
          .filter((t) => t.length > 0)
          .join("\n\n");
        standing.push(text.length === 0 ? unit : { ...unit, text });
        return;
      }
      standing.push(unit);
    });

    out.push(...turn.head);
    // While the turn runs, its pictures stay with the work they belong to.
    const lifted = live ? { pictures: [], entries } : liftPictures(view, entries);
    const steps = sandbox[index] ?? [];
    // A turn at work has its line from the start, before anything has happened in it.
    if (lifted.entries.length > 0 || steps.length > 0 || live) {
      out.push({
        kind: "work",
        key: `work-${Number.isFinite(turn.start) ? turn.start : "start"}`,
        runId,
        since: turn.message?.at ?? null,
        until: turns[index + 1]?.message?.at ?? null,
        live,
        answering: answers.some((message) => message.streaming),
        empty:
          steps.length === 0 &&
          lifted.entries.every(
            (entry) =>
              entry.kind === "activity" && entry.items.every((item) => item.kind === "run"),
          ),
        entries: lifted.entries,
        sandbox: steps,
      });
    }
    for (const picture of lifted.pictures) {
      out.push({ kind: "item", key: itemKey(picture), item: picture });
    }
    out.push(...standing);
  });
  return out;
}
