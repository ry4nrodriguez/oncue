// The approval gate (records 04 and 09): judging, admitting, and refusing a
// sandbox's request for a secret; ending a card with its run, or when the
// bridge withdraws it; telling a reconnected bridge what became of its card;
// and resuming a run whose card was answered after its sandbox stopped. The
// harness's own permission asks share its one-at-a-time guard and are judged
// in `permission-gate.ts`.

import { type ApprovalOutcome, buildApprovalFrame } from "@oncue/bridge";
import {
  type ApprovalScope,
  buildEvent,
  type CommittedEvent,
  type PayloadOf,
  type PermissionCategory,
  type ProtocolEventOf,
  type RunState,
} from "@oncue/protocol";
import { log } from "../../log";
import type { ExpiryEffect } from "../../policy/tiers";
import { developmentSecretIsSaved, repositoryConnectionIdFor } from "../../secrets/store";
import {
  type ApprovalSweepCause,
  approvalEnding,
  parkedAnswerMessage,
  resentOutcome,
  withdrawalTaken,
} from "../approval-waits";
import {
  cardFor,
  isCountedRefusal,
  judgeClaim,
  judgeRequest,
  type RequestRefusal,
  settleSavedCheck,
} from "../approvals";
import { MAX_APPROVAL_REFUSALS, MAX_SESSION_APPROVAL_REFUSALS } from "./constants";
import type { SessionHost } from "./host";
import {
  admitPermissionAsk,
  bridgeHorizon,
  isPermissionAsk,
  readPermissionCategory,
} from "./permission-gate";
import { resumeRunWith } from "./resume";
import { insertEventRow, readNextSessionSequence } from "./store-session";
import type { SessionRow } from "./types";

/**
 * The approval gate's reads, cheapest first, each by a key or the partial
 * index on open approvals, never the event log. The one read that leaves the
 * object (whether a value is saved) runs only for a request that passed the rest.
 */
async function judgeApproval(
  host: SessionHost,
  session: SessionRow,
  event: CommittedEvent & ProtocolEventOf<"approval.requested">,
): Promise<
  | { readonly kind: "admit"; readonly name: string }
  | { readonly kind: "refuse"; readonly reason: RequestRefusal }
> {
  // Pure checks first, then two one-row reads that refuse common repeats.
  const claimed = judgeClaim(event.payload);
  if (claimed?.kind === "refuse") {
    return claimed;
  }
  const sql = host.objectCtx.storage.sql;
  const runId = session.currentRunId;
  const open = sql
    .exec<{ found: number }>(
      "SELECT EXISTS(SELECT 1 FROM approval WHERE state = 'requested') AS found",
    )
    .one();
  if (open.found === 1) {
    return { kind: "refuse", reason: "approval_open" };
  }
  const run = sql
    .exec<{ state: string | null }>("SELECT (SELECT state FROM run WHERE id = ?1) AS state", runId)
    .one();
  if (event.runId !== runId || run.state !== "running") {
    return { kind: "refuse", reason: "run_not_running" };
  }
  const counted = sql
    .exec<{ admitted: number }>("SELECT admitted FROM run_approval_count WHERE run_id = ?", runId)
    .toArray()[0];
  const pinned = sql
    .exec<{ name: string; kind: string; selected: number; supplied_generation: number | null }>(
      "SELECT name, kind, selected, supplied_generation FROM session_secret",
    )
    .toArray();
  const denied = sql
    .exec<{ secret_name: string }>(
      "SELECT r.secret_name FROM approval a JOIN approval_request r ON r.approval_id = a.id WHERE a.run_id = ? AND a.state = 'rejected'",
      runId,
    )
    .toArray();
  const judgement = judgeRequest(
    {
      runRunning: event.runId === runId && run.state === "running",
      openApprovalExists: open.found === 1,
      admittedThisRun: counted === undefined ? 0 : counted.admitted,
      declaredOptional: pinned.filter((row) => row.kind === "optional").map((row) => row.name),
      suppliedThisGeneration: pinned
        .filter((row) => row.supplied_generation === session.sandboxGeneration)
        .map((row) => row.name),
      deniedThisRun: denied.map((row) => row.secret_name),
    },
    event.payload,
  );
  if (judgement.kind === "refuse") {
    return judgement;
  }
  const repository = sql
    .exec<{ repository_id: number }>("SELECT repository_id FROM session_repository LIMIT 1")
    .toArray()[0];
  const connectionId =
    repository === undefined
      ? null
      : await repositoryConnectionIdFor(
          host.objectEnv.DB,
          session.workspaceId,
          repository.repository_id,
        );
  const saved =
    connectionId !== null &&
    (await developmentSecretIsSaved(
      host.objectEnv.DB,
      { workspaceId: session.workspaceId, repositoryConnectionId: connectionId },
      judgement.name,
    ));
  return settleSavedCheck(judgement.name, saved);
}

/**
 * Records 04 and 09. The sandbox is trusted for one fact: a tool call waits
 * for the named secret. The object mints the id, sets the expiry by its own
 * clock, and writes every field the card shows, so a click approves only what
 * the card said. The run row moves with the event in one transaction. A refused
 * request is never stored; either way the bridge learns its request's fate by
 * its own reference, so the waiting call ends.
 */
export async function admitApproval(
  host: SessionHost,
  ws: WebSocket,
  session: SessionRow,
  event: CommittedEvent & ProtocolEventOf<"approval.requested">,
): Promise<void> {
  const sandboxRef = event.payload.approvalId;
  // The judgement awaits D1, which opens the input gate: a burst would each
  // read "no approval open" and each be admitted. One judgement at a time; a
  // frame meanwhile gets the uncounted refusal an open approval gets.
  if (host.approvalJudging) {
    host.sendApprovalFrame(session, sandboxRef, "refused", null);
    refuseApproval(host, ws, session, "approval_open");
    return;
  }
  host.approvalJudging = true;
  try {
    await admitApprovalJudged(host, ws, session, event);
  } finally {
    host.approvalJudging = false;
  }
}

async function admitApprovalJudged(
  host: SessionHost,
  ws: WebSocket,
  session: SessionRow,
  event: CommittedEvent & ProtocolEventOf<"approval.requested">,
): Promise<void> {
  if (isPermissionAsk(event)) {
    await admitPermissionAsk(host, ws, session, event);
    return;
  }
  const sandboxRef = event.payload.approvalId;
  const judgement = await judgeApproval(host, session, event);
  if (judgement.kind === "refuse") {
    host.sendApprovalFrame(session, sandboxRef, "refused", null);
    refuseApproval(host, ws, session, judgement.reason);
    return;
  }
  const now = new Date().toISOString();
  const approvalId = crypto.randomUUID() as typeof event.payload.approvalId;
  const card = cardFor({ name: judgement.name });
  const runId = session.currentRunId as string;
  // The judgement awaited D1, and the bridge's next frame can commit meanwhile
  // under the session sequence ingest gave this one, failing the UNIQUE index.
  // The sequence is taken now, after every await, inside the transaction.
  let recorded: CommittedEvent & ProtocolEventOf<"approval.requested"> = event;
  let admitted = false;
  host.objectCtx.storage.transactionSync(() => {
    // The run can have ended during the awaits; reread where nothing interleaves.
    const still = host.objectCtx.storage.sql
      .exec<{ running: number }>(
        "SELECT (SELECT state FROM run WHERE id = ?) = 'running' AND NOT EXISTS(SELECT 1 FROM approval WHERE state = 'requested') AS running",
        runId,
      )
      .one();
    if (still.running !== 1) {
      return;
    }
    admitted = true;
    recorded = {
      ...event,
      sessionSequence: readNextSessionSequence(host.objectCtx.storage.sql),
      committedAt: now,
      payload: { ...card, approvalId, toolCallId: event.payload.toolCallId },
    };
    insertEventRow(host.objectCtx.storage.sql, recorded, JSON.stringify(recorded));
    host.objectCtx.storage.sql.exec(
      "INSERT INTO approval (id, run_id, state, title, intended_action, category, risk, resource, requested_scope, tool_call_id, requested_generation, requested_at, expires_at) VALUES (?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      approvalId,
      runId,
      card.title,
      card.intendedAction,
      card.category,
      card.risk,
      card.resource,
      card.requestedScope,
      event.payload.toolCallId,
      session.sandboxGeneration,
      now,
      card.expiresAt,
    );
    host.objectCtx.storage.sql.exec(
      "INSERT INTO approval_request (approval_id, sandbox_ref, secret_name, delivered_generation) VALUES (?, ?, ?, NULL)",
      approvalId,
      sandboxRef,
      judgement.name,
    );
    host.objectCtx.storage.sql.exec(
      "INSERT INTO run_approval_count (run_id, admitted) VALUES (?,1) ON CONFLICT (run_id) DO UPDATE SET admitted = admitted + 1",
      runId,
    );
    host.objectCtx.storage.sql.exec(
      "UPDATE run SET state = 'waiting_for_approval' WHERE id = ? AND state = 'running'",
      runId,
    );
    host.enqueueOutboxSnapshot(session, now);
  });
  if (!admitted) {
    // Uncounted, like an open approval: the sandbox did nothing wrong.
    host.sendApprovalFrame(session, sandboxRef, "refused", null);
    return;
  }
  host.broadcastToClients(JSON.stringify(recorded));
  host.objectCtx.waitUntil(host.drainOutboxNow());
  host.sendApprovalFrame(session, sandboxRef, "pending", bridgeHorizon());
  await host.rearm();
}

/** Counted per socket and per session; an honest repeat is neither counted nor logged. */
function refuseApproval(
  host: SessionHost,
  ws: WebSocket,
  session: SessionRow,
  reason: RequestRefusal,
): void {
  if (!isCountedRefusal(reason)) {
    return;
  }
  log({
    timestamp: new Date().toISOString(),
    severity: "warn",
    service: "session-object",
    release: host.objectEnv.ONCUE_RELEASE,
    environment: host.objectEnv.ONCUE_ENV,
    operation: "session.ingest",
    result: "refused",
    errorCategory: `approval_request_${reason}`,
    sandboxGeneration: String(session.sandboxGeneration),
    sessionId: session.id,
  });
  const sessionRefused = host.objectCtx.storage.sql
    .exec<{ refused: number }>(
      "INSERT INTO approval_refusal_count (generation, refused) VALUES (?, 1) ON CONFLICT (generation) DO UPDATE SET refused = refused + 1 RETURNING refused",
      session.sandboxGeneration,
    )
    .one().refused;
  const refused = (host.approvalRefusals.get(ws) ?? 0) + 1;
  host.approvalRefusals.set(ws, refused);
  if (refused > MAX_APPROVAL_REFUSALS || sessionRefused > MAX_SESSION_APPROVAL_REFUSALS) {
    ws.close(4001, "approval request refused");
  }
}

export function sendApprovalFrame(
  host: SessionHost,
  session: SessionRow,
  sandboxRef: string,
  outcome: ApprovalOutcome,
  expiresAt: string | null,
): void {
  const bridge = host.currentBridge(session);
  if (bridge === null) {
    return;
  }
  bridge.ws.send(
    JSON.stringify(
      buildApprovalFrame(
        { sessionId: session.id, generation: session.sandboxGeneration },
        sandboxRef,
        outcome,
        expiresAt,
      ),
    ),
  );
}

/** Tells the bridge what became of the request behind an approval, when it asked under this generation. */
export function tellBridgeOfApproval(
  host: SessionHost,
  session: SessionRow,
  approvalId: string,
  outcome: ApprovalOutcome,
): void {
  const row = host.objectCtx.storage.sql
    .exec<{ sandbox_ref: string; requested_generation: number }>(
      "SELECT COALESCE(r.sandbox_ref, p.sandbox_ref) AS sandbox_ref, a.requested_generation FROM approval a LEFT JOIN approval_request r ON r.approval_id = a.id LEFT JOIN permission_request p ON p.approval_id = a.id WHERE a.id = ? AND COALESCE(r.sandbox_ref, p.sandbox_ref) IS NOT NULL",
      approvalId,
    )
    .toArray()[0];
  if (row !== undefined && row.requested_generation === session.sandboxGeneration) {
    host.sendApprovalFrame(session, row.sandbox_ref, outcome, null);
  }
}

type OpenCardRow = {
  readonly id: string;
  readonly run_id: string;
  readonly requested_generation: number;
  readonly run_state: RunState | null;
};

/**
 * Silence is not approval, and it is not denial either: a card waits as long
 * as it takes. One read of the partial index on open cards. A card ends only
 * with its run (`approvalEnding`): a run that ended, that the bridge paused,
 * that the replacement restarts elsewhere, or that moved on without an
 * answer. A run the idle stop paused, or whose sandbox was lost, keeps its
 * card, and the answer resumes it. Each end is a guarded update, so a click
 * that won the race is left alone. Called from the stop and loss sequences'
 * revoke step and from anything that can end or move a run, in the same
 * handler, so nothing waits on the alarm. A run's one-time allowances go once
 * it has ended.
 */
export function sweepApprovals(host: SessionHost, cause: ApprovalSweepCause | null = null): void {
  // Every caller has just read the session's row.
  const session = host.readSession() as SessionRow;
  const sql = host.objectCtx.storage.sql;
  const open = sql
    .exec<OpenCardRow>(
      "SELECT a.id, a.run_id, a.requested_generation, (SELECT state FROM run WHERE id = a.run_id) AS run_state FROM approval a WHERE a.state = 'requested' ORDER BY a.expires_at",
    )
    .toArray();
  for (const row of open) {
    const effect = approvalEnding(
      {
        runState: row.run_state,
        currentGeneration: row.requested_generation === session.sandboxGeneration,
      },
      cause,
    );
    if (effect !== null) {
      closeApproval(host, session, row.id, row.run_id, effect);
    }
  }
  // Keyed by run per row, and the table holds at most a few rows from clicks.
  sql.exec(
    "DELETE FROM approval_allowance WHERE (SELECT outcome FROM run WHERE id = approval_allowance.run_id) IS NOT NULL",
  );
}

/**
 * Ends one open card. `tool_denied` lets the run go on (the harness's call
 * ended without an answer); any other effect leaves the run where it is.
 */
function closeApproval(
  host: SessionHost,
  session: SessionRow,
  approvalId: string,
  runId: string,
  effect: ExpiryEffect,
): void {
  const now = new Date().toISOString();
  const expired = buildEvent("approval.expired", {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: {
      approvalId: approvalId as PayloadOf<"approval.expired">["approvalId"],
      effect,
    },
  });
  host.commitControlEvents(session, [expired], now, () => {
    host.objectCtx.storage.sql.exec(
      "UPDATE approval SET state = 'expired', expired_effect = ? WHERE id = ? AND state = 'requested'",
      effect,
      approvalId,
    );
    if (effect === "tool_denied") {
      host.objectCtx.storage.sql.exec(
        "UPDATE run SET state = 'running' WHERE id = ? AND state = 'waiting_for_approval'",
        runId,
      );
    }
  });
  host.tellBridgeOfApproval(session, approvalId, "expired");
}

/**
 * The harness ended the held call behind a card itself (an abort, or an
 * answer from inside the sandbox), and the bridge says so by its own
 * reference. With no deadline the card would otherwise block every later
 * one, so it ends as `tool_denied` and the run goes on. A bridge keeps the
 * card's place until it hears the card closed, so a reference that names no
 * open card is answered with what became of the generation's newest card,
 * which a bridge drops when it holds no such card. Two indexed reads at most.
 */
export function withdrawApproval(host: SessionHost, session: SessionRow, sandboxRef: string): void {
  const row = host.objectCtx.storage.sql
    .exec<OpenCardRow>(
      `SELECT a.id, a.run_id, a.requested_generation, (SELECT state FROM run WHERE id = a.run_id) AS run_state
         FROM approval a
         LEFT JOIN approval_request r ON r.approval_id = a.id
         LEFT JOIN permission_request p ON p.approval_id = a.id
         WHERE a.state = 'requested' AND COALESCE(r.sandbox_ref, p.sandbox_ref) = ?
         LIMIT 1`,
      sandboxRef,
    )
    .toArray()[0];
  if (row === undefined) {
    resendApprovalDecision(host, session);
    return;
  }
  if (
    !withdrawalTaken({
      cardOpen: true,
      currentGeneration: row.requested_generation === session.sandboxGeneration,
      runState: row.run_state,
    })
  ) {
    return;
  }
  closeApproval(host, session, row.id, row.run_id, "tool_denied");
}

type DecidedCardRow = {
  readonly id: string;
  readonly state: "requested" | "approved" | "rejected" | "expired";
  readonly sandbox_ref: string | null;
  readonly secret_name: string | null;
};

/**
 * A bridge that reconnects may have missed the frame that answered its card,
 * so the newest card of its generation is told again once it is settled, as
 * a question's answer is (`resentOutcome`). One indexed read per connect,
 * never per frame. A bridge drops a frame for a card it no longer holds.
 */
export function resendApprovalDecision(host: SessionHost, session: SessionRow): void {
  const row = host.objectCtx.storage.sql
    .exec<DecidedCardRow>(
      `SELECT a.id, a.state, COALESCE(r.sandbox_ref, p.sandbox_ref) AS sandbox_ref, r.secret_name
         FROM approval a
         LEFT JOIN approval_request r ON r.approval_id = a.id
         LEFT JOIN permission_request p ON p.approval_id = a.id
         WHERE a.requested_generation = ?
         ORDER BY a.rowid DESC LIMIT 1`,
      session.sandboxGeneration,
    )
    .toArray()[0];
  if (row === undefined || row.sandbox_ref === null) {
    return;
  }
  const outcome = resentOutcome({ state: row.state, secret: row.secret_name !== null });
  if (outcome !== null) {
    host.sendApprovalFrame(session, row.sandbox_ref, outcome, null);
  }
}

type AnsweredCardRow = {
  readonly run_id: string;
  readonly title: string;
  readonly resource: string;
  readonly state: string;
  readonly secret_name: string | null;
  readonly key_category: string | null;
  readonly resource_key: string | null;
  readonly tool_kind: string | null;
};

/**
 * After the person answered a card: a harness still holding the call in this
 * generation is told, as before. An answer to a run whose sandbox stopped
 * resumes it on a new one with OnCue's message saying what was decided. An
 * allowed ask leaves the run a one-time allowance, so the redo passes without
 * a card; an approved secret joins the names every later sandbox receives.
 * Returns whether the run was resumed. Two keyed reads.
 */
export async function deliverApprovalDecision(
  host: SessionHost,
  approvalId: string,
  answer: {
    readonly decision: "approved" | "rejected";
    readonly scope: ApprovalScope;
    readonly commandId: string;
  },
  now: string,
  /** The run was paused or interrupted when the answer was taken. */
  parked: boolean,
): Promise<boolean> {
  const sql = host.objectCtx.storage.sql;
  if (!parked) {
    // A live run's harness takes the answer itself. An approved secret still
    // joins the names every later sandbox of the session starts with.
    if (answer.decision === "approved") {
      sql.exec(
        "UPDATE session_secret SET selected = 1 WHERE name = (SELECT secret_name FROM approval_request WHERE approval_id = ?)",
        approvalId,
      );
    }
    return false;
  }
  const row = sql
    .exec<AnsweredCardRow>(
      `SELECT a.run_id, a.title, a.resource, a.state, r.secret_name,
              k.category AS key_category, k.resource_key, k.tool_kind
         FROM approval a
         LEFT JOIN approval_request r ON r.approval_id = a.id
         LEFT JOIN permission_ask_key k ON k.approval_id = a.id
         WHERE a.id = ?`,
      approvalId,
    )
    .toArray()[0] as AnsweredCardRow;
  const approved = answer.decision === "approved";
  if (approved && row.secret_name !== null) {
    // Every later sandbox of the session starts with it, as with one ticked at launch.
    sql.exec("UPDATE session_secret SET selected = 1 WHERE name = ?", row.secret_name);
  }
  if (approved && row.resource_key !== null) {
    sql.exec(
      "INSERT OR REPLACE INTO approval_allowance (run_id, category, resource_key, tool_kind, approval_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      row.run_id,
      row.key_category,
      row.resource_key,
      row.tool_kind,
      approvalId,
      now,
    );
  }
  const session = host.readSession() as SessionRow;
  const category: PermissionCategory | null = readPermissionCategory(sql, approvalId);
  return resumeRunWith(host, row.run_id, {
    commandId: answer.commandId,
    issuedAt: now,
    issuedByUserId: session.ownerUserId,
    text: parkedAnswerMessage({
      kind: row.secret_name === null ? "permission" : "secret",
      category,
      title: row.title,
      resource: row.resource,
      decision: answer.decision,
      scope: answer.scope,
    }),
  });
}
