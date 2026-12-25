// Fix CI and Address feedback (records 14 and 16): the person's click starts
// an ordinary run whose instruction OnCue writes, with GitHub's text in an
// untrusted block, and whose end pushes only through a stored allowance: the
// session's "Agent may push", or the click's own "Let the agent push the fix"
// kept for that run. With neither, the round ends at the Push button.

import {
  buildEvent,
  isTerminal,
  type ProtocolCommand,
  type ProtocolEventOf,
  type RunState,
} from "@oncue/protocol";
import type { CheckRunRecord } from "../../github/feedback-read";
import { readFailureExcerpts } from "../../github/feedback-snapshot";
import { readGitHubConfig } from "../../routes/repositories";
import type { RunFeedback } from "../commands";
import { chargedRunId } from "../dispatch";
import { FAILED_CONCLUSIONS, itemStateAfterRun } from "../feedback-model";
import { planCompute } from "../lifecycle";
import {
  ciFixInstruction,
  MAX_FIX_CHECKS,
  newNonce,
  type ReviewItemInput,
  reviewFixInstruction,
} from "../untrusted-block";
import type { SessionHost } from "./host";
import { writeRunGitAllowance } from "./publish";
import { readRunModel, readRunState } from "./store-session";
import type { SessionRow } from "./types";

type FixCommand = Extract<ProtocolCommand, { type: "ci.fix" | "review.address" }>;

/** Why a click cannot start a fix now, in the words `command.rejected` carries; null when it can. */
export type FixRefusal = string | null;

interface FailedCheck {
  readonly id: string;
  readonly name: string;
  readonly app: string;
  readonly conclusion: string;
  readonly actionsJob: boolean;
}

/** The newest head the session recorded CI for, and its failed checks; two bounded reads. */
function newestFailures(sql: SqlStorage): {
  readonly headSha: string | null;
  readonly failed: FailedCheck[];
} {
  const head = sql
    .exec<{ head_sha: string }>("SELECT head_sha FROM ci_head ORDER BY observed_at_ms DESC LIMIT 1")
    .toArray()[0]?.head_sha;
  if (head === undefined) {
    return { headSha: null, failed: [] };
  }
  const rows = sql
    .exec<{
      check_run_id: string;
      name: string;
      app: string;
      status: string;
      conclusion: string | null;
      actions_job: number;
    }>(
      "SELECT check_run_id, name, app, status, conclusion, actions_job FROM ci_check WHERE head_sha = ? LIMIT 100",
      head,
    )
    .toArray();
  return {
    headSha: head,
    failed: rows
      .filter(
        (row) =>
          row.status === "completed" &&
          row.conclusion !== null &&
          FAILED_CONCLUSIONS.has(row.conclusion),
      )
      .map((row) => ({
        id: row.check_run_id,
        name: row.name,
        app: row.app,
        conclusion: row.conclusion as string,
        actionsJob: row.actions_job === 1,
      })),
  };
}

interface ReviewRow {
  readonly item_key: string;
  readonly kind: ReviewItemInput["kind"];
  readonly author_login: string;
  readonly body: string;
  readonly path: string | null;
  readonly line: number | null;
  readonly review_state: ReviewItemInput["reviewState"];
  readonly outdated: number;
  readonly action_state: string;
}

function readItems(sql: SqlStorage, keys: readonly string[]): ReviewRow[] {
  return keys.flatMap((key) =>
    sql
      .exec<ReviewRow & Record<string, SqlStorageValue>>(
        "SELECT item_key, kind, author_login, body, path, line, review_state, outdated, action_state FROM review_feedback_item WHERE item_key = ?",
        key,
      )
      .toArray(),
  );
}

/** Items a click may take up: new, or back from a round that did not address them. */
const ADDRESSABLE = new Set(["unreviewed", "needs_clarification"]);

/**
 * Whether the click can start a fix now. Judged before the command is
 * committed, so a refusal is the command's own `command.rejected`.
 */
export async function fixRefusal(
  host: SessionHost,
  session: SessionRow,
  command: FixCommand,
): Promise<FixRefusal> {
  const sql = host.objectCtx.storage.sql;
  // The create path mints the session's first run with the session, so a click never finds it without one.
  const runId = session.currentRunId as string;
  const runState = readRunState(sql, runId) as RunState;
  if (!isTerminal("run", runState)) {
    return "a run is still working; fix it once that run ends";
  }
  const view = host.lifecycleView(session, Date.now());
  // A stop row stays after its sandbox stopped; only one with the bridge still attached is under way.
  if (view.stop !== null && host.currentBridge(session) !== null) {
    return "the sandbox is stopping; try again once it has stopped";
  }
  if (command.type === "ci.fix") {
    const newest = newestFailures(sql);
    if (newest.headSha === null || newest.headSha !== command.payload.headSha) {
      return "GitHub's CI has moved on since that result; read the newest result first";
    }
    if (newest.failed.length === 0) {
      return "GitHub reports no failed check for that commit";
    }
  } else {
    const items = readItems(sql, command.payload.reviewItemIds);
    if (items.length !== command.payload.reviewItemIds.length) {
      return "one of those review items is not this session's";
    }
    if (!items.every((item) => ADDRESSABLE.has(item.action_state))) {
      return "one of those review items is already being addressed, addressed, or dismissed";
    }
    // Items are imported only from a pull request the session knows, so its row is there.
    const { state } = sql
      .exec<{ state: string }>("SELECT state FROM pull_request WHERE id = 1")
      .one();
    if (state === "closed" || state === "merged") {
      return "the pull request is closed on GitHub";
    }
  }
  const admission = await host.decideAdmissionNow();
  if (admission.kind !== "admit") {
    return "new runs are held by the operator right now";
  }
  if (planCompute(view).kind === "attached") {
    return null;
  }
  // Starting a sandbox on a broken key would spend the person's Modal credit on a run the broker refuses.
  const connection = readRunModel(sql, runId).modelConnectionId;
  const row = await host.objectEnv.DB.prepare(
    "SELECT status FROM model_connection WHERE connection_id = ? AND workspace_id = ?",
  )
    .bind(connection, session.workspaceId)
    .first<{ status: string }>();
  return row?.status === "active"
    ? null
    : "the session's model key is not active; reconnect it first";
}

/** The CI half of an instruction: each failed check with what GitHub holds about it. */
async function ciInstruction(
  host: SessionHost,
  headSha: string,
  failed: readonly FailedCheck[],
): Promise<string> {
  const shown = failed.slice(0, MAX_FIX_CHECKS);
  // GitHub's CI was read for this session, so it has a repository.
  const repository = host.objectCtx.storage.sql
    .exec<{ installation_id: number; repository_id: number; full_name: string }>(
      "SELECT installation_id, repository_id, full_name FROM session_repository LIMIT 1",
    )
    .one();
  const config = await readGitHubConfig(host.objectEnv);
  const excerpts =
    config.kind !== "configured"
      ? null
      : await readFailureExcerpts(
          config.appDeps,
          {
            installationId: repository.installation_id,
            repositoryId: repository.repository_id,
            fullName: repository.full_name,
          },
          shown.map((check) => ({ id: check.id, actionsJob: check.actionsJob }) as CheckRunRecord),
        );
  return ciFixInstruction({
    headSha,
    checks: shown.map((check) => {
      const excerpt = excerpts?.find((entry) => entry.checkRunId === check.id);
      return {
        name: check.name,
        app: check.app,
        conclusion: check.conclusion,
        annotations: (excerpt?.annotations ?? []).map((annotation) => ({
          path: annotation.path,
          line: annotation.line,
          message: annotation.message,
        })),
        logTail: excerpt?.logTail ?? null,
      };
    }),
    omittedChecks: failed.length - shown.length,
    nonce: newNonce(),
  });
}

/**
 * Starts the fix run for an accepted click: the instruction (CI's excerpt is
 * read from GitHub now, read-only), the run, the round's row, the click's
 * allowance, and the round's push ask, which the run's end decides from the
 * stored allowance alone. On a stopped sandbox the run resumes it, as a
 * message does.
 */
export async function startFixRun(host: SessionHost, command: FixCommand): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const session = host.readSession() as SessionRow;
  const fromRunId = session.currentRunId as string;
  let text: string;
  let feedback: RunFeedback;
  let itemKeys: readonly string[] = [];
  if (command.type === "ci.fix") {
    const newest = newestFailures(sql);
    text = await ciInstruction(host, command.payload.headSha, newest.failed);
    feedback = {
      kind: "ci",
      headSha: command.payload.headSha,
      checkNames: newest.failed.slice(0, 10).map((check) => check.name.slice(0, 100)) as never,
    };
  } else {
    const items = readItems(sql, command.payload.reviewItemIds);
    itemKeys = items.map((item) => item.item_key);
    const number = sql
      .exec<{ number: number }>("SELECT number FROM pull_request WHERE id = 1")
      .one().number;
    text = reviewFixInstruction({
      pullRequestNumber: number,
      items: items.map((item) => ({
        kind: item.kind,
        authorLogin: item.author_login,
        path: item.path,
        line: item.line,
        reviewState: item.review_state,
        outdated: item.outdated === 1,
        body: item.body,
      })),
      nonce: newNonce(),
    });
    feedback = { kind: "review", pullRequestNumber: number, reviewItemIds: itemKeys as never };
  }
  const now = new Date().toISOString();
  const runId = crypto.randomUUID();
  const start = {
    commandId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    issuedAt: now,
    issuedByUserId: session.ownerUserId,
    expected: { scope: "session", state: "active" },
    type: "run.start",
    payload: {
      instruction: { messageId: crypto.randomUUID(), text, attachments: [] },
      model: readRunModel(sql, fromRunId),
      continuesRunId: fromRunId,
    },
    // Branded ids are minted here, as `startChecksBeforePublish` mints its own.
  } as unknown as ProtocolCommand;
  const plan = host.planAndCommit(
    session,
    start,
    await host.decideAdmissionNow(),
    now,
    runId,
    null,
    command.type === "ci.fix" ? "ci_fix" : "review_feedback",
    true,
    null,
    null,
    feedback,
  );
  if (plan.kind !== "accept") {
    return;
  }
  const current = host.readSession() as SessionRow;
  const selected =
    itemKeys.length === 0
      ? []
      : [
          buildEvent("review.selected", {
            eventId: crypto.randomUUID(),
            sessionId: session.id,
            runId: null,
            sandboxGeneration: current.sandboxGeneration,
            runtimeSequence: null,
            occurredAt: now,
            payload: {
              reviewItemIds: itemKeys as never,
              commandId: command.commandId,
              userId: command.issuedByUserId,
            },
          }),
        ];
  host.commitControlEvents(current, selected, now, () => {
    sql.exec(
      "INSERT INTO feedback_round (run_id, kind, head_sha, review_item_ids) VALUES (?, ?, ?, ?)",
      runId,
      command.type === "ci.fix" ? "ci" : "review",
      command.type === "ci.fix" ? command.payload.headSha : null,
      itemKeys.length === 0 ? null : JSON.stringify(itemKeys),
    );
    for (const key of itemKeys) {
      sql.exec(
        "UPDATE review_feedback_item SET action_state = 'selected', run_id = ? WHERE item_key = ?",
        runId,
        key,
      );
    }
    if (command.payload.allowPush === true) {
      writeRunGitAllowance(sql, runId, "push");
    }
    // The round's push is asked for here, so its end decides it from the stored allowance and never from what the model wrote.
    sql.exec(
      `INSERT INTO run_push_ask (run_id, open_pull_request, asks) VALUES (?, 0, 0)
         ON CONFLICT (run_id) DO NOTHING`,
      runId,
    );
  });
  if (await host.resumeFor(start, runId)) {
    return;
  }
  await host.dispatch({
    kind: "command_admitted",
    command: start,
    now,
    runId: chargedRunId(start, runId),
    mintedGrantId: crypto.randomUUID(),
  });
}

/**
 * The review half of a round's end, after its push was decided: each item it
 * took up is addressed when the run ended without failing, and needs
 * attention again otherwise. Called only for a round, from `afterRunEnded`.
 */
export function settleReviewRound(host: SessionHost, runId: string, itemKeysJson: string): void {
  const sql = host.objectCtx.storage.sql;
  const session = host.readSession() as SessionRow;
  // Called when the run ended, so its outcome is set.
  const outcome = String(
    sql.exec<{ outcome: string }>("SELECT outcome FROM run WHERE id = ?", runId).one().outcome,
  );
  const actionState = itemStateAfterRun(outcome);
  const now = new Date().toISOString();
  const items = readItems(sql, JSON.parse(itemKeysJson) as string[]);
  const keys = items.map((item) => item.item_key);
  const events = items.map((item) =>
    buildEvent("review.updated", {
      eventId: crypto.randomUUID(),
      sessionId: session.id,
      runId: null,
      sandboxGeneration: session.sandboxGeneration,
      runtimeSequence: null,
      occurredAt: now,
      payload: {
        reviewItemId: item.item_key as ProtocolEventOf<"review.updated">["payload"]["reviewItemId"],
        actionState,
        body: null,
        githubState: item.review_state ?? "commented",
        locationCurrent: item.outdated === 0,
        updatedAt: now,
      },
    }),
  );
  host.commitControlEvents(session, events, now, () => {
    for (const key of keys) {
      sql.exec(
        "UPDATE review_feedback_item SET action_state = ? WHERE item_key = ? AND run_id = ?",
        actionState,
        key,
        runId,
      );
    }
  });
}
