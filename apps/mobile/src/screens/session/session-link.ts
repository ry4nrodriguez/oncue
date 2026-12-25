/**
 * What the session screen and the sheets it opens share while the app runs:
 * the run the screen shows (so the model sheet knows what it is changing) and
 * the model chosen for the next run (so the screen's next message carries
 * it). A choice belongs to the run it was made against, as on the web; it
 * is never sent by itself, only with the person's next message. The side
 * chat's sheet hands text both ways through here too: an answer to add to the
 * composer, and an answer the timeline asks about. Kept in memory only: a
 * restart forgets a choice nobody sent.
 */
import { appendToDraft } from "@oncue/client";
import type { ModelRecord, RunView } from "@oncue/protocol";
import { useSyncExternalStore } from "react";

export type ShownRun = {
  readonly run: Pick<RunView, "runId" | "state" | "outcome" | "model"> | null;
  /** The conversation's size after its latest answer, or null before one. */
  readonly usedTokens: number | null;
};

export type NextModel = {
  readonly runId: string;
  readonly record: ModelRecord;
  /** The model's name and whose key it charges, for the note above the composer. */
  readonly name: string;
  readonly charged: string;
  readonly shortfalls: readonly string[];
};

const shown = new Map<string, ShownRun>();
const chosen = new Map<string, NextModel>();
const forComposer = new Map<string, string>();
const quoted = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

function changed() {
  version += 1;
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishShownRun(sessionId: string, value: ShownRun): void {
  const current = shown.get(sessionId);
  if (
    current?.run?.runId === value.run?.runId &&
    current?.run?.state === value.run?.state &&
    current?.run?.outcome === value.run?.outcome &&
    current?.run?.model === value.run?.model &&
    current?.usedTokens === value.usedTokens
  ) {
    return;
  }
  shown.set(sessionId, value);
  changed();
}

export function chooseNextModel(sessionId: string, next: NextModel | null): void {
  if (next === null) {
    if (chosen.delete(sessionId)) {
      changed();
    }
    return;
  }
  chosen.set(sessionId, next);
  changed();
}

export function useShownRun(sessionId: string): ShownRun | null {
  useSyncExternalStore(subscribe, () => version);
  return shown.get(sessionId) ?? null;
}

/** The choice for this session's shown run, or null; a choice made against another run is ignored. */
export function useNextModel(sessionId: string, runId: string | null): NextModel | null {
  useSyncExternalStore(subscribe, () => version);
  const next = chosen.get(sessionId) ?? null;
  return next !== null && next.runId === runId ? next : null;
}

/** "Use in message": text the session's composer adds to the end of its draft when it next renders. */
export function handToComposer(sessionId: string, text: string): void {
  forComposer.set(sessionId, appendToDraft(forComposer.get(sessionId) ?? "", text));
  changed();
}

/** Whether text waits for this session's composer; `takeForComposer` claims it. */
export function useHandedToComposer(sessionId: string): boolean {
  useSyncExternalStore(subscribe, () => version);
  return forComposer.has(sessionId);
}

export function takeForComposer(sessionId: string): string | null {
  const text = forComposer.get(sessionId) ?? null;
  if (forComposer.delete(sessionId)) {
    changed();
  }
  return text;
}

/** "Ask about this": an answer the side chat's next question quotes. The latest one wins. */
export function quoteInSideChat(sessionId: string, text: string): void {
  quoted.set(sessionId, text);
  changed();
}

export function takeSideQuote(sessionId: string): string | null {
  const text = quoted.get(sessionId) ?? null;
  if (quoted.delete(sessionId)) {
    changed();
  }
  return text;
}

/** For tests: forget everything. */
export function resetSessionLink(): void {
  shown.clear();
  chosen.clear();
  forComposer.clear();
  quoted.clear();
  changed();
}
