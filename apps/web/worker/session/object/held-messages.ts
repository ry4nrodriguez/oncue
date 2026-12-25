// The messages waiting for the next run (record 10): what clients are told of
// them, and the owner's edit, removal, and Send now. Each is decided here, in
// the object, so a release and an action on the same message cannot both win.

import {
  type ArtifactRef,
  buildQueueStateFrame,
  type HeldMessageView,
  isTerminal,
  MAX_HELD_MESSAGES,
  type ProtocolCommand,
  type ProtocolEventOf,
  type QueueAction,
  type QueueRefusal,
  type RunState,
} from "@oncue/protocol";
import { chargedRunId } from "../dispatch";
import type { SessionHost } from "./host";
import { readRunState } from "./store-session";
import type { SessionRow } from "./types";

/** Messages waiting now. The partial index `idx_queued_message_open` holds exactly these rows. */
export function countHeldMessages(sql: SqlStorage): number {
  return sql
    .exec<{ held: number }>("SELECT COUNT(*) AS held FROM queued_message WHERE released_at IS NULL")
    .one().held;
}

/**
 * The waiting messages, oldest first, bounded: the planner admits no more than
 * `MAX_HELD_MESSAGES`, and a session from before that bound shows its oldest.
 */
export function readHeldMessages(sql: SqlStorage): HeldMessageView[] {
  return [
    ...sql.exec<{ message_id: string; text: string; attachments_json: string; held_at: string }>(
      `SELECT message_id, text, attachments_json, held_at FROM queued_message
         WHERE released_at IS NULL ORDER BY held_at ASC, rowid ASC LIMIT ?`,
      MAX_HELD_MESSAGES,
    ),
  ].map((row) => ({
    messageId: row.message_id as HeldMessageView["messageId"],
    text: row.text,
    // Written from the protocol's own parsed refs on the way in.
    attachments: JSON.parse(row.attachments_json) as ArtifactRef[],
    heldAt: row.held_at as HeldMessageView["heldAt"],
  }));
}

/** Every client socket hears the whole list again. A frame, never an event: see `queue.ts`. */
export function broadcastQueue(host: SessionHost): void {
  host.broadcastToClients(buildQueueStateFrame(readHeldMessages(host.objectCtx.storage.sql)));
}

/** The list for one socket that has just been sent its replay. */
export function queueFrameFor(sql: SqlStorage): string {
  return buildQueueStateFrame(readHeldMessages(sql));
}

/** A release whose run was refused gives the message back, so it waits for the person. */
export function restoreHeldMessage(sql: SqlStorage, messageId: string): void {
  sql.exec(
    "UPDATE queued_message SET released_at = NULL, released_run_id = NULL WHERE message_id = ?",
    messageId,
  );
}

type HeldRow = {
  readonly message_id: string;
  readonly issued_by_user_id: string;
  readonly text: string;
  readonly attachments_json: string;
};

function readOpenRow(sql: SqlStorage, messageId: string): HeldRow | null {
  return (
    sql
      .exec<HeldRow>(
        `SELECT message_id, issued_by_user_id, text, attachments_json FROM queued_message
           WHERE message_id = ? AND released_at IS NULL`,
        messageId,
      )
      .toArray()[0] ?? null
  );
}

export type QueueActionResult =
  | { readonly kind: "ok" }
  | { readonly kind: "refused"; readonly reason: QueueRefusal }
  | { readonly kind: "not_found" };

/**
 * What Send now does with the session's current run:
 *
 * ```
 * no run, or it has ended          -> start   (the message becomes the next run now)
 * running or waiting_for_approval  -> steer   (it goes into the live run now)
 * queued, provisioning, ready      -> run_starting
 * paused or interrupted            -> run_paused (Continue resumes it, then the message can follow)
 * ```
 */
export function planSendNow(state: RunState | null): "start" | "steer" | QueueRefusal {
  if (state === null || isTerminal("run", state)) {
    return "start";
  }
  if (state === "running" || state === "waiting_for_approval") {
    return "steer";
  }
  if (state === "paused" || state === "interrupted") {
    return "run_paused";
  }
  // `created` is never stored; the starting states hold messages, not steers.
  return "run_starting";
}

/**
 * The owner's action on one waiting message. An edit or removal of a message
 * that has just started a run is refused as `released`; nothing is reordered.
 */
export async function applyQueueAction(
  host: SessionHost,
  messageId: string,
  action: QueueAction,
  text: string | null,
): Promise<QueueActionResult> {
  const sql = host.objectCtx.storage.sql;
  const session = host.readSession();
  if (session === null) {
    return { kind: "not_found" };
  }
  const row = readOpenRow(sql, messageId);
  if (row === null) {
    return { kind: "refused", reason: "released" };
  }
  if (action === "remove") {
    host.objectCtx.storage.transactionSync(() => {
      sql.exec("DELETE FROM queued_message WHERE message_id = ?", messageId);
      sql.exec("DELETE FROM queued_message_effort WHERE message_id = ?", messageId);
      sql.exec("DELETE FROM check_skip_request WHERE message_id = ?", messageId);
    });
    broadcastQueue(host);
    return { kind: "ok" };
  }
  if (action === "edit") {
    sql.exec(
      "UPDATE queued_message SET text = ? WHERE message_id = ? AND released_at IS NULL",
      text as string,
      messageId,
    );
    broadcastQueue(host);
    return { kind: "ok" };
  }
  if (session.state !== "active") {
    return { kind: "refused", reason: "archived" };
  }
  // Creation queues the first run, so a session always has one to judge by.
  const runState = readRunState(sql, session.currentRunId as string) as RunState;
  const plan = planSendNow(runState);
  if (plan === "start") {
    // The same path a run's ending takes, for this one message.
    await host.dispatch({
      kind: "release_now",
      messageId,
      now: new Date().toISOString(),
      mintedRunId: crypto.randomUUID(),
      mintedCommandId: crypto.randomUUID(),
      mintedGrantId: crypto.randomUUID(),
    });
    // A refused start gives the message back (`startContinuation`).
    return readOpenRow(sql, messageId) === null
      ? { kind: "ok" }
      : { kind: "refused", reason: "refused" };
  }
  if (plan === "steer") {
    return steerNow(host, session, row, runState as RunState);
  }
  return { kind: "refused", reason: plan };
}

/**
 * A waiting message goes into the live run as the person's steer: the same
 * plan, question dismissal, and delivery a typed steer gets. It is marked
 * released in the same synchronous stretch as its commit, so a run ending
 * during the delivery below cannot also start a run from it.
 */
async function steerNow(
  host: SessionHost,
  session: SessionRow,
  row: HeldRow,
  state: RunState,
): Promise<QueueActionResult> {
  const sql = host.objectCtx.storage.sql;
  const runId = session.currentRunId as string;
  const now = new Date().toISOString();
  const command = {
    commandId: crypto.randomUUID(),
    sessionId: session.id,
    runId,
    issuedAt: now,
    issuedByUserId: row.issued_by_user_id,
    expected: { scope: "run", state },
    type: "run.follow_up",
    payload: {
      messageId: row.message_id,
      text: row.text,
      attachments: JSON.parse(row.attachments_json) as ArtifactRef[],
      delivery: "steer_current_run",
    },
  } as ProtocolCommand;
  const mintedRunId = crypto.randomUUID();
  const plan = host.planAndCommit(
    session,
    command,
    { kind: "admit" },
    now,
    mintedRunId,
    null,
    null,
    true,
  );
  if (plan.kind !== "accept") {
    return { kind: "refused", reason: "refused" };
  }
  sql.exec(
    "UPDATE queued_message SET released_at = ?, released_run_id = ? WHERE message_id = ? AND released_at IS NULL",
    now,
    runId,
    row.message_id,
  );
  broadcastQueue(host);
  host.objectCtx.waitUntil(host.drainOutboxNow());
  // A steer dismisses an open question; the waiting harness hears so first.
  const dismissed = plan.events.find((event) => event.type === "question.dismissed");
  if (dismissed !== undefined) {
    await host.deliverQuestionDecision(
      (dismissed as ProtocolEventOf<"question.dismissed">).payload.questionId,
      command.commandId,
      now,
    );
  }
  await host.dispatch({
    kind: "command_admitted",
    command,
    now,
    runId: chargedRunId(command, mintedRunId),
  });
  return { kind: "ok" };
}
