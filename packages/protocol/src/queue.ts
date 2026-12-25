/**
 * The messages waiting for the next run (record 10), as the session object
 * tells its clients. This is a frame, not an event: what waits is the object's
 * own table, which an edit or a removal changes without writing the log, and
 * an older client ignores a frame it does not know where it would stall on an
 * event it cannot parse. Each frame carries the whole list, so a client keeps
 * only the newest one and never merges.
 */

import { ATTACHMENT_LIMITS } from "./attachments";
import { MAX_HELD_MESSAGES } from "./commands";
import {
  array,
  artifactRef,
  bodyText,
  type InferOutput,
  literal,
  maxLength,
  messageId,
  pipe,
  safeParse,
  strictObject,
  timestamp,
} from "./schema";

/** How every queue frame starts on the wire, so a client tells one from an event by its first bytes. */
export const QUEUE_FRAME_PREFIX = '{"type":"queue.';

const heldMessage = strictObject({
  messageId,
  text: bodyText,
  attachments: pipe(array(artifactRef), maxLength(ATTACHMENT_LIMITS.perMessage)),
  heldAt: timestamp,
});

export type HeldMessageView = InferOutput<typeof heldMessage>;

const queueStateFrame = strictObject({
  type: literal("queue.state"),
  /** Oldest first: the order they would start in. */
  messages: pipe(array(heldMessage), maxLength(MAX_HELD_MESSAGES)),
});

export type QueueStateFrame = InferOutput<typeof queueStateFrame>;

/** The frame's JSON, with `type` first so `QUEUE_FRAME_PREFIX` matches it. */
export function buildQueueStateFrame(messages: readonly HeldMessageView[]): string {
  return JSON.stringify({ type: "queue.state", messages });
}

/** A queue frame from the untrusted socket, or null for anything else or anything malformed. */
export function parseQueueFrame(raw: string): QueueStateFrame | null {
  if (!raw.startsWith(QUEUE_FRAME_PREFIX)) {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = safeParse(queueStateFrame, data);
  return parsed.success ? parsed.output : null;
}

/** What the owner may do to a waiting message, over HTTP (record 10). */
export const QUEUE_ACTIONS = ["edit", "remove", "send_now"] as const;
export type QueueAction = (typeof QUEUE_ACTIONS)[number];

/**
 * Why the object refused a queue action, answered as `409 { error }`.
 * `released`: the message already started a run or was removed. `run_starting`
 * and `run_paused`: Send now has no run to steer and none to start yet.
 * `refused`: the steer or start it became was refused, and the session's log
 * says why. `archived`: the session takes no new work.
 */
export const QUEUE_REFUSALS = [
  "released",
  "run_starting",
  "run_paused",
  "refused",
  "archived",
] as const;
export type QueueRefusal = (typeof QUEUE_REFUSALS)[number];

const queueEdit = strictObject({ text: bodyText });

/** The body of an edit; remove and send now carry none. */
export function parseQueueEdit(raw: unknown): { readonly text: string } | null {
  const parsed = safeParse(queueEdit, raw);
  return parsed.success ? { text: parsed.output.text } : null;
}
