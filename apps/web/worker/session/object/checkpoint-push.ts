/**
 * Record 07: the person's Push on a stopped sandbox, done by the control plane
 * from the session's hidden-ref checkpoint. The bridge is gone, but the work is
 * already on GitHub, so one commit holding the checkpoint's tree on the
 * agent's chain goes up and the branch moves to it without force
 * (`pushFromCheckpoint`). A push from a newer patch bundle, or with checks to
 * run first, still needs a sandbox (`decidePush`).
 */

import { buildEvent } from "@oncue/protocol";
import { pushFromCheckpoint } from "../../github/checkpoint-push";
import { readGitHubConfig } from "../../routes/repositories";
import type { SessionHost } from "./host";
import { commitGitRefusal, PUSH_NOT_LANDED_MESSAGE } from "./publish";
import {
  markTaskBranchPushed,
  readCloneHead,
  readRepositoryBase,
  settlePublish,
} from "./store-git";
import { readDescription } from "./store-session";
import type { SessionRow } from "./types";

/**
 * True when a stopped session's newest saved work is a hidden-ref checkpoint
 * not yet pushed: no newer patch bundle, and no push from it already made.
 * Read when a Push is decided, never per frame.
 */
export function hasUnpushedCheckpoint(sql: SqlStorage): boolean {
  const base = readRepositoryBase(sql);
  return base !== null && readCloneHead(sql, base.baseSha).checkpoint !== null && !newerBundle(sql);
}

/** The newest checkpoint is a patch bundle, whose work the hidden ref does not hold. */
function newerBundle(sql: SqlStorage): boolean {
  const row = sql
    .exec<{ kind: string }>("SELECT kind FROM checkpoint ORDER BY rowid DESC LIMIT 1")
    .toArray()[0];
  return row?.kind === "patch_bundle";
}

/** The commit's first line: the agent's title, else the session's, else a plain one. */
export function messageFor(sql: SqlStorage, session: SessionRow): string {
  const title = (readDescription(sql)?.title ?? session.title ?? "")
    .trim()
    .split("\n", 1)[0] as string;
  return title === "" ? "Update from OnCue" : title;
}

/**
 * Pushes the hidden-ref checkpoint to `branch` for the push `pushId` the
 * caller has committed as requested, then settles it: `git.push.from_checkpoint`
 * and the pull request's update on success, `push_not_landed` otherwise.
 */
export async function pushSavedCheckpoint(
  host: SessionHost,
  session: SessionRow,
  pushId: string,
  branch: string,
  runId: string,
): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const repository = sql
    .exec<{ installation_id: number; repository_id: number; full_name: string; base_sha: string }>(
      "SELECT installation_id, repository_id, full_name, base_sha FROM session_repository LIMIT 1",
    )
    .one();
  const head = readCloneHead(sql, repository.base_sha);
  const checkpoint = head.checkpoint as { readonly ref: string; readonly chainSha: string };
  const author = sql
    .exec<{ author_name: string; author_email: string }>(
      "SELECT author_name, author_email FROM session_commit_identity WHERE id = 1",
    )
    .toArray()[0];
  const config = await readGitHubConfig(host.objectEnv);
  const outcome =
    config.kind !== "configured"
      ? ({ kind: "failed", step: "token", status: null } as const)
      : await pushFromCheckpoint(config.appDeps, {
          installationId: repository.installation_id,
          repositoryId: repository.repository_id,
          fullName: repository.full_name,
          branch,
          checkpointSha: head.headSha,
          chainSha: checkpoint.chainSha,
          message: messageFor(sql, session),
          author:
            author === undefined ? null : { name: author.author_name, email: author.author_email },
        });
  // GitHub was awaited with the input gate open: commit against the session as it is now.
  const now = new Date().toISOString();
  const current = host.readSession() as SessionRow;
  if (outcome.kind !== "pushed") {
    settlePublish(sql, pushId, "failed", null);
    commitGitRefusal(
      host,
      current,
      "push",
      "user",
      "push_not_landed",
      PUSH_NOT_LANDED_MESSAGE,
      pushId,
    );
    return;
  }
  const pushed = buildEvent("git.push.from_checkpoint", {
    eventId: crypto.randomUUID(),
    sessionId: current.id,
    runId,
    sandboxGeneration: current.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: { pushId, branch, headSha: outcome.headSha, checkpointSha: head.headSha },
  });
  host.commitControlEvents(current, [pushed], now, () => {
    settlePublish(sql, pushId, "pushed", outcome.headSha);
    markTaskBranchPushed(sql);
    // The next generation clones the branch at this commit, which holds the
    // checkpoint's work; the hidden ref is no longer the newest copy.
    sql.exec(
      "UPDATE hidden_checkpoint SET published_sha = ? WHERE checkpoint_id = (SELECT id FROM checkpoint WHERE kind = 'checkpoint_ref' ORDER BY rowid DESC LIMIT 1)",
      outcome.headSha,
    );
  });
  host.notePushedHead(current, outcome.headSha);
  await host.maybeOpenPullRequest(current, "after_push");
}
