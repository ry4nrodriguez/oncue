// The cron's sweep of D1's feedback schedule: only due rows, at most a tick's
// fill, each claimed before its session is asked, an unreachable one too.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FEEDBACK_CLAIM_MS,
  FEEDBACK_SWEEP_LIMIT,
  realFeedbackReconcile,
  sweepFeedbackWatch,
} from "./feedback-sweep";

const NOW = new Date("2026-11-21T12:00:00.000Z");

async function watched(sessionId: string, nextPollAt: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO task (id, workspace_id, title, created_by_user_id, created_at, updated_at)
       VALUES (?, 'ws_sweep', 't', 'u', ?, ?)`,
    ).bind(`task_${sessionId}`, NOW.toISOString(), NOW.toISOString()),
    env.DB.prepare(
      `INSERT INTO session_index (session_id, workspace_id, task_id, state, created_at, updated_at)
       VALUES (?, 'ws_sweep', ?, 'active', ?, ?)`,
    ).bind(sessionId, `task_${sessionId}`, NOW.toISOString(), NOW.toISOString()),
    env.DB.prepare(
      `INSERT INTO feedback_watch (session_id, head_sha, next_poll_at, phase, updated_at)
       VALUES (?, 'abc', ?, 'ci', ?)`,
    ).bind(sessionId, nextPollAt, NOW.toISOString()),
  ]);
}

async function nextPollAt(sessionId: string): Promise<string | undefined> {
  return (
    await env.DB.prepare("SELECT next_poll_at FROM feedback_watch WHERE session_id = ?")
      .bind(sessionId)
      .first<{ next_poll_at: string }>()
  )?.next_poll_at;
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM feedback_watch").run();
  await env.DB.prepare("DELETE FROM session_index WHERE workspace_id = 'ws_sweep'").run();
  await env.DB.prepare("DELETE FROM task WHERE workspace_id = 'ws_sweep'").run();
});

describe("sweepFeedbackWatch", () => {
  it("asks only the due sessions, earliest first, and claims each first", async () => {
    await watched("ses_due_late", "2026-11-21T11:59:00.000Z");
    await watched("ses_due_early", "2026-11-21T11:00:00.000Z");
    await watched("ses_not_due", "2026-11-21T12:00:01.000Z");
    const asked: string[] = [];
    const claimed: (string | undefined)[] = [];
    const result = await sweepFeedbackWatch(
      env.DB,
      async (sessionId) => {
        asked.push(sessionId);
        claimed.push(await nextPollAt(sessionId));
        return sessionId !== "ses_due_late";
      },
      NOW,
    );
    expect(asked).toEqual(["ses_due_early", "ses_due_late"]);
    const claimedUntil = new Date(NOW.getTime() + FEEDBACK_CLAIM_MS).toISOString();
    expect(claimed).toEqual([claimedUntil, claimedUntil]);
    expect(result).toEqual({ due: 2, reached: 1 });
    expect(await nextPollAt("ses_not_due")).toBe("2026-11-21T12:00:01.000Z");
  });

  it("asks at most a tick's fill", async () => {
    for (let index = 0; index < FEEDBACK_SWEEP_LIMIT + 2; index += 1) {
      await watched(`ses_fill_${index}`, "2026-11-21T11:00:00.000Z");
    }
    const result = await sweepFeedbackWatch(env.DB, async () => true, NOW);
    expect(result.due).toBe(FEEDBACK_SWEEP_LIMIT);
  });
});

describe("realFeedbackReconcile", () => {
  it("answers whether the session's object answered", async () => {
    const reachable = realFeedbackReconcile({
      SESSION: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: async () => new Response("{}", { status: 200 }) }),
      } as unknown as DurableObjectNamespace,
    } as Pick<Env, "SESSION">);
    expect(await reachable("ses_1")).toBe(true);
    const failing = realFeedbackReconcile({
      SESSION: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async () => {
            throw new Error("unreachable");
          },
        }),
      } as unknown as DurableObjectNamespace,
    } as Pick<Env, "SESSION">);
    expect(await failing("ses_1")).toBe(false);
  });
});
