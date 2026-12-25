// The task branch a deleted session leaves on GitHub, remembered on the
// deletion receipt as a hash for a few days (record 19, "The job").
//
// The `push` webhook decides whether the App pushed outside every session's
// branch from `session_index`, and the receipt removes that row while the
// branch stays. A delivery that arrives after the receipt would then read as a
// foreign push and lock down every session of the repository, so the webhook
// asks here first.

/**
 * How long a released branch is remembered. Long enough for a delayed or
 * redelivered push delivery; short, because for that long the App's own push
 * to this ref is not treated as an incident.
 */
export const RELEASED_REF_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/** SHA-256 over the repository's GitHub id and the full ref, so the receipt holds no branch name. */
export async function releasedRefHash(githubRepositoryId: number, ref: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${githubRepositoryId}\n${ref}`),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The hashes for the refs a session being deleted holds, read from its index
 * row before the receipt removes it: its task branch, null when it has none,
 * and its hidden checkpoint ref (record 07). Both null with no repository.
 */
export async function readReleasedRefHashes(
  db: D1Database,
  sessionId: string,
  workspaceId: string,
): Promise<{ readonly branch: string | null; readonly checkpoint: string | null }> {
  const row = await db
    .prepare(
      `SELECT si.task_branch AS task_branch, rc.github_repository_id AS github_repository_id
         FROM session_index AS si
         JOIN repository_connection AS rc
           ON rc.repository_connection_id = si.repository_connection_id
        WHERE si.session_id = ? AND si.workspace_id = ?`,
    )
    .bind(sessionId, workspaceId)
    .first<{ task_branch: string | null; github_repository_id: number }>();
  if (row === null) {
    return { branch: null, checkpoint: null };
  }
  return {
    branch:
      row.task_branch === null
        ? null
        : await releasedRefHash(row.github_repository_id, `refs/heads/${row.task_branch}`),
    checkpoint: await releasedRefHash(
      row.github_repository_id,
      `refs/oncue/checkpoints/${sessionId}`,
    ),
  };
}

/** Whether a session deleted within the window pushed to this ref. One lookup on the partial index. */
export async function wasReleasedRef(
  db: D1Database,
  githubRepositoryId: number,
  ref: string,
  now: Date,
): Promise<boolean> {
  // Two lookups, one on each partial index: the branch's hash and the hidden ref's.
  const row = await db
    .prepare(
      `SELECT 1 AS found FROM deletion_request
        WHERE released_ref_hash = ?1 AND completed_at > ?2
       UNION ALL
       SELECT 1 AS found FROM deletion_request
        WHERE released_checkpoint_ref_hash = ?1 AND completed_at > ?2
       LIMIT 1`,
    )
    .bind(
      await releasedRefHash(githubRepositoryId, ref),
      new Date(now.getTime() - RELEASED_REF_WINDOW_MS).toISOString(),
    )
    .first<{ found: number }>();
  return row !== null;
}

/** Blanks the hashes past the window, so a receipt ends up holding identifiers and times only. */
export async function forgetReleasedRefs(db: D1Database, now: Date): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE deletion_request SET released_ref_hash = NULL, released_checkpoint_ref_hash = NULL
        WHERE (released_ref_hash IS NOT NULL OR released_checkpoint_ref_hash IS NOT NULL)
          AND completed_at <= ?`,
    )
    .bind(new Date(now.getTime() - RELEASED_REF_WINDOW_MS).toISOString())
    .run();
  return result.meta.changes;
}
