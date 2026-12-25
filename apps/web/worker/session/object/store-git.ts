// Synchronous SQL for the repository, task branch, checkpoints, publishes, and
// the check rows a pull request cites.

import type { ProtocolEvent, ProtocolEventOf } from "@oncue/protocol";
import type { SectionCheck } from "../../github/pull-requests";
import { baseBranchOf } from "../branch-naming";
import type { CheckpointFact } from "../lifecycle";
import { MAX_COVER_RUNS, type RunForCover } from "../publish-cover";
import type { RepositoryBase, SessionRow } from "./types";

/**
 * A publish's own commit is part of a push the object asked for, so it takes
 * the ordinary path while that publish is open (one keyed read on the partial
 * index). Other commits go to `admitCommit`. The event's `policy.rule` is the
 * sandbox's word and decides nothing.
 */
export function isPublishCommit(sql: SqlStorage, event: ProtocolEvent): boolean {
  const row = sql
    .exec<{ open: number }>(
      "SELECT EXISTS(SELECT 1 FROM git_push WHERE run_id = ? AND state = 'requested') AS open",
      event.runId,
    )
    .one();
  return row.open === 1;
}

export function readRepositoryBase(sql: SqlStorage): RepositoryBase | null {
  const row = sql
    .exec<{ base_sha: string; task_branch: string | null }>(
      "SELECT base_sha, task_branch FROM session_repository LIMIT 1",
    )
    .toArray()[0];
  return row === undefined ? null : { baseSha: row.base_sha, taskBranch: row.task_branch };
}

/**
 * The task branch once a ref exists for it, else null. A name minted for a
 * push grant has no ref until a push lands (a checkpoint of an unchanged tree
 * creates none), and cloning it would ask GitHub for a branch it never saw.
 */
export function pushedTaskBranch(sql: SqlStorage, taskBranch: string | null): string | null {
  if (taskBranch === null) {
    return null;
  }
  // One row at most, by its CHECK: no scan on this per-frame path.
  // `markTaskBranchPushed` sets it.
  const row = sql
    .exec<{ pushed: number }>(
      "SELECT NOT EXISTS(SELECT 1 FROM task_branch_ref WHERE pushed = 0) AS pushed",
    )
    .one();
  return row.pushed === 1 ? taskBranch : null;
}

/**
 * A push has landed on the task branch: a publish reported `pushed`, or a
 * checkpoint's `branch_push` report is one `branchPushOf` reads as a push.
 */
export function markTaskBranchPushed(sql: SqlStorage): void {
  sql.exec("UPDATE task_branch_ref SET pushed = 1 WHERE id = 1");
}

/**
 * What a `branch_push` report says happened to the task branch. Marking the
 * branch pushed on a report that pushed nothing makes every later generation
 * clone a branch GitHub never saw, so only `pushed` may mark it.
 *
 * A bridge that says whether it pushed is believed. An older one does not
 * say: its report at the base is an unchanged tree, and its report at the
 * newest hidden-ref checkpoint not yet pushed from is that checkpoint again
 * (`hidden_only`), which the branch never received. One row each, read once a
 * checkpoint, never per frame.
 */
export function branchPushOf(
  sql: SqlStorage,
  payload: { readonly headSha: string | null; readonly pushed?: boolean | undefined },
): "pushed" | "not_pushed" | "hidden_only" {
  if (payload.headSha === null) {
    return "not_pushed";
  }
  if (payload.pushed !== undefined) {
    return payload.pushed ? "pushed" : "not_pushed";
  }
  if (payload.headSha === readRepositoryBase(sql)?.baseSha) {
    return "not_pushed";
  }
  const hidden = sql
    .exec<{ head_sha: string | null; published_sha: string | null }>(
      `SELECT c.head_sha AS head_sha, h.published_sha AS published_sha
         FROM hidden_checkpoint AS h JOIN checkpoint AS c ON c.id = h.checkpoint_id
         ORDER BY c.rowid DESC LIMIT 1`,
    )
    .toArray()[0];
  return hidden !== undefined &&
    hidden.published_sha === null &&
    hidden.head_sha === payload.headSha
    ? "hidden_only"
    : "pushed";
}

/** The branch the session started from; the clone target until the task branch is named. */
export function readBaseBranch(sql: SqlStorage): string {
  const row = sql
    .exec<{ base_branch: string }>("SELECT base_branch FROM session_branch WHERE id = 1")
    .toArray()[0];
  return baseBranchOf(row);
}

function readLatestCheckpointPayload(
  sql: SqlStorage,
): ProtocolEventOf<"repository.checkpointed">["payload"] | null {
  const raw = sql
    .exec<{ envelope_json: string }>(
      "SELECT envelope_json FROM event WHERE event_type = 'repository.checkpointed' ORDER BY session_sequence DESC LIMIT 1",
    )
    .toArray()[0]?.envelope_json;
  return raw === undefined
    ? null
    : (JSON.parse(raw) as ProtocolEventOf<"repository.checkpointed">).payload;
}

export function readLastCheckpoint(sql: SqlStorage): CheckpointFact | null {
  const payload = readLatestCheckpointPayload(sql);
  return payload === null
    ? null
    : { checkpointId: payload.checkpointId, kind: payload.kind, headSha: payload.headSha };
}

/** The commit a new generation clones: the newest pushed checkpoint, or where the session began. */
export function readDurableHeadSha(sql: SqlStorage, baseSha: string): string {
  const row = sql
    .exec<{ head_sha: string }>(
      "SELECT head_sha FROM checkpoint WHERE kind = 'branch_push' AND head_sha IS NOT NULL ORDER BY rowid DESC LIMIT 1",
    )
    .toArray()[0];
  return row === undefined ? baseSha : row.head_sha;
}

/** The session's hidden checkpoint ref (record 07): off the review branch, out of its pull request. */
export function checkpointRefOf(sessionId: string): string {
  return `refs/oncue/checkpoints/${sessionId}`;
}

/**
 * The commit a new generation clones (record 07): the newest checkpoint on
 * GitHub, on the branch or at the hidden ref, or the base before any. A
 * hidden-ref checkpoint also names its ref and the chain tip HEAD goes back to.
 * Read when a git grant is planned, never per frame.
 */
export function readCloneHead(
  sql: SqlStorage,
  baseSha: string,
): { readonly headSha: string; readonly checkpoint: { ref: string; chainSha: string } | null } {
  const row = sql
    .exec<{
      head_sha: string;
      chain_sha: string | null;
      ref: string | null;
      published_sha: string | null;
    }>(
      `SELECT c.head_sha AS head_sha, h.chain_sha AS chain_sha, h.ref AS ref,
              h.published_sha AS published_sha
         FROM checkpoint AS c
         LEFT JOIN hidden_checkpoint AS h ON h.checkpoint_id = c.id
         WHERE c.kind IN ('branch_push', 'checkpoint_ref') AND c.head_sha IS NOT NULL
         ORDER BY c.rowid DESC LIMIT 1`,
    )
    .toArray()[0];
  if (row === undefined) {
    return { headSha: baseSha, checkpoint: null };
  }
  // Pushed to the branch from a stopped sandbox: that commit holds the work.
  if (row.published_sha !== null) {
    return { headSha: row.published_sha, checkpoint: null };
  }
  return {
    headSha: row.head_sha,
    checkpoint:
      row.chain_sha === null || row.ref === null ? null : { ref: row.ref, chainSha: row.chain_sha },
  };
}

/** A patch bundle is restored only while it is the newest checkpoint: a later push already carries its work. */
export function readRestoreArtifactId(sql: SqlStorage): string | null {
  const payload = readLatestCheckpointPayload(sql);
  return payload?.kind === "patch_bundle"
    ? (payload.bundle as NonNullable<typeof payload.bundle>).artifactId
    : null;
}

/**
 * The runs a publish's cover is judged over, newest first from the asking run,
 * at most `MAX_COVER_RUNS` of them (`coverFor`), each with what its terminal
 * event said about the code. Read when a publish is decided, never per frame.
 */
export function readRunsForCover(sql: SqlStorage, fromRunId: string): RunForCover[] {
  return sql
    .exec<{ id: string; outcome: string | null; trigger: string; changes: string | null }>(
      `SELECT r.id AS id, r.outcome AS outcome, r.trigger AS trigger, f.changes AS changes
          FROM run AS r
          LEFT JOIN run_result_fact AS f ON f.run_id = r.id
          WHERE r.queued_at <= (SELECT queued_at FROM run WHERE id = ?1)
          ORDER BY r.queued_at DESC, r.rowid DESC
          LIMIT ?2`,
      fromRunId,
      MAX_COVER_RUNS,
    )
    .toArray();
}

/** Each check's newest attempt, from the gate's own rows. */
export function readSectionChecks(sql: SqlStorage, runId: string): SectionCheck[] {
  const rows = sql
    .exec<{
      check_id: string;
      name: string | null;
      attempt: number;
      classification: SectionCheck["classification"];
      result: SectionCheck["result"];
    }>(
      `SELECT c.check_id AS check_id, n.name AS name, c.attempt AS attempt, c.classification AS classification, c.result AS result
           FROM verification_check AS c
           LEFT JOIN verification_check_name AS n ON n.run_id = c.run_id AND n.check_id = c.check_id
          WHERE c.run_id = ?
          ORDER BY c.check_id, c.attempt`,
      runId,
    )
    .toArray();
  const newest = new Map<string, SectionCheck>();
  for (const row of rows) {
    newest.set(row.check_id, {
      // A check recorded before its name was kept still reads as something.
      name: row.name ?? row.check_id,
      classification: row.classification,
      result: row.result,
      attempts: row.attempt,
    });
  }
  return [...newest.values()];
}

/** The warnings the run ended with, via `idx_event_type_generation`, newest first. Read only when a pull request is written. */
export function readRunWarnings(sql: SqlStorage, session: SessionRow, runId: string): string[] {
  const rows = sql
    .exec<{ envelope_json: string }>(
      "SELECT envelope_json FROM event WHERE event_type = 'run.completed_with_warnings' AND sandbox_generation = ? AND run_id = ? ORDER BY session_sequence DESC LIMIT 1",
      session.sandboxGeneration,
      runId,
    )
    .toArray();
  const row = rows[0];
  if (row === undefined) {
    return [];
  }
  const event = JSON.parse(row.envelope_json) as ProtocolEventOf<"run.completed_with_warnings">;
  return event.payload.warnings.map((warning) => warning.text);
}

export function settlePublish(
  sql: SqlStorage,
  pushId: string,
  state: "pushed" | "failed" | "nothing_to_push",
  headSha: string | null,
): void {
  sql.exec(
    "UPDATE git_push SET state = ?, head_sha = ? WHERE push_id = ? AND state = 'requested'",
    state,
    headSha,
    pushId,
  );
  if (state === "pushed") {
    markTaskBranchPushed(sql);
  }
}

/** Whether a `git.push.*` report names the push this object asked for and has not yet heard about. */
export function publishIsOpen(sql: SqlStorage, pushId: string): boolean {
  return (
    sql
      .exec<{ open: number }>(
        "SELECT EXISTS(SELECT 1 FROM git_push WHERE push_id = ? AND state = 'requested') AS open",
        pushId,
      )
      .one().open === 1
  );
}

/** The newest push the object asked for, from `git_push`, or an older object's `publish`. */
export function readLatestPush(sql: SqlStorage): {
  readonly runId: string;
  readonly state: string;
  readonly headSha: string | null;
  readonly openPullRequest: boolean;
} | null {
  const row = sql
    .exec<{ run_id: string; state: string; head_sha: string | null; open_pull_request: number }>(
      `SELECT run_id, state, head_sha, open_pull_request, requested_at FROM (
         SELECT run_id, state, head_sha, open_pull_request, requested_at FROM git_push
          ORDER BY requested_at DESC LIMIT 1)
       UNION ALL
       SELECT run_id, state, head_sha, 0, requested_at FROM (
         SELECT run_id, state, head_sha, requested_at FROM publish
          ORDER BY requested_at DESC LIMIT 1)
       ORDER BY requested_at DESC LIMIT 1`,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : {
        runId: row.run_id,
        state: row.state,
        headSha: row.head_sha,
        openPullRequest: row.open_pull_request === 1,
      };
}
