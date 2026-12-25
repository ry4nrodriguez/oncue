/**
 * Record 07: the person's cleanup button. Once the session's pull request is
 * merged or closed, the control plane deletes the branch the session made and
 * its hidden checkpoint ref on GitHub (`deleteSessionBranch`). Never
 * automatic, never a branch the person chose to work on, and never a branch
 * someone pushed to after the session did. The event `git.branch.deleted` is
 * the session's record of it; when it does nothing, `git.action.refused` says
 * why.
 */

import { buildEvent } from "@oncue/protocol";
import { deleteSessionBranch } from "../../github/branch-cleanup";
import { readGitHubConfig } from "../../routes/repositories";
import { readExistingBranch } from "./existing-branch";
import type { SessionHost } from "./host";
import { commitGitRefusal } from "./publish";
import { checkpointRefOf, pushedTaskBranch, readLatestPush, readRepositoryBase } from "./store-git";
import type { SessionRow } from "./types";

/** The sentence the timeline shows for each cleanup the object did not do. */
export const CLEANUP_REFUSAL_MESSAGE = {
  no_repository: "OnCue did not delete a branch: this session has no repository.",
  not_session_branch:
    "OnCue did not delete the branch: the session did not create it. Delete it on GitHub if you want it gone.",
  not_pushed: "OnCue did not delete a branch: the session never pushed one.",
  pull_request_open:
    "OnCue did not delete the branch: GitHub does not say its pull request is merged or closed.",
  default_branch: "OnCue did not delete the branch: it is the repository's default branch.",
  branch_moved:
    "OnCue did not delete the branch: someone pushed to it after the session did. Delete it on GitHub if you want it gone.",
  github_unconfigured: "OnCue did not delete the branch: the GitHub App is not configured.",
  github_failed: "OnCue did not delete the branch: GitHub did not answer as expected. Try again.",
} as const;

type CleanupRefusal = keyof typeof CLEANUP_REFUSAL_MESSAGE;

export async function cleanUpBranch(host: SessionHost, session: SessionRow): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const refuse = (reason: CleanupRefusal): void =>
    commitGitRefusal(
      host,
      host.readSession() as SessionRow,
      "cleanup",
      "user",
      reason,
      CLEANUP_REFUSAL_MESSAGE[reason],
    );
  const repository = readRepositoryBase(sql);
  if (repository === null) {
    refuse("no_repository");
    return;
  }
  if (readExistingBranch(sql) !== null) {
    refuse("not_session_branch");
    return;
  }
  const branch = pushedTaskBranch(sql, repository.taskBranch);
  // One row always: the number is null with no pull request, or none opened yet.
  const pull = sql
    .exec<{ number: number | null }>(
      "SELECT (SELECT number FROM pull_request WHERE id = 1) AS number",
    )
    .one();
  if (branch === null) {
    refuse("not_pushed");
    return;
  }
  if (pull.number === null) {
    refuse("pull_request_open");
    return;
  }
  const config = await readGitHubConfig(host.objectEnv);
  if (config.kind !== "configured") {
    refuse("github_unconfigured");
    return;
  }
  const ids = sql
    .exec<{ installation_id: number; repository_id: number; full_name: string }>(
      "SELECT installation_id, repository_id, full_name FROM session_repository LIMIT 1",
    )
    .one();
  const outcome = await deleteSessionBranch(config.appDeps, {
    installationId: ids.installation_id,
    repositoryId: ids.repository_id,
    fullName: ids.full_name,
    branch,
    pullNumber: pull.number,
    // With no push on record (an older session), nothing matches the tip, so nothing is deleted.
    lastPushedSha: readLatestPush(sql)?.headSha ?? null,
    checkpointRef: checkpointRefOf(session.id),
  });
  if (outcome.kind === "refused") {
    refuse(outcome.reason);
    return;
  }
  if (outcome.kind === "failed") {
    refuse("github_failed");
    return;
  }
  // GitHub was awaited with the input gate open: commit against the session as it is now.
  const current = host.readSession() as SessionRow;
  const now = new Date().toISOString();
  const deleted = buildEvent("git.branch.deleted", {
    eventId: crypto.randomUUID(),
    sessionId: current.id,
    runId: null,
    sandboxGeneration: current.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: {
      branch,
      branchDeleted: outcome.branchDeleted,
      checkpointRefDeleted: outcome.checkpointRefDeleted,
    },
  });
  host.commitControlEvents(current, [deleted], now, () => undefined);
}
