/**
 * The timeline's units, made again only when something they are made from
 * changed. They follow from the committed events and from which messages
 * being written have words yet, never from what those words are, so a
 * streaming answer leaves them, and the rows drawn from them, as they were.
 */
import { foldTurns, groupTimeline, type TurnUnit } from "@oncue/client";
import type { SessionView, TimelineItem } from "@oncue/protocol";
import { useRef } from "react";
import { stampsOf } from "./work-line";

export type TurnUnits = {
  readonly units: readonly TurnUnit[];
  readonly stamps: ReadonlyMap<string, string>;
};

/** The messages with live words, in order; a message's first words give it a row. */
function writing(view: SessionView): string {
  const ids: string[] = [];
  for (const [messageId, parts] of view.live.messages) {
    if (parts.some((part) => part.type === "text" && part.text.length > 0)) {
      ids.push(messageId);
    }
  }
  return ids.join(" ");
}

export function createTurnUnits(): (view: SessionView) => TurnUnits {
  let held: { sessionId: unknown; applied: number; writing: string; made: TurnUnits } | null = null;
  return (view) => {
    const now = writing(view);
    if (
      held === null ||
      held.sessionId !== view.sessionId ||
      held.applied !== view.appliedThrough ||
      held.writing !== now
    ) {
      const units = foldTurns(view, groupTimeline(view, view.timeline));
      held = {
        sessionId: view.sessionId,
        applied: view.appliedThrough,
        writing: now,
        made: { units, stamps: stampsOf(view, units) },
      };
    }
    return held.made;
  };
}

export function useTurnUnits(view: SessionView): TurnUnits {
  const read = useRef<ReturnType<typeof createTurnUnits> | null>(null);
  read.current ??= createTurnUnits();
  return read.current(view);
}

function itemsOf(unit: TurnUnit): readonly TimelineItem[] {
  switch (unit.kind) {
    case "item":
      return [unit.item];
    case "activity":
      return unit.items;
    case "work":
      return unit.entries.flatMap(itemsOf);
    default:
      return [];
  }
}

/**
 * Whether a unit draws the same from either view. Committed events may change
 * anything it reads, so only views with the same ones can match; between them
 * a row differs only by the words or the output still arriving in it.
 */
export function drawsTheSame(before: SessionView, after: SessionView, unit: TurnUnit): boolean {
  if (before === after) {
    return true;
  }
  if (before.sessionId !== after.sessionId || before.appliedThrough !== after.appliedThrough) {
    return false;
  }
  return itemsOf(unit).every((item) => {
    if (item.kind === "message") {
      return before.live.messages.get(item.messageId) === after.live.messages.get(item.messageId);
    }
    return (
      item.kind !== "tool" || before.tools.get(item.toolCallId) === after.tools.get(item.toolCallId)
    );
  });
}
