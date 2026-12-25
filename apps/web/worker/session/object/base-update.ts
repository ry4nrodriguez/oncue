/**
 * Record 07: the person's Update from base. The object decides whether it may
 * run now and sends the bridge a `contents: read` grant for the base branch;
 * the bridge merges in its own Git and applies the result to the work tree
 * (`services/bridge/src/base-update.ts`). Nothing reaches GitHub: the merge
 * goes up with the next Push, like any other work.
 */

import { isTerminal, type ProtocolEventOf } from "@oncue/protocol";
import type { SessionHost } from "./host";
import { commitGitRefusal } from "./publish";
import { readBaseBranch, readRepositoryBase } from "./store-git";
import { readRunState } from "./store-session";
import type { SessionRow } from "./types";

/** How long an update may stay unreported before another may start. */
export const BASE_UPDATE_TIMEOUT_MS = 5 * 60_000;

export const UPDATE_REFUSAL_MESSAGE = {
  no_repository: "OnCue did not update from base: this session has no repository.",
  run_running: "OnCue did not update from base: a run is still working. Update once it ends.",
  no_sandbox:
    "OnCue did not update from base: the sandbox has stopped. Send a message to start it, then update.",
  stopping:
    "OnCue did not update from base: the sandbox is stopping. Send a message to start it again, then update.",
  update_in_progress: "OnCue did not update from base: an update is already under way.",
} as const;

type UpdateRefusal = keyof typeof UPDATE_REFUSAL_MESSAGE;

export async function requestBaseUpdate(host: SessionHost, session: SessionRow): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const refuse = (reason: UpdateRefusal): void =>
    commitGitRefusal(host, session, "update", "user", reason, UPDATE_REFUSAL_MESSAGE[reason]);
  if (readRepositoryBase(sql) === null) {
    refuse("no_repository");
    return;
  }
  // The create path mints the session's first run with the session.
  const runState = readRunState(sql, session.currentRunId as string);
  if (runState !== null && !isTerminal("run", runState)) {
    refuse("run_running");
    return;
  }
  if (host.currentBridge(session) === null) {
    refuse("no_sandbox");
    return;
  }
  if (host.lifecycleView(session, Date.now()).stop !== null) {
    refuse("stopping");
    return;
  }
  const open = sql
    .exec<{ open: number }>(
      "SELECT EXISTS(SELECT 1 FROM base_update_open WHERE requested_at > ?) AS open",
      new Date(Date.now() - BASE_UPDATE_TIMEOUT_MS).toISOString(),
    )
    .one();
  if (open.open === 1) {
    refuse("update_in_progress");
    return;
  }
  const grantId = crypto.randomUUID();
  const now = new Date().toISOString();
  sql.exec(
    "INSERT OR REPLACE INTO base_update_open (id, grant_id, requested_at) VALUES (1, ?, ?)",
    grantId,
    now,
  );
  await host.dispatch({
    kind: "base_update_requested",
    grantId,
    now,
    baseBranch: readBaseBranch(sql),
  });
}

/**
 * The bridge's report, committed. The session's base moves to the commit the
 * work now contains, so the session's diff and the checks' base comparison
 * stop counting the base's changes as the session's own; a merge left with
 * conflicts stays pending for the next generation's bridge too.
 */
export async function settleBaseUpdate(
  host: SessionHost,
  payload: ProtocolEventOf<"git.base.updated">["payload"],
): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  sql.exec("DELETE FROM base_update_open");
  const moved = payload.outcome !== "failed" && payload.outcome !== "up_to_date";
  if (moved) {
    sql.exec("UPDATE session_repository SET base_sha = COALESCE(?, base_sha)", payload.baseSha);
  }
  if (payload.outcome === "conflicts") {
    sql.exec(
      `INSERT OR REPLACE INTO pending_base_merge (id, base_sha, base_branch)
         SELECT 1, ?1, ?2 WHERE ?1 IS NOT NULL`,
      payload.baseSha,
      payload.baseBranch,
    );
  } else if (payload.outcome !== "failed") {
    sql.exec("DELETE FROM pending_base_merge");
  }
  // The bridge revoked the fetch token after its one fetch; this is the second revocation.
  await host.revokeTokens("git");
}
