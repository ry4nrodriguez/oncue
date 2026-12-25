/**
 * The cron's part in reading GitHub's CI and review comments (records 07 and
 * 14): sessions whose next read is due in D1's `feedback_watch` are asked to
 * read (`/internal/feedback/reconcile`). Webhooks are the fast path; this is
 * what still reads when a delivery was missed or never sent.
 *
 * Each due row is claimed first, moved `FEEDBACK_CLAIM_MS` on, so a session
 * that cannot be reached is asked again at most that often; the session
 * writes its own next time once it has read. At most
 * `FEEDBACK_SWEEP_LIMIT` sessions a tick, one subrequest each, so the sweep
 * stays inside a Worker invocation's subrequest limit.
 */

/** The most sessions one tick asks to read. */
export const FEEDBACK_SWEEP_LIMIT = 25;
/** How far a claimed row moves on before it is due again. */
export const FEEDBACK_CLAIM_MS = 30 * 60_000;

export async function sweepFeedbackWatch(
  db: D1Database,
  reconcile: (sessionId: string) => Promise<boolean>,
  now: Date,
): Promise<{ readonly due: number; readonly reached: number }> {
  const due = await db
    .prepare(
      "SELECT session_id FROM feedback_watch WHERE next_poll_at <= ? ORDER BY next_poll_at LIMIT ?",
    )
    .bind(now.toISOString(), FEEDBACK_SWEEP_LIMIT)
    .all<{ readonly session_id: string }>();
  const claimedUntil = new Date(now.getTime() + FEEDBACK_CLAIM_MS).toISOString();
  let reached = 0;
  for (const row of due.results) {
    await db
      .prepare("UPDATE feedback_watch SET next_poll_at = ?, updated_at = ? WHERE session_id = ?")
      .bind(claimedUntil, now.toISOString(), row.session_id)
      .run();
    if (await reconcile(row.session_id)) {
      reached += 1;
    }
  }
  return { due: due.results.length, reached };
}

/** The real sessions' reconcile, as the cron calls it. Resolves false when the object could not be reached. */
export function realFeedbackReconcile(
  env: Pick<Env, "SESSION">,
): (sessionId: string) => Promise<boolean> {
  return async (sessionId) => {
    try {
      const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
      const answer = await stub.fetch("https://session/internal/feedback/reconcile", {
        method: "POST",
      });
      return answer.ok;
    } catch {
      return false;
    }
  };
}
