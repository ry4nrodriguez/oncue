// Migration 0027: the schedule for reading GitHub's CI and review comments.
// Its row goes with the session's index row, and the sweep's due read is
// served by its index.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const NOW = "2026-11-21T12:00:00.000Z";

async function seedSession(sessionId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO task (id, workspace_id, title, created_by_user_id, created_at, updated_at)
       VALUES (?, 'ws_m27', 'Fix it', 'user_m27', ?, ?)`,
    ).bind(`task_${sessionId}`, NOW, NOW),
    env.DB.prepare(
      `INSERT INTO session_index (session_id, workspace_id, task_id, state, created_at, updated_at)
       VALUES (?, 'ws_m27', ?, 'active', ?, ?)`,
    ).bind(sessionId, `task_${sessionId}`, NOW, NOW),
  ]);
}

describe("migration 0027: feedback_watch", () => {
  it("keeps one row per session and refuses a phase it does not know", async () => {
    await seedSession("ses_m27_a");
    await env.DB.prepare(
      `INSERT INTO feedback_watch (session_id, head_sha, next_poll_at, phase, updated_at)
       VALUES ('ses_m27_a', 'abc', ?, 'ci', ?)`,
    )
      .bind(NOW, NOW)
      .run();
    expect(
      await env.DB.prepare(
        "SELECT polls, phase FROM feedback_watch WHERE session_id = 'ses_m27_a'",
      ).first(),
    ).toEqual({ polls: 0, phase: "ci" });
    await expect(
      env.DB.prepare(
        `INSERT INTO feedback_watch (session_id, head_sha, next_poll_at, phase, updated_at)
         VALUES ('ses_m27_a', 'abc', ?, 'later', ?)`,
      )
        .bind(NOW, NOW)
        .run(),
    ).rejects.toThrow();
  });

  it("refuses a row for a session that has no index row", async () => {
    await expect(
      env.DB.prepare(
        `INSERT INTO feedback_watch (session_id, head_sha, next_poll_at, phase, updated_at)
         VALUES ('ses_m27_missing', 'abc', ?, 'ci', ?)`,
      )
        .bind(NOW, NOW)
        .run(),
    ).rejects.toThrow();
  });

  it("goes when the session's index row is deleted", async () => {
    await seedSession("ses_m27_b");
    await env.DB.prepare(
      `INSERT INTO feedback_watch (session_id, head_sha, next_poll_at, phase, updated_at)
       VALUES ('ses_m27_b', 'abc', ?, 'reviews', ?)`,
    )
      .bind(NOW, NOW)
      .run();
    await env.DB.prepare("DELETE FROM session_index WHERE session_id = 'ses_m27_b'").run();
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM feedback_watch WHERE session_id = 'ses_m27_b'",
      ).first(),
    ).toEqual({ count: 0 });
  });

  it("serves the sweep's due read through its index", async () => {
    const plan = await env.DB.prepare(
      "EXPLAIN QUERY PLAN SELECT session_id FROM feedback_watch WHERE next_poll_at <= ? ORDER BY next_poll_at LIMIT 25",
    )
      .bind(NOW)
      .all<{ detail: string }>();
    expect(plan.results.some((row) => row.detail.includes("idx_feedback_watch_due"))).toBe(true);
  });
});
