import { QUEUE_REFUSALS, type QueueAction, type QueueRefusal } from "@oncue/protocol";

// The owner's actions on a message waiting for the next run (record 10):
// `POST /api/sessions/:id/queue/:messageId/{edit,remove,send-now}`. Pure
// parts only; each app makes the call with its own transport.

const SEGMENT_OF_ACTION: Readonly<Record<QueueAction, string>> = {
  edit: "edit",
  remove: "remove",
  send_now: "send-now",
};

/** The route for one action on one message, with both ids encoded. */
export function queueActionPath(sessionId: string, messageId: string, action: QueueAction): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}/${SEGMENT_OF_ACTION[action]}`;
}

export type QueueActionResult =
  | { readonly kind: "done" }
  | { readonly kind: "refused"; readonly reason: QueueRefusal }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

function isRefusal(value: unknown): value is QueueRefusal {
  return typeof value === "string" && (QUEUE_REFUSALS as readonly string[]).includes(value);
}

/**
 * Pure. The route's answers, never throws. A 404 means the session object
 * holds no session, which the person reads as the message being gone.
 */
export function parseQueueActionResponse(status: number, body: unknown): QueueActionResult {
  if (status === 200) {
    return { kind: "done" };
  }
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  if (status === 409) {
    const reason =
      typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
    return isRefusal(reason) ? { kind: "refused", reason } : { kind: "unreachable" };
  }
  if (status === 404) {
    return { kind: "refused", reason: "released" };
  }
  return { kind: "unreachable" };
}

/** What the person is told when an action did not happen. */
export function queueActionFailureCopy(result: QueueActionResult): string | null {
  switch (result.kind) {
    case "done":
      return null;
    case "denied":
      return "You no longer have access to this session.";
    case "unreachable":
      return "OnCue could not be reached. Try again.";
    case "refused":
      return QUEUE_REFUSAL_COPY[result.reason];
  }
}

export const QUEUE_REFUSAL_COPY: Readonly<Record<QueueRefusal, string>> = {
  released: "That message has already started a run or was removed.",
  run_starting: "The run is still starting. Send it once the run is working.",
  run_paused: "The run is paused. Continue it first, then send the message.",
  refused: "The run did not take the message; the timeline says why. It is still waiting.",
  archived: "This session is archived, so it takes no new work. You can still remove the message.",
};
