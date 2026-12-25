// Client sockets: the upgrade with its replay, and each command a client sends.

import type { ProtocolCommand, ProtocolEventOf } from "@oncue/protocol";
import { claimAttachments } from "../../attachments/store";
import { safeJsonParse } from "../../json";
import { commandAttachments, withAttachments } from "../attachment-access";
import { chargedRunId } from "../dispatch";
import { planCompute } from "../lifecycle";
import type { ModelChangeDecision } from "../model-change";
import { answerResumes } from "../questions";
import { DEFAULT_REPLAY_LIMITS, planReplay } from "../replay";
import { limitCents, raisedMessage } from "../spend";
import { requestBaseUpdate } from "./base-update";
import { cleanUpBranch } from "./cleanup";
import { queueFrameFor } from "./held-messages";
import type { SessionHost } from "./host";
import {
  decideRunModel,
  moveChangedRunToNewSandbox,
  placeChangedRun,
  supersedeRun,
  withModel,
} from "./model-change";
import { readPermissionCategory, settlePermissionAnswer } from "./permission-gate";
import { resumeRunWith } from "./resume";
import { dismissReviewItem } from "./review-feedback";
import { readSpendState } from "./spend-gate";
import {
  commandAlreadyProcessed,
  isTombstoned,
  readEventsAfter,
  readPolicy,
  readRunModel,
  readRunState,
} from "./store-session";
import { applyTerminalCommand, clientUserIdOf, terminalRefusal } from "./terminal";
import type { SessionRow } from "./types";
import { parseIncomingCommand } from "./wire";

export function handleClientUpgrade(host: SessionHost, url: URL, userId: string | null): Response {
  const session = host.readSession();
  // A deleted or deleting session is closed to every reader, whatever D1 says yet.
  if (
    userId === null ||
    session === null ||
    userId !== session.ownerUserId ||
    isTombstoned(host.objectCtx.storage.sql)
  ) {
    return refuseClientUpgrade();
  }
  const afterParam = url.searchParams.get("after");
  const parsedAfter = afterParam === null ? 0 : Number(afterParam);
  const after = Number.isNaN(parsedAfter) ? 0 : parsedAfter;
  const pair = new WebSocketPair();
  const server = pair[0];
  const client = pair[1];
  host.objectCtx.acceptWebSocket(server, ["client"]);
  server.serializeAttachment(userId);
  const rows = readEventsAfter(host.objectCtx.storage.sql, after);
  const frames = planReplay(rows, DEFAULT_REPLAY_LIMITS, after);
  for (const frame of frames) {
    server.send(frame.json);
  }
  // What waits for the next run lives outside the log, so each socket is told
  // it once here and again on every change.
  server.send(queueFrameFor(host.objectCtx.storage.sql));
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Accept then close, as `routes/ws.ts` does: a bare non-101 reaches the
 * browser as an opaque 1006. Reachable only if the Worker's check let a
 * mismatched or missing identity, or a session being deleted, through.
 */
function refuseClientUpgrade(): Response {
  const pair = new WebSocketPair();
  const server = pair[0];
  const client = pair[1];
  server.accept();
  server.close(4403, "forbidden");
  return new Response(null, { status: 101, webSocket: client });
}

export async function handleClientFrame(
  host: SessionHost,
  ws: WebSocket,
  raw: string,
): Promise<void> {
  const parsed = safeJsonParse<{ type?: unknown; command?: unknown }>(raw);
  if (!parsed.ok) {
    return;
  }
  if (parsed.value.type !== "command") {
    return;
  }
  const session = host.readSession();
  if (session === null) {
    return;
  }
  // A socket attached to a terminal keeps its user in an object attachment.
  const issuedByUserId = clientUserIdOf(ws);
  if (issuedByUserId === null) {
    return;
  }
  const incoming = parseIncomingCommand(parsed.value.command, session.id, issuedByUserId);
  if (incoming === null) {
    return;
  }
  const now = new Date().toISOString();
  const claim = await claimCommandAttachments(host, session, incoming, now);
  // A `run.start` naming another model than the session's latest run is a
  // model change (record 15): the object checks it and stores its own record
  // of the model, never the browser's.
  const modelChange: ModelChangeDecision =
    claim.command.type === "run.start"
      ? await decideRunModel(host, session, claim.command)
      : { kind: "same" };
  const command =
    claim.command.type === "run.start" && modelChange.kind === "changed"
      ? withModel(claim.command, modelChange.model)
      : claim.command;
  const mintedRunId = crypto.randomUUID();
  // The composer starts the next run over this socket, so a run.start is
  // admitted as `createSession` admits the first; other commands act on an
  // already admitted session.
  const admission =
    command.type === "run.start" ? await host.decideAdmissionNow() : { kind: "admit" as const };
  if (
    modelChange.kind === "changed" &&
    modelChange.supersedesRunId !== null &&
    // Only a start nothing else refuses ends the run it replaces, and never
    // a resend of a start already answered.
    !commandAlreadyProcessed(host.objectCtx.storage.sql, command.commandId) &&
    admission.kind === "admit" &&
    claim.refusal === null &&
    command.issuedByUserId === session.ownerUserId &&
    host.readSession()?.state === "active"
  ) {
    await supersedeRun(host, session, modelChange.supersedesRunId);
  }
  const plan = host.planAndCommit(
    session,
    command,
    admission,
    now,
    mintedRunId,
    null,
    null,
    await resumeConnectionActive(host, session, command),
    // A terminal that cannot open or close now is refused the way an
    // unclaimable attachment is: `command.rejected`, `unsupported`, in words.
    // So is a fix that cannot start now (records 14 and 16).
    command.type === "terminal.open" || command.type === "terminal.close"
      ? terminalRefusal(host, session, command)
      : command.type === "ci.fix" || command.type === "review.address"
        ? await host.fixRefusal(session, command)
        : command.type === "review.dismiss"
          ? dismissRefusal(host, command.payload.reviewItemId)
          : claim.refusal,
    modelChange.kind === "same" ? null : modelChange,
  );
  if (plan.kind !== "accept") {
    return;
  }
  // Drain now, as every other commit path does; otherwise a decision on a card
  // could sit unprojected while the session is quiet and "Needs you" would stay.
  host.objectCtx.waitUntil(host.drainOutboxNow());
  if (command.type === "terminal.open" || command.type === "terminal.close") {
    // Read again: the row above predates this handler's awaits.
    applyTerminalCommand(host, host.readSession() as SessionRow, command, now);
    return;
  }
  if (command.type === "policy.set") {
    // A `branchName` an older browser sends is ignored: OnCue names the branch
    // at its first push (record 07).
    // Handled entirely here: the bridge is told the policy, not the command.
    // Allowing the agent to push pushes nothing by itself (record 07).
    host.sendPolicyToBridge(session, readPolicy(host.objectCtx.storage.sql).policy);
    return;
  }
  if (command.type === "git.push") {
    // The Push button (record 07): the object decides, and says why when it does not push.
    await host.requestPush({
      source: "user",
      // The person's Yes to the agent's offer of a push and a draft pull request.
      openPullRequest: command.payload.openPullRequest === true,
      pushAnyway: command.payload.pushAnyway === true,
      agentRule: null,
    });
    return;
  }
  if (command.type === "git.update_from_base") {
    // The Update from base button (record 07): the object decides, the bridge merges.
    await requestBaseUpdate(host, host.readSession() as SessionRow);
    return;
  }
  if (command.type === "git.cleanup") {
    // The cleanup button (record 07): the object reads GitHub again and decides.
    await cleanUpBranch(host, host.readSession() as SessionRow);
    return;
  }
  if (command.type === "pull_request.open") {
    // The Create PR button (record 07).
    await host.maybeOpenPullRequest(host.readSession() as SessionRow, "open");
    return;
  }
  if (command.type === "approval.mode") {
    // The session's half committed with the event. The browser saves the
    // workspace's half through `/api/approval-settings`, whose answer is what
    // is in force, so the menu never shows a mode that is not.
    return;
  }
  if (command.type === "checks.set") {
    // The choice committed with its event; a publish reads it when it is decided.
    return;
  }
  if (command.type === "ci.fix" || command.type === "review.address") {
    // The object writes the instruction and starts the run (records 14 and 16).
    await host.startFixRun(command);
    return;
  }
  if (command.type === "review.dismiss") {
    dismissReviewItem(
      host,
      host.readSession() as SessionRow,
      command.payload.reviewItemId,
      command.issuedByUserId,
    );
    return;
  }
  if (command.type === "feedback.refresh") {
    // GitHub's CI is read again now, or once the least interval allows (records 07 and 14).
    await host.refreshFeedback();
    return;
  }
  if (command.type === "spend.raise") {
    // The raise committed with its event; the paused run resumes on a new
    // sandbox, told how far it may now spend. A raise while the pause's stop
    // is still under way was refused before it was planned.
    const state = readSpendState(host.objectCtx.storage.sql);
    await resumeRunWith(host, command.runId as string, {
      commandId: command.commandId,
      issuedAt: now,
      issuedByUserId: command.issuedByUserId,
      text: raisedMessage(limitCents(state)),
    });
    await host.rearm();
    return;
  }
  if (command.type === "question.resolve") {
    // Handled here: the bridge is told, or a stopped run resumes with the answers.
    await host.deliverQuestionDecision(command.payload.questionId, command.commandId, now);
    await host.rearm();
    return;
  }
  // A message sent while a question waited dismissed it; the waiting harness
  // hears so before the message reaches it.
  const dismissed = plan.events.find((event) => event.type === "question.dismissed");
  if (dismissed !== undefined) {
    await host.deliverQuestionDecision(
      (dismissed as ProtocolEventOf<"question.dismissed">).payload.questionId,
      command.commandId,
      now,
    );
  }
  if (command.type === "approval.resolve") {
    // Handled here too. For a secret, a denial is a word to the bridge and an
    // approval never is: the bridge learns of it only as a grant carrying the
    // value. A harness permission ask is answered by word either way, since
    // the harness's gate is cooperative (record 09). Read again because the
    // row above predates this handler's awaits.
    const current = host.readSession() as SessionRow;
    // A run parked on this card resumes with the answer as its message, and
    // an approved secret joins the names every later sandbox starts with.
    const answer = {
      decision: command.payload.decision,
      scope: command.payload.scope ?? "once",
      commandId: command.commandId,
    } as const;
    // Read after the commit, which moved a live run back to running. Clients
    // always expect `waiting_for_approval`, so the expectation cannot say.
    const parked = answerResumes(readRunState(host.objectCtx.storage.sql, command.runId as string));
    const category = readPermissionCategory(host.objectCtx.storage.sql, command.payload.approvalId);
    if (category !== null) {
      // A parked run's sandbox has no bridge left to tell; the workspace rule is still saved.
      await settlePermissionAnswer(
        host,
        current,
        {
          approvalId: command.payload.approvalId,
          category,
          decision: answer.decision,
          scope: answer.scope,
        },
        now,
      );
      await host.deliverApprovalDecision(command.payload.approvalId, answer, now, parked);
      await host.rearm();
      return;
    }
    if (await host.deliverApprovalDecision(command.payload.approvalId, answer, now, parked)) {
      await host.rearm();
      return;
    }
    if (command.payload.decision === "approved") {
      await host.requestApprovedSecret(current, command.payload.approvalId, now);
    } else {
      host.tellBridgeOfApproval(current, command.payload.approvalId, "denied");
    }
    await host.rearm();
    return;
  }
  if (modelChange.kind === "changed") {
    const current = host.readSession() as SessionRow;
    const place = placeChangedRun(host, current);
    if (place === "new_sandbox") {
      // The harness in this sandbox cannot take the model.
      await moveChangedRunToNewSandbox(host, current);
    }
    if (place !== "dispatch") {
      // The run waits for the stop, whose last step starts it on a new generation.
      return;
    }
  }
  if (await host.resumeFor(command, mintedRunId)) {
    return;
  }
  await host.dispatch({
    kind: "command_admitted",
    command,
    now,
    runId: chargedRunId(command, mintedRunId),
    // For the model grant a run on another model or effort than the
    // generation's needs before its start.
    ...(command.type === "run.start" ? { mintedGrantId: crypto.randomUUID() } : {}),
  });
  // The object's `run.cancelled` is the run's terminal event. Messages held
  // for the next run wait for the person after a Stop (record 10).
  if (command.type === "run.cancel") {
    host.sweepApprovals();
    host.sweepQuestions();
  }
}

/**
 * Whether a command that would start a new generation names a model
 * connection that is still active. Resuming on a broken key would spend a
 * sandbox's idle window of the user's Modal credit on a run the broker
 * refuses, so a `run.start` with no sandbox, or a Continue or a question's
 * answer that would resume a stopped run with none, is refused up front.
 * Other commands answer true without reading D1.
 */
async function resumeConnectionActive(
  host: SessionHost,
  session: SessionRow,
  command: ProtocolCommand,
): Promise<boolean> {
  const resumesRun =
    ((command.type === "run.follow_up" && command.payload.delivery === "steer_current_run") ||
      (command.type === "question.resolve" && command.payload.action === "answer") ||
      command.type === "approval.resolve") &&
    answerResumes(readRunState(host.objectCtx.storage.sql, command.runId as string));
  if (
    (command.type !== "run.start" && !resumesRun) ||
    planCompute(host.lifecycleView(session, Date.now())).kind === "attached"
  ) {
    return true;
  }
  const connectionId =
    command.type === "run.start"
      ? command.payload.model.modelConnectionId
      : readRunModel(host.objectCtx.storage.sql, command.runId as string).modelConnectionId;
  const row = await host.objectEnv.DB.prepare(
    "SELECT status FROM model_connection WHERE connection_id = ? AND workspace_id = ?",
  )
    .bind(connectionId, session.workspaceId)
    .first<{ status: string }>();
  return row !== null && row.status === "active";
}

/**
 * Claims the message's uploads for this session in D1 and puts them in the
 * command in the control plane's words, before planning. A non-owner claims
 * nothing (refused as `not_owner` anyway), and a command with no attachment
 * reads no D1. A refusal goes to the planner as `command.rejected`.
 */
async function claimCommandAttachments(
  host: SessionHost,
  session: SessionRow,
  command: ProtocolCommand,
  now: string,
): Promise<{ readonly command: ProtocolCommand; readonly refusal: string | null }> {
  const named = commandAttachments(command);
  if (named.length === 0 || command.issuedByUserId !== session.ownerUserId) {
    return { command, refusal: null };
  }
  const claimed = await claimAttachments(host.objectEnv.DB, {
    workspaceId: session.workspaceId,
    sessionId: session.id,
    attachmentIds: named.map((ref) => ref.artifactId),
    now,
  });
  return claimed.kind === "claimed"
    ? { command: withAttachments(command, claimed.refs), refusal: null }
    : { command, refusal: claimed.detail };
}

/** Record 16: an item may be dismissed while it is new or waiting; null when it can be. */
function dismissRefusal(host: SessionHost, reviewItemId: string): string | null {
  const row = host.objectCtx.storage.sql
    .exec<{ action_state: string }>(
      "SELECT action_state FROM review_feedback_item WHERE item_key = ?",
      reviewItemId,
    )
    .toArray()[0];
  if (row === undefined) {
    return "that review item is not this session's";
  }
  return row.action_state === "unreviewed" || row.action_state === "needs_clarification"
    ? null
    : "that review item is being addressed, addressed, or already dismissed";
}
