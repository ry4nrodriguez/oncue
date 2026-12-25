// Pushes (records 07 and 14): the object's checkpoints, the user's Push
// button, the agent's `git_push` ask at a run's end, checks before a push, and
// a push's end.

import type { DeliverableCommand } from "@oncue/bridge";
import { buildEvent, type CommittedEvent, isTerminal, type ProtocolEventOf } from "@oncue/protocol";
import {
  agentMayAsk,
  agentMayOpenPullRequest,
  agentPushRule,
  allowsCheckpointPush,
  decidePush,
  type PushRefusal,
  type RunGitAllowance,
} from "../../policy/git-policy";
import { PUSH_GRANT_TIMEOUT_MS } from "../dispatch";
import type { StopSignal } from "../lifecycle";
import { LIVE_RUN_STATES } from "../pr-description";
import { coverFor } from "../publish-cover";
import { renameAfterRun } from "./branch-rename";
import { hasUnpushedCheckpoint, messageFor, pushSavedCheckpoint } from "./checkpoint-push";
import { startChecksBeforePublish, wantsChecksBeforePublish } from "./checks";
import { readExistingBranch } from "./existing-branch";
import type { SessionHost } from "./host";
import {
  checkpointRefOf,
  readDurableHeadSha,
  readRepositoryBase,
  readRunsForCover,
  settlePublish,
} from "./store-git";
import { insertEventRow, readPolicy, readRunState } from "./store-session";
import type { RepositoryBase, SessionRow } from "./types";

/**
 * Record 11: the object issues `checkpoint.create` with a push grant naming
 * the session branch. A checkpoint is the object's durability push, so the Git
 * policy withholds the grant only under `push: "never"`; `manual` still pushes.
 */
export async function issueCheckpoint(
  host: SessionHost,
  session: SessionRow,
  reason: "idle" | "lifetime_ceiling",
): Promise<StopSignal> {
  const issued = await sendCheckpoint(
    host,
    session,
    reason,
    allowsCheckpointPush(readPolicy(host.objectCtx.storage.sql).policy)
      ? crypto.randomUUID()
      : null,
  );
  return { kind: issued ? "checkpoint_issued" : "checkpoint_unavailable" };
}

/**
 * `checkpoint.create`, preceded by the push grant when `pushGrantId` is set.
 * A stop's checkpoint and the user's publish share this path; only the reason
 * and who allowed the push differ.
 */
async function sendCheckpoint(
  host: SessionHost,
  session: SessionRow,
  reason: "idle" | "lifetime_ceiling" | "user_requested",
  pushGrantId: string | null,
): Promise<boolean> {
  if (host.currentBridge(session) === null) {
    return false;
  }
  const repository = readRepositoryBase(host.objectCtx.storage.sql) as RepositoryBase;
  // The object's own checkpoint goes to the session's hidden ref and needs no
  // branch (record 07). A publish's branch was named by `requestPush` before
  // it got here. A branch the user chose to work on is asked about again when
  // the grant is minted (`bridge-dispatch.ts`), so a redelivered grant is too.
  const durability = reason !== "user_requested";
  const grantId = pushGrantId;
  const now = new Date().toISOString();
  const command = {
    commandId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    issuedAt: now,
    issuedByUserId: session.ownerUserId,
    expected: { scope: "session", state: session.state },
    type: "checkpoint.create",
    payload: { reason },
  } as unknown as DeliverableCommand;
  const plan = host.planAndCommit(
    session,
    command,
    { kind: "admit" },
    now,
    crypto.randomUUID(),
    null,
    null,
    true,
  );
  if (plan.kind !== "accept") {
    return false;
  }
  await host.dispatch({
    kind: "checkpoint_requested",
    command,
    now,
    // Under `push: "never"` a stop sends no grant, and the bridge saves the
    // work as a patch bundle instead (record 07).
    push:
      grantId === null
        ? null
        : {
            grantId,
            parentSha: readDurableHeadSha(host.objectCtx.storage.sql, repository.baseSha),
            checkpointRef: durability ? checkpointRefOf(session.id) : null,
            // A resumed generation's bridge knows only its own runs, so the
            // object names a publish's commit (record 07).
            subject: durability ? null : messageFor(host.objectCtx.storage.sql, session),
          },
  });
  return true;
}

/** A push whose checkpoint kept the work as a local commit or a bundle, with no push result. */
export const PUSH_NOT_LANDED_MESSAGE =
  "OnCue did not push: GitHub did not take the push. The work is kept; try Push again.";

/** The sentence the timeline shows for each push the object did not do (record 07). */
export const PUSH_REFUSAL_MESSAGE: Readonly<Record<PushRefusal, string>> = {
  no_repository: "OnCue did not push: this session has no repository.",
  pushing_off:
    "OnCue did not push: pushing is off for this session. Turn it on in the session's Git settings first.",
  not_allowed:
    "OnCue did not push: the agent asked to, but neither the session's setting nor your message let it. Press Push to push the branch.",
  nothing_to_push: "OnCue did not push: there is nothing new to push.",
  run_running: "OnCue did not push: a run is still working. Push once it ends.",
  stopping:
    "OnCue did not push: the sandbox is stopping. Send a message to start it again, then push.",
  no_sandbox: "OnCue did not push: the sandbox has stopped. Send a message to start it, then push.",
  push_in_progress: "OnCue did not push: a push is already under way.",
  checks_failed:
    "OnCue did not push: its checks found a new failure in this code. Fix it, or choose Push anyway.",
  checks_held:
    "OnCue did not push: it cannot tell what checked this code yet. Choose Push anyway to push it as it is.",
};

/** One `git.action.refused`, with its sentence. Committed from a click or a run's end, never per frame. */
type PushRefusalId = NonNullable<ProtocolEventOf<"git.action.refused">["payload"]["pushId"]>;

export function commitGitRefusal(
  host: SessionHost,
  session: SessionRow,
  action: ProtocolEventOf<"git.action.refused">["payload"]["action"],
  source: "user" | "agent",
  reason: ProtocolEventOf<"git.action.refused">["payload"]["reason"],
  message: string,
  pushId?: string,
): void {
  const now = new Date().toISOString();
  const refused = buildEvent("git.action.refused", {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: {
      action,
      source,
      reason,
      message,
      ...(pushId === undefined ? {} : { pushId: pushId as PushRefusalId }),
    },
  });
  host.commitControlEvents(session, [refused], now, () => undefined);
}

export interface PushRequest {
  readonly source: "user" | "agent";
  /** Open the draft pull request once the push lands. */
  readonly openPullRequest: boolean;
  /** The user's Push anyway on failed or held checks. */
  readonly pushAnyway: boolean;
  /** For the agent: which allowance let it; null when none did. */
  readonly agentRule: "session_allowance" | "message_allowance" | null;
}

/**
 * Record 07: push the session's branch, for the Push button or the agent's
 * `git_push`. The object decides everything (`decidePush`); the ref is the
 * session branch named by the grant, and the model chooses nothing. Code no
 * checks run describes goes first through a checks run when the user asked
 * for that (record 14), and this is asked again when that run ends.
 */
export async function requestPush(host: SessionHost, request: PushRequest): Promise<void> {
  const session = host.readSession() as SessionRow;
  const sql = host.objectCtx.storage.sql;
  // The create path mints the session's first run with the session, so a
  // command never finds it without one.
  const runId = session.currentRunId as string;
  const policy = readPolicy(sql).policy;
  const repository = readRepositoryBase(sql);
  const runState = readRunState(sql, runId);
  const bridgeAttached = host.currentBridge(session) !== null;
  const facts = sql
    .exec<{ open: number; pushed: number }>(
      `SELECT EXISTS(SELECT 1 FROM git_push WHERE state = 'requested' AND requested_at > ?2) AS open,
                    (EXISTS(SELECT 1 FROM git_push WHERE run_id = ?1 AND state IN ('pushed', 'nothing_to_push'))
                      OR EXISTS(SELECT 1 FROM publish WHERE run_id = ?1 AND state IN ('pushed', 'nothing_to_push'))) AS pushed`,
      runId,
      // A push whose bridge went away never reports; past
      // `PUSH_GRANT_TIMEOUT_MS` its grant is dead and it no longer blocks the next.
      new Date(Date.now() - PUSH_GRANT_TIMEOUT_MS).toISOString(),
    )
    .one();
  const runOpen = runState !== null && !isTerminal("run", runState);
  const cover =
    runOpen || repository === null
      ? ({ kind: "held" } as const)
      : coverFor(readRunsForCover(sql, runId));
  const decision = decidePush({
    source: request.source,
    hasRepository: repository !== null,
    policy,
    agentRule: request.agentRule,
    runId,
    runOpen,
    stopping: host.lifecycleView(session, Date.now()).stop !== null,
    bridgeAttached,
    savedOffBranch: !bridgeAttached && hasUnpushedCheckpoint(sql),
    pushOpen: facts.open === 1,
    alreadyPushed: facts.pushed === 1,
    cover: cover.kind,
    checksFirst: wantsChecksBeforePublish(sql),
    pushAnyway: request.pushAnyway,
  });
  if (decision.kind === "refuse") {
    commitGitRefusal(
      host,
      session,
      "push",
      request.source,
      decision.reason,
      PUSH_REFUSAL_MESSAGE[decision.reason],
    );
    return;
  }
  if (decision.kind === "checks_first") {
    await startChecksBeforePublish(host, session, runId);
    // A checks run the operator's "stop new runs" held back never ends, so
    // nothing waits on it.
    const checksRunId = (host.readSession() as SessionRow).currentRunId;
    if (checksRunId !== runId) {
      sql.exec(
        `INSERT OR REPLACE INTO pending_push (id, source, open_pull_request, agent_rule, checks_run_id)
         VALUES (1, ?, ?, ?, ?)`,
        request.source,
        request.openPullRequest ? 1 : 0,
        request.agentRule,
        checksRunId,
      );
    }
    return;
  }
  if (host.branchRenaming !== null) {
    // A push never races a rename to the old name: it waits and reads the new one.
    await host.branchRenaming;
  }
  // Read again, since a rename may have moved it. The row is there: no
  // repository was refused above, and the row is never deleted.
  const branch = await host.nameTaskBranch(session, readRepositoryBase(sql) as RepositoryBase);
  if (branch === null) {
    return;
  }
  const pushId = crypto.randomUUID();
  const now = new Date().toISOString();
  const requested = buildEvent("git.push.requested", {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId: runId as string,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: {
      pushId,
      branch,
      headSha: null,
      commitCount: 1,
      policy: { policyVersion: policy.version, rule: decision.rule, approvalId: null },
    },
  });
  host.commitControlEvents(session, [requested], now, () => {
    sql.exec(
      `INSERT INTO git_push (push_id, run_id, source, open_pull_request, state, head_sha, requested_at)
         VALUES (?,?,?,?,'requested',NULL,?)`,
      pushId,
      runId,
      request.source,
      request.openPullRequest ? 1 : 0,
      now,
    );
  });
  if (decision.via === "control_plane") {
    await pushSavedCheckpoint(host, session, pushId, branch, runId);
    return;
  }
  await sendCheckpoint(host, session, "user_requested", pushId);
}

/** Most `git_push` asks one run may make; the rest are not stored. */
export const MAX_PUSH_ASKS_PER_RUN = 5;

/**
 * Called when a run ends, never per frame: a push waiting on the checks run
 * the user asked for goes ahead or is refused now; otherwise the agent's
 * `git_push` ask for the run that ended is honoured if its allowance holds.
 * Two keyed reads when there is nothing to do.
 */
export async function afterRunEnded(host: SessionHost, endedRunId: string): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  // First, so a push the same run asked for goes to the name the person chose.
  await renameAfterRun(host, endedRunId);
  const pending = sql
    .exec<{
      source: "user" | "agent";
      open_pull_request: number;
      agent_rule: PushRequest["agentRule"];
    }>(
      "SELECT source, open_pull_request, agent_rule FROM pending_push WHERE checks_run_id = ?",
      endedRunId,
    )
    .toArray()[0];
  if (pending !== undefined) {
    sql.exec("DELETE FROM pending_push WHERE id = 1");
    await requestPush(host, {
      source: pending.source,
      openPullRequest: pending.open_pull_request === 1,
      pushAnyway: false,
      agentRule: pending.agent_rule,
    });
    return;
  }
  // A Fix CI or Address feedback round's own row comes with the ask its
  // start wrote, in the same statement, so a run that is no round reads no
  // more than before.
  const ask = sql
    .exec<{ open_pull_request: number; round_kind: string | null; round_items: string | null }>(
      `SELECT a.open_pull_request AS open_pull_request, f.kind AS round_kind,
              f.review_item_ids AS round_items
         FROM run_push_ask AS a LEFT JOIN feedback_round AS f ON f.run_id = a.run_id
        WHERE a.run_id = ?`,
      endedRunId,
    )
    .toArray()[0];
  if (ask === undefined) {
    return;
  }
  const policy = readPolicy(sql).policy;
  const allowance = readRunGitAllowance(sql, endedRunId);
  const existingBranch = readExistingBranch(sql) !== null;
  // A round's push, like the agent's own ask, comes only from what is stored:
  // the session's setting or the allowance recorded for this run.
  const agentRule = agentPushRule(policy, allowance, existingBranch);
  // With no rule the agent's own ask stands as an offer: its `git.push.asked`
  // is on the timeline, and the person's Push answers it, so nothing is
  // refused. A round has no such event, so its refusal still says why the
  // fix was not pushed.
  if (agentRule !== null || ask.round_kind !== null) {
    await requestPush(host, {
      source: "agent",
      openPullRequest:
        ask.open_pull_request === 1 && agentMayOpenPullRequest(policy, allowance, existingBranch),
      pushAnyway: false,
      agentRule,
    });
  }
  if (ask.round_kind === "review") {
    // A review round's start always writes the items it took up.
    host.settleReviewRound(endedRunId, ask.round_items as string);
  }
}

/** The composer's toggle for one run, or null when its message carried none. One keyed row. */
export function readRunGitAllowance(sql: SqlStorage, runId: string): RunGitAllowance {
  const row = sql
    .exec<{ pull_request: number }>(
      "SELECT pull_request FROM run_git_allowance WHERE run_id = ?",
      runId,
    )
    .toArray()[0];
  return row === undefined ? null : { pullRequest: row.pull_request === 1 };
}

/** Records the toggle for a run, widening only: a later message can add the pull request, never take a push back. */
export function writeRunGitAllowance(
  sql: SqlStorage,
  runId: string,
  allowance: "push" | "push_and_pull_request",
): void {
  sql.exec(
    `INSERT INTO run_git_allowance (run_id, pull_request) VALUES (?1, ?2)
       ON CONFLICT (run_id) DO UPDATE SET pull_request = MAX(pull_request, ?2)`,
    runId,
    allowance === "push_and_pull_request" ? 1 : 0,
  );
}

/**
 * Marks every push grant of this generation spent: the bridge takes the token
 * when a checkpoint starts and revokes it on every path out, failure included.
 */
export function markPushGrantsSpent(host: SessionHost): void {
  const pushGrants = [...host.volatileGitTokens.entries()].filter(
    ([, entry]) => entry.kind === "push",
  );
  for (const [grantId] of pushGrants) {
    host.bridgeSpentPushGrants.add(grantId);
  }
}

/**
 * The bridge's checkpoint report ends a publish. Record 07 revokes the token
 * once the bridge reports, so a publish revokes here rather than waiting for a
 * stop or the deadline.
 */
export async function finishPublish(
  host: SessionHost,
  session: SessionRow,
  kind: ProtocolEventOf<"repository.checkpointed">["payload"]["kind"],
): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  // Only a publish this object asked for, recent enough that its grant may be
  // alive, and not yet reported. Anything else is a stop's checkpoint (revoked
  // at the stop's revoke step) or an unprompted frame, which must never reach GitHub.
  const waiting = sql
    .exec<{ push_id: string; state: string; source: "user" | "agent" }>(
      "SELECT push_id, state, source FROM git_push WHERE reported_at IS NULL AND requested_at > ? ORDER BY requested_at DESC LIMIT 1",
      new Date(Date.now() - PUSH_GRANT_TIMEOUT_MS).toISOString(),
    )
    .toArray()[0];
  if (waiting === undefined) {
    return;
  }
  sql.exec(
    "UPDATE git_push SET reported_at = ? WHERE push_id = ?",
    new Date().toISOString(),
    waiting.push_id,
  );
  if (waiting.state === "requested") {
    // No push either way. A checkpoint already on the branch had nothing new; one
    // left as a local commit or patch bundle is unpushed work, and no pull
    // request may describe it.
    const nothingNew = kind === "branch_push";
    settlePublish(
      host.objectCtx.storage.sql,
      waiting.push_id,
      nothingNew ? "nothing_to_push" : "failed",
      null,
    );
    // With no push result from the bridge, this says why the push ended and
    // ends it in the person's view, instead of leaving it "Pushing…".
    commitGitRefusal(
      host,
      session,
      "push",
      waiting.source,
      nothingNew ? "nothing_to_push" : "push_not_landed",
      nothingNew ? PUSH_REFUSAL_MESSAGE.nothing_to_push : PUSH_NOT_LANDED_MESSAGE,
      waiting.push_id,
    );
  }
  if (host.lifecycleView(session, Date.now()).stop === null) {
    await host.revokeTokens("push");
    // An open pull request is updated after every push; a new one is opened
    // only when this push asked for it (record 07).
    await host.maybeOpenPullRequest(session, "after_push");
  }
}

/**
 * Record 07: the agent's `git_push` ask. Stored only for the session's current
 * run while it is live, at most `MAX_PUSH_ASKS_PER_RUN` a run, as one row the
 * run's end reads; asking for the pull request once keeps it asked. Nothing is
 * pushed here: the run's end decides, against the allowance then in force.
 * An ask the agent marks `userAsked` records that allowance. Three keyed
 * reads per frame: the run, its asks, and the policy.
 */
export function admitPushAsk(
  host: SessionHost,
  ws: WebSocket,
  session: SessionRow,
  event: CommittedEvent & ProtocolEventOf<"git.push.asked">,
  envelopeJson: string,
): void {
  const sql = host.objectCtx.storage.sql;
  const runId = session.currentRunId;
  const facts = sql
    .exec<{ state: string | null; asks: number | null }>(
      `SELECT (SELECT state FROM run WHERE id = ?1) AS state,
              (SELECT asks FROM run_push_ask WHERE run_id = ?1) AS asks`,
      runId,
    )
    .one();
  if (event.runId !== runId || !LIVE_RUN_STATES.has(String(facts.state))) {
    host.refuseProposal(ws, session, "push_ask_run_not_running");
    return;
  }
  if ((facts.asks ?? 0) >= MAX_PUSH_ASKS_PER_RUN) {
    host.refuseProposal(ws, session, "too_many_push_asks");
    return;
  }
  // The bridge is told the policy and does not ask when asking is off; this
  // is the object's own check, since the sandbox is not trusted to hold to it.
  if (!agentMayAsk(readPolicy(sql).policy)) {
    host.refuseProposal(ws, session, "push_ask_off");
    return;
  }
  host.objectCtx.storage.transactionSync(() => {
    insertEventRow(sql, event, envelopeJson);
    sql.exec(
      `INSERT INTO run_push_ask (run_id, open_pull_request, asks) VALUES (?1, ?2, 1)
         ON CONFLICT (run_id) DO UPDATE SET
           open_pull_request = MAX(open_pull_request, ?2), asks = asks + 1`,
      runId,
      event.payload.openPullRequest ? 1 : 0,
    );
    if (event.payload.userAsked === true) {
      // The agent says the person's own message asked for this (record 07):
      // that message is the run's allowance, as a click's would be.
      writeRunGitAllowance(
        sql,
        runId,
        event.payload.openPullRequest ? "push_and_pull_request" : "push",
      );
    }
  });
  host.broadcastToClients(envelopeJson);
}
