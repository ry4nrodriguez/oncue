/**
 * Record 07: renaming the session's branch when the person asks the agent to.
 * The agent's `branch_rename` call becomes `git.branch.rename_asked`, stored
 * only for the live run that made it and only when the agent says the
 * person's own message asked. When the run ends, this object decides, against
 * its own rows: never a branch the person chose to work on, never on an
 * archived session, never while a push or another naming is under way, never
 * more than `MAX_BRANCH_RENAMES` times, and only to a name record 07's rule
 * makes from the words that no other session holds.
 *
 * Before the first push nothing exists on GitHub, so the rename is the
 * first-push naming with the person's words as its source. After a push,
 * GitHub renames the branch (`renameSessionBranch`), and the name moves in
 * `session_index` first, holding the old one as `previous_task_branch`, so
 * neither the new ref's creation nor the old one's deletion reads as a foreign
 * push. A running bridge learns the new name from the next publish grant's
 * `formerBranches`; the next generation clones it. The hidden checkpoint ref
 * is keyed by session id and does not move.
 */

import {
  branchSlugOf,
  buildEvent,
  type CommittedEvent,
  type ProtocolEventOf,
} from "@oncue/protocol";
import { renameSessionBranch } from "../../github/branch-rename";
import { log } from "../../log";
import { readGitHubConfig } from "../../routes/repositories";
import { BRANCH_NAME_ATTEMPTS, fallbackBranchName, taskBranchName } from "../branch-naming";
import { PUSH_GRANT_TIMEOUT_MS } from "../dispatch";
import { LIVE_RUN_STATES } from "../pr-description";
import { hex4 } from "./credentials";
import { readExistingBranch } from "./existing-branch";
import type { SessionHost } from "./host";
import { commitGitRefusal } from "./publish";
import { pushedTaskBranch, readRepositoryBase } from "./store-git";
import { insertEventRow } from "./store-session";
import { claimBranchName, recordUnpushedName } from "./task-branch";
import type { SessionRow } from "./types";

/** Most `branch_rename` asks one run may make; the run's end acts on the newest. */
export const MAX_RENAME_ASKS_PER_RUN = 3;

/** Most renames one session's branch may have, so a looping agent cannot churn GitHub. */
export const MAX_BRANCH_RENAMES = 3;

export type RenameAskRefusal =
  | "rename_ask_run_not_running"
  | "rename_not_asked"
  | "too_many_rename_asks";

/**
 * Stores the agent's ask against the live run that made it, at most
 * `MAX_RENAME_ASKS_PER_RUN` a run, as one row the run's end reads. Nothing is
 * renamed here. Two keyed reads per frame, in one statement.
 */
export function admitRenameAsk(
  host: SessionHost,
  ws: WebSocket,
  session: SessionRow,
  event: CommittedEvent & ProtocolEventOf<"git.branch.rename_asked">,
  envelopeJson: string,
): void {
  const sql = host.objectCtx.storage.sql;
  const runId = session.currentRunId;
  const facts = sql
    .exec<{ state: string | null; asks: number | null }>(
      `SELECT (SELECT state FROM run WHERE id = ?1) AS state,
              (SELECT asks FROM run_rename_ask WHERE run_id = ?1) AS asks`,
      runId,
    )
    .one();
  if (event.runId !== runId || !LIVE_RUN_STATES.has(String(facts.state))) {
    host.refuseProposal(ws, session, "rename_ask_run_not_running");
    return;
  }
  // The bridge refuses the call without it; the sandbox is not trusted to.
  if (event.payload.userAsked !== true) {
    host.refuseProposal(ws, session, "rename_not_asked");
    return;
  }
  if ((facts.asks ?? 0) >= MAX_RENAME_ASKS_PER_RUN) {
    host.refuseProposal(ws, session, "too_many_rename_asks");
    return;
  }
  host.objectCtx.storage.transactionSync(() => {
    insertEventRow(sql, event, envelopeJson);
    sql.exec(
      `INSERT INTO run_rename_ask (run_id, words, asks) VALUES (?1, ?2, 1)
         ON CONFLICT (run_id) DO UPDATE SET words = ?2, asks = asks + 1`,
      runId,
      event.payload.words,
    );
  });
  host.broadcastToClients(envelopeJson);
}

/** The sentence the timeline shows for each rename the object did not do. */
export const RENAME_REFUSAL_MESSAGE = {
  no_repository: "OnCue did not rename the branch: this session has no repository.",
  existing_branch:
    "OnCue did not rename the branch: the session works on a branch that existed before it. Rename it on GitHub if you want.",
  archived: "OnCue did not rename the branch: the session is archived.",
  name_unusable: "OnCue did not rename the branch: the new name has no letters or digits.",
  name_unchanged: "OnCue did not rename the branch: it already has that name.",
  name_taken:
    "OnCue did not rename the branch: another session holds that name. Ask for a different one.",
  too_many_renames: `OnCue did not rename the branch: a session's branch can be renamed at most ${MAX_BRANCH_RENAMES} times.`,
  rename_in_progress:
    "OnCue did not rename the branch: it is being named or renamed already. Ask again once that is done.",
  push_in_progress:
    "OnCue did not rename the branch: a push is under way. Ask again once it lands.",
  pull_request_open:
    "OnCue did not rename the branch: it has an open pull request, and GitHub leaves a pull request on the branch's old name when the branch is renamed, so later pushes would not reach it. Rename the pull request's title instead, or close the pull request first.",
  github_unconfigured: "OnCue did not rename the branch: the GitHub App is not configured.",
  github_refused:
    "OnCue did not rename the branch: GitHub refused. The App may not be allowed to rename branches in this repository, or a rule covers the name. Rename it on GitHub if you want.",
  github_failed: "OnCue did not rename the branch: GitHub did not answer as expected. Ask again.",
  rename_failed: "OnCue did not rename the branch: it could not record the new name. Ask again.",
} as const;

export type RenameRefusal = keyof typeof RENAME_REFUSAL_MESSAGE;

/**
 * Called when a run ends, before its push is decided, so a push in the same
 * run goes to the new name. One keyed read when the run asked nothing.
 */
export async function renameAfterRun(host: SessionHost, endedRunId: string): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const ask = sql
    .exec<{ words: string }>("SELECT words FROM run_rename_ask WHERE run_id = ?", endedRunId)
    .toArray()[0];
  if (ask === undefined) {
    return;
  }
  // Decided once: a run's end is not repeated, and its asks are no longer admitted.
  sql.exec("DELETE FROM run_rename_ask WHERE run_id = ?", endedRunId);
  await renameBranch(host, ask.words);
}

/** One rename at a time; a second ask while one is under way is refused, not queued. */
export async function renameBranch(host: SessionHost, words: string): Promise<void> {
  if (host.branchRenaming !== null) {
    refuseRename(host, "rename_in_progress");
    return;
  }
  host.branchRenaming = decideAndRename(host, words).finally(() => {
    host.branchRenaming = null;
  });
  await host.branchRenaming;
}

function refuseRename(host: SessionHost, reason: RenameRefusal): void {
  commitGitRefusal(
    host,
    host.readSession() as SessionRow,
    "rename",
    "agent",
    reason,
    RENAME_REFUSAL_MESSAGE[reason],
  );
}

/** What the object knows before deciding: one statement, every value keyed or bounded. */
function renameFacts(sql: SqlStorage): { readonly renames: number; readonly pushOpen: boolean } {
  const row = sql
    .exec<{ renames: number; push_open: number }>(
      `SELECT (SELECT COUNT(*) FROM branch_rename) AS renames,
              EXISTS(SELECT 1 FROM git_push WHERE state = 'requested' AND requested_at > ?) AS push_open`,
      new Date(Date.now() - PUSH_GRANT_TIMEOUT_MS).toISOString(),
    )
    .one();
  return { renames: row.renames, pushOpen: row.push_open === 1 };
}

/** Whether the session's pull request is still a draft or open on GitHub, as far as the object knows. */
function hasOpenPullRequest(sql: SqlStorage): boolean {
  const row = sql
    .exec<{ number: number | null; state: string | null }>(
      "SELECT number, state FROM pull_request WHERE id = 1",
    )
    .toArray()[0];
  return (
    row !== undefined && row.number !== null && (row.state === "draft" || row.state === "open")
  );
}

async function decideAndRename(host: SessionHost, words: string): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const session = host.readSession() as SessionRow;
  const repository = readRepositoryBase(sql);
  if (repository === null) {
    refuseRename(host, "no_repository");
    return;
  }
  if (readExistingBranch(sql) !== null) {
    refuseRename(host, "existing_branch");
    return;
  }
  if (session.state !== "active") {
    refuseRename(host, "archived");
    return;
  }
  if (branchSlugOf(words) === "") {
    refuseRename(host, "name_unusable");
    return;
  }
  const facts = renameFacts(sql);
  if (facts.renames >= MAX_BRANCH_RENAMES) {
    refuseRename(host, "too_many_renames");
    return;
  }
  if (host.branchNaming !== null) {
    refuseRename(host, "rename_in_progress");
    return;
  }
  if (facts.pushOpen) {
    refuseRename(host, "push_in_progress");
    return;
  }
  const pushed = pushedTaskBranch(sql, repository.taskBranch);
  if (pushed === null) {
    await renameUnpushed(host, session, words, repository.taskBranch);
    return;
  }
  // GitHub's rename moves the ref and leaves an open pull request naming the
  // old head, which no longer exists: the pull request stays open and never
  // sees another push. A closed or merged one has nothing left to follow.
  if (hasOpenPullRequest(sql)) {
    refuseRename(host, "pull_request_open");
    return;
  }
  await renamePushed(host, session, words, pushed);
}

/** Nothing on GitHub yet: the person's words name the branch, and the first push uses that name. */
async function renameUnpushed(
  host: SessionHost,
  session: SessionRow,
  words: string,
  current: string | null,
): Promise<void> {
  const claimed = await claimBranchName(host, session, words, current);
  if (claimed.kind !== "named") {
    refuseRename(
      host,
      claimed.kind === "unchanged"
        ? "name_unchanged"
        : claimed.kind === "taken"
          ? "name_taken"
          : "rename_failed",
    );
    return;
  }
  const sql = host.objectCtx.storage.sql;
  const now = new Date().toISOString();
  commitRenamed(host, now, current, claimed.name, false, () => {
    recordUnpushedName(sql, claimed.name);
  });
}

type IndexMove = "moved" | "taken" | "failed";

/**
 * Moves the name in `session_index` only from the name this object pushed,
 * and only to one no other session of the repository holds, in one statement;
 * the old name stays as `previous_task_branch` for the push webhook.
 */
async function moveIndexedName(
  host: SessionHost,
  sessionId: string,
  from: string,
  to: string,
): Promise<IndexMove> {
  try {
    const result = await host.objectEnv.DB.prepare(
      `UPDATE session_index SET task_branch = ?1, previous_task_branch = ?3
          WHERE session_id = ?2
            AND task_branch = ?3
            AND NOT EXISTS (
              SELECT 1 FROM session_index AS other
                JOIN repository_connection AS rc
                  ON rc.repository_connection_id = other.repository_connection_id
               WHERE other.task_branch = ?1
                 AND other.session_id <> ?2
                 AND rc.github_repository_id = (
                   SELECT mine.github_repository_id FROM repository_connection AS mine
                    WHERE mine.repository_connection_id = session_index.repository_connection_id))`,
    )
      .bind(to, sessionId, from)
      .run();
    if (result.meta.changes === 1) {
      return "moved";
    }
    const row = await host.objectEnv.DB.prepare(
      "SELECT task_branch FROM session_index WHERE session_id = ?",
    )
      .bind(sessionId)
      .first<{ task_branch: string | null }>();
    // Still the old name: the new one is another session's.
    return row !== null && row.task_branch === from ? "taken" : "failed";
  } catch {
    return "failed";
  }
}

/** Puts the old name back after GitHub did not rename. A failure is logged; the old name stays a session ref either way. */
async function restoreIndexedName(
  host: SessionHost,
  sessionId: string,
  from: string,
  to: string,
  previous: string | null,
): Promise<void> {
  try {
    await host.objectEnv.DB.prepare(
      `UPDATE session_index SET task_branch = ?1, previous_task_branch = ?4
          WHERE session_id = ?2 AND task_branch = ?3`,
    )
      .bind(from, sessionId, to, previous)
      .run();
  } catch {
    log({
      timestamp: new Date().toISOString(),
      severity: "error",
      service: "session-object",
      release: host.objectEnv.ONCUE_RELEASE,
      environment: host.objectEnv.ONCUE_ENV,
      operation: "session.branch_renamed",
      result: "index_restore_failed",
      sessionId,
    });
  }
}

/** The name before the newest rename on GitHub, so a failed rename can put it back. */
async function readPreviousName(host: SessionHost, sessionId: string): Promise<string | null> {
  try {
    const row = await host.objectEnv.DB.prepare(
      "SELECT previous_task_branch FROM session_index WHERE session_id = ?",
    )
      .bind(sessionId)
      .first<{ previous_task_branch: string | null }>();
    return row?.previous_task_branch ?? null;
  } catch {
    return null;
  }
}

/** A pushed branch: D1 first, then GitHub, then the object's rows; D1 goes back if GitHub says no. */
async function renamePushed(
  host: SessionHost,
  session: SessionRow,
  words: string,
  from: string,
): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const config = await readGitHubConfig(host.objectEnv);
  if (config.kind !== "configured") {
    refuseRename(host, "github_unconfigured");
    return;
  }
  const previous = await readPreviousName(host, session.id);
  let to: string | null = null;
  for (let attempt = 0; to === null; attempt += 1) {
    const candidate = taskBranchCandidate(session.id, words, attempt);
    if (candidate === null) {
      refuseRename(host, "name_taken");
      return;
    }
    if (candidate === from) {
      refuseRename(host, "name_unchanged");
      return;
    }
    const moved = await moveIndexedName(host, session.id, from, candidate);
    if (moved === "failed") {
      refuseRename(host, "rename_failed");
      return;
    }
    if (moved === "moved") {
      to = candidate;
    }
  }
  const ids = sql
    .exec<{ installation_id: number; repository_id: number; full_name: string }>(
      "SELECT installation_id, repository_id, full_name FROM session_repository LIMIT 1",
    )
    .one();
  const outcome = await renameSessionBranch(config.appDeps, {
    installationId: ids.installation_id,
    repositoryId: ids.repository_id,
    fullName: ids.full_name,
    from,
    to,
  });
  if (outcome.kind !== "renamed") {
    await restoreIndexedName(host, session.id, from, to, previous);
    log({
      timestamp: new Date().toISOString(),
      severity: "warn",
      service: "session-object",
      release: host.objectEnv.ONCUE_RELEASE,
      environment: host.objectEnv.ONCUE_ENV,
      operation: "session.branch_renamed",
      result: outcome.kind === "refused" ? `github_${outcome.status}` : `failed_${outcome.step}`,
      sessionId: session.id,
    });
    refuseRename(host, outcome.kind === "refused" ? "github_refused" : "github_failed");
    return;
  }
  const renamed = to;
  // GitHub was awaited with the input gate open: commit against the session as it is now.
  commitRenamed(host, new Date().toISOString(), from, renamed, true, () => {
    sql.exec("UPDATE session_repository SET task_branch = ?", renamed);
  });
}

/** Record 07's name for the words at this attempt, as the first-push naming makes it; null past the last. */
function taskBranchCandidate(sessionId: string, words: string, attempt: number): string | null {
  if (attempt >= BRANCH_NAME_ATTEMPTS) {
    return null;
  }
  return taskBranchName(words, sessionId, attempt) ?? fallbackBranchName(words, hex4());
}

/** `git.branch.renamed` with the object's rows, in one transaction. */
function commitRenamed(
  host: SessionHost,
  now: string,
  from: string | null,
  to: string,
  onGitHub: boolean,
  write: () => void,
): void {
  const sql = host.objectCtx.storage.sql;
  const current = host.readSession() as SessionRow;
  const renamed = buildEvent("git.branch.renamed", {
    eventId: crypto.randomUUID(),
    sessionId: current.id,
    runId: null,
    sandboxGeneration: current.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: {
      from: from as ProtocolEventOf<"git.branch.renamed">["payload"]["from"],
      to: to as ProtocolEventOf<"git.branch.renamed">["payload"]["to"],
      onGitHub,
    },
  });
  host.commitControlEvents(current, [renamed], now, () => {
    write();
    sql.exec(
      "INSERT INTO branch_rename (from_branch, to_branch, on_github, renamed_at) VALUES (?, ?, ?, ?)",
      from,
      to,
      onGitHub ? 1 : 0,
      now,
    );
  });
}

/**
 * The names the branch had before, oldest first, for a publish grant: at most
 * `MAX_BRANCH_RENAMES` rows, read when a push grant is minted.
 */
export function formerBranches(sql: SqlStorage): readonly string[] {
  return sql
    .exec<{ from_branch: string }>(
      "SELECT from_branch FROM branch_rename WHERE from_branch IS NOT NULL ORDER BY id LIMIT ?",
      MAX_BRANCH_RENAMES,
    )
    .toArray()
    .map((row) => row.from_branch);
}
