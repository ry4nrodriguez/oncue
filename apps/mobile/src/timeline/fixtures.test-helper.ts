import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyEvent,
  applyLiveEvent,
  type CommittedEvent,
  type EventType,
  emptyView,
  parseCommittedEvent,
  parseEvent,
  type SessionView,
  specOf,
} from "@oncue/protocol";

export type Fed = { readonly committed: boolean; readonly event: unknown };

/**
 * A protocol fixture as the socket would feed it: durable events committed in
 * order and numbered as the session object numbers them, ephemeral ones live.
 */
export function fixture(name: string, take?: number): Fed[] {
  const path = join(__dirname, "../../../../packages/protocol/fixtures", `${name}.jsonl`);
  const lines = readFileSync(path, "utf8").trim().split("\n").slice(0, take);
  let sequence = 0;
  return lines.map((line, index) => {
    const raw = JSON.parse(line) as { type: string; occurredAt: string };
    if (specOf(raw.type as EventType).durability === "ephemeral") {
      const parsed = parseEvent(raw, "storage");
      if (!parsed.ok) {
        throw new Error(`${name} line ${index + 1}: ${parsed.reason}`);
      }
      return { committed: false, event: parsed.value };
    }
    sequence += 1;
    const parsed = parseCommittedEvent({
      ...raw,
      sessionSequence: sequence,
      committedAt: raw.occurredAt,
    });
    if (!parsed.ok) {
      throw new Error(`${name} line ${index + 1}: ${parsed.reason}`);
    }
    return { committed: true, event: parsed.value };
  });
}

export function viewOf(fed: readonly Fed[]): SessionView {
  return fed.reduce(
    (view, { committed, event }) =>
      committed
        ? applyEvent(view, event as CommittedEvent)
        : applyLiveEvent(view, event as Parameters<typeof applyLiveEvent>[1]),
    emptyView(),
  );
}
