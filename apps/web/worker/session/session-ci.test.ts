// Records 07 and 14: GitHub's CI for the session's branch, through the real
// object and the GitHub double. The reconcile is the only writer; a poke, a
// push, the cron, and Refresh only ask for it. CI never touches a run's
// outcome or OnCue's own verification.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  eventsOfType,
  openClient,
  quietRepositoryWorld,
  REPOSITORY,
  registerSessionWorlds,
  runRowOf,
  type SessionWorld,
  sessionOnRealDriver,
  TASK_BRANCH,
  type TestBridge,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import { FEEDBACK_MIN_INTERVAL_MS, MAX_CI_EVENTS_PER_HEAD, MAX_CI_HEADS } from "./object/feedback";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const HEAD = "d".repeat(40);
const FULL_NAME = REPOSITORY.fullName;
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const WITH_PULL_REQUEST = {
  repository: { ...REPOSITORY, baseBranch: "main", appOrigin: "https://oncue.example" },
};

function command(type: string, payload: Record<string, unknown>, commandId: string) {
  return {
    type,
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload,
  };
}

/** Presses Push and reports it landed at `head`, as the bridge does; GitHub's branch moves there too. */
async function pushedAt(world: SessionWorld, bridge: TestBridge, head = HEAD): Promise<void> {
  const before = bridge.grants("push").length;
  const client = await openClient(world);
  await client.send(command("git.push", {}, `cmd_push_${before}`));
  await waitFor(() => bridge.grants("push").length === before + 1, "the push grant");
  const pushId = String((bridge.grants("push")[before] as { grantId: string }).grantId);
  bridge.send(
    bridge.event("git.push.completed", {
      runId: "run_1",
      payload: { pushId, branch: TASK_BRANCH, headSha: head, remoteSha: head },
    }),
  );
  bridge.send(
    bridge.event("repository.checkpointed", {
      runId: "run_1",
      payload: {
        checkpointId: `ckpt_${before}`,
        kind: "branch_push",
        headSha: head,
        bundle: null,
        reason: "user_requested",
      },
    }),
  );
  await waitFor(
    async () => (await eventsOfType(world.stub, "git.push.completed")).length === before + 1,
    "the push",
  );
  world.github.setRef(FULL_NAME, TASK_BRANCH, head);
}

async function reconcile(world: SessionWorld): Promise<Record<string, unknown>> {
  const answer = await world.stub.fetch("https://session/internal/feedback/reconcile", {
    method: "POST",
  });
  return (await answer.json()) as Record<string, unknown>;
}

async function observed(world: SessionWorld): Promise<Array<Record<string, unknown>>> {
  return (await eventsOfType(world.stub, "ci.observed")).map(
    (event) => (event as { payload: Record<string, unknown> }).payload,
  );
}

async function readFailures(world: SessionWorld): Promise<string[]> {
  return (await eventsOfType(world.stub, "ci.read_failed")).map((event) =>
    String((event as { payload: { reason: string } }).payload.reason),
  );
}

/** Lets the next read run now, as if the least interval had passed. */
async function forgetLastRead(world: SessionWorld): Promise<void> {
  await runInDurableObject(world.stub, (_instance, state) => {
    state.storage.sql.exec("UPDATE feedback_state SET last_read_at_ms = 0");
  });
}

async function watchRow(sessionId: string) {
  return env.DB.prepare(
    "SELECT head_sha, polls, phase, next_poll_at FROM feedback_watch WHERE session_id = ?",
  )
    .bind(sessionId)
    .first<{ head_sha: string; polls: number; phase: string; next_poll_at: string }>();
}

const failing = [
  {
    id: 11,
    name: "test",
    status: "completed",
    conclusion: "failure",
    completedAt: LONG_AGO,
    app: { id: 77, slug: "other-ci" },
  },
  { id: 12, name: "lint", status: "completed", conclusion: "success", completedAt: LONG_AGO },
];

describe("reading GitHub's CI for the session's branch", () => {
  it("records what GitHub reports for the pushed head, as GitHub's and pushed by OnCue", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_observed");
    await pushedAt(world, bridge);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);

    expect(await reconcile(world)).toEqual({ kind: "observed" });

    const [payload] = await observed(world);
    expect(payload).toMatchObject({
      headSha: HEAD,
      pushedBy: "oncue",
      source: "schedule",
      settled: true,
      truncated: false,
      counts: { total: 2, completed: 2, passed: 1, failed: 1, unknown: 0 },
    });
    const checks = (payload?.checks ?? []) as Array<{ name: string }>;
    expect(checks.map((check) => check.name)).toEqual(["test", "lint"]);
    // GitHub's result never becomes OnCue's.
    expect(await eventsOfType(world.stub, "verification.result")).toEqual([]);
    expect((await runRowOf(world.stub, "run_1")).outcome).not.toBe("failed");
    // The token was read-only, for this repository, and revoked.
    const minted = world.github.calls.filter((call) => call.tokenNarrowing !== undefined).at(-1);
    expect(Object.values(minted?.tokenNarrowing?.permissions ?? {})).toEqual(
      expect.arrayContaining(["read"]),
    );
    expect(Object.values(minted?.tokenNarrowing?.permissions ?? {}).includes("write")).toBe(false);
    expect(minted?.tokenNarrowing?.repositoryIds).toEqual([REPOSITORY.repositoryId]);
    expect(world.github.calls.at(-1)?.tokenRevoked).toBe(true);
  });

  it("commits nothing when nothing changed, and again when a run did", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_unchanged");
    await pushedAt(world, bridge);
    world.github.setCheckRuns(FULL_NAME, HEAD, [
      { id: 11, name: "test", status: "in_progress", conclusion: null },
    ]);
    expect(await reconcile(world)).toEqual({ kind: "observed" });
    expect(await reconcile(world)).toEqual({ kind: "unchanged" });
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    expect(await reconcile(world)).toEqual({ kind: "observed" });
    const payloads = await observed(world);
    expect(payloads.map((payload) => payload.settled)).toEqual([false, true]);
  });

  it("names a head someone else pushed as theirs", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_other");
    await pushedAt(world, bridge);
    const theirs = "e".repeat(40);
    world.github.setRef(FULL_NAME, TASK_BRANCH, theirs);
    world.github.setCheckRuns(FULL_NAME, theirs, failing);
    await reconcile(world);
    expect((await observed(world))[0]).toMatchObject({ headSha: theirs, pushedBy: "other" });
  });

  it("names a head as someone else's when this session never pushed one", async () => {
    const { world } = await quietRepositoryWorld("sess_ci_never_pushed");
    world.github.setRef(FULL_NAME, TASK_BRANCH, HEAD);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    await reconcile(world);
    expect((await observed(world))[0]).toMatchObject({ pushedBy: "other" });
  });

  it("reads nothing for an object that holds no session", async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName("sess_ci_nobody"));
    const answer = await stub.fetch("https://session/internal/feedback/reconcile", {
      method: "POST",
    });
    expect(await answer.json()).toEqual({ kind: "skipped", reason: "no_session" });
  });

  it("says once that the App lacks the Checks permission, and clears it when a read works", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_permission");
    await pushedAt(world, bridge);
    world.github.setGrantedPermissions(["contents", "pull_requests"]);
    expect(await reconcile(world)).toEqual({ kind: "read_failed" });
    expect(await reconcile(world)).toEqual({ kind: "read_failed" });
    expect(await readFailures(world)).toEqual(["checks_permission_missing"]);
    world.github.setGrantedPermissions(null);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    expect(await reconcile(world)).toEqual({ kind: "observed" });
    // The same result again is unchanged, now that the failure is cleared.
    expect(await reconcile(world)).toEqual({ kind: "unchanged" });
  });

  it("says when the branch is gone from GitHub or no token can be minted", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_gone");
    await pushedAt(world, bridge);
    world.github.deleteRef(FULL_NAME, TASK_BRANCH);
    await reconcile(world);
    world.github.setRef(FULL_NAME, TASK_BRANCH, HEAD);
    world.github.setMode("token_mint_fails");
    await reconcile(world);
    expect(await readFailures(world)).toEqual(["branch_missing", "checks_unreadable"]);
  });

  it("reads nothing before the branch is pushed, or once the pull request is finished", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_skips", WITH_PULL_REQUEST);
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO task_branch_ref (id, pushed) VALUES (1, 0)");
    });
    expect(await reconcile(world)).toEqual({ kind: "skipped", reason: "not_pushed" });
    await pushedAt(world, bridge);
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE pull_request SET state = 'merged', number = 9");
    });
    expect(await reconcile(world)).toEqual({ kind: "skipped", reason: "pull_request_finished" });
    expect(await watchRow("sess_ci_skips")).toBeNull();
  });

  it("reads nothing for a session with no repository, or once it is archived", async () => {
    const world = await sessionOnRealDriver("sess_ci_no_repo");
    expect(await reconcile(world)).toEqual({ kind: "skipped", reason: "not_pushed" });
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE session SET state = 'archived'");
    });
    expect(await reconcile(world)).toEqual({ kind: "skipped", reason: "not_active" });
    const poke = await world.stub.fetch("https://session/internal/feedback/poke", {
      method: "POST",
    });
    expect(await poke.json()).toEqual({ kind: "skipped" });
  });

  it("reads nothing when GitHub is not configured here", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_unconfigured");
    await pushedAt(world, bridge);
    await runInDurableObject(world.stub, (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, { ONCUE_GITHUB_APP_ID: "" });
    });
    expect(await reconcile(world)).toEqual({ kind: "skipped", reason: "github_unconfigured" });
  });

  it("bounds the events one head commits, then commits only its settling", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_bound");
    await pushedAt(world, bridge);
    for (let index = 0; index < MAX_CI_EVENTS_PER_HEAD + 2; index += 1) {
      world.github.setCheckRuns(FULL_NAME, HEAD, [
        { id: 11, name: `step ${index}`, status: "in_progress", conclusion: null },
      ]);
      await reconcile(world);
    }
    expect(await observed(world)).toHaveLength(MAX_CI_EVENTS_PER_HEAD);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    await reconcile(world);
    expect(await observed(world)).toHaveLength(MAX_CI_EVENTS_PER_HEAD + 1);
  });

  it("keeps the newest five heads", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_heads");
    await pushedAt(world, bridge);
    for (let index = 0; index < MAX_CI_HEADS + 2; index += 1) {
      const head = String(index).repeat(40);
      world.github.setRef(FULL_NAME, TASK_BRANCH, head);
      world.github.setCheckRuns(FULL_NAME, head, failing);
      await reconcile(world);
    }
    const kept = await runInDurableObject(world.stub, (_instance, state) => ({
      heads: [...state.storage.sql.exec("SELECT head_sha FROM ci_head")].length,
      checks: [...state.storage.sql.exec("SELECT DISTINCT head_sha FROM ci_check")].length,
    }));
    expect(kept).toEqual({ heads: MAX_CI_HEADS, checks: MAX_CI_HEADS });
  });
});

describe("what asks for a read", () => {
  it("a landed push schedules a read a minute on, in memory and in D1", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_push");
    await pushedAt(world, bridge);
    await waitFor(async () => (await watchRow("sess_ci_push")) !== null, "the schedule row");
    expect(await watchRow("sess_ci_push")).toMatchObject({ head_sha: HEAD, polls: 0, phase: "ci" });
    const due = await runInDurableObject(world.stub, (instance) => instance.feedbackDueAtMs);
    expect(due).toBeGreaterThan(Date.now());
  });

  it("a read moves D1's schedule on, and a settled head goes on to review comments", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_schedule", WITH_PULL_REQUEST);
    await pushedAt(world, bridge);
    world.github.setCheckRuns(FULL_NAME, HEAD, [
      { id: 11, name: "test", status: "queued", conclusion: null },
    ]);
    await reconcile(world);
    expect(await watchRow("sess_ci_schedule")).toMatchObject({ polls: 1, phase: "ci" });
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE pull_request SET number = 12");
    });
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    await reconcile(world);
    expect(await watchRow("sess_ci_schedule")).toMatchObject({ polls: 2, phase: "reviews" });
  });

  it("a settled head with no pull request ends the schedule", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_no_pr");
    await pushedAt(world, bridge);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    await reconcile(world);
    expect(await watchRow("sess_ci_no_pr")).toBeNull();
  });

  it("a failed read keeps the schedule on the head it follows", async () => {
    const { world, bridge } = await quietRepositoryWorld(
      "sess_ci_failed_schedule",
      WITH_PULL_REQUEST,
    );
    await pushedAt(world, bridge);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    await reconcile(world);
    world.github.setMode("token_mint_fails");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE pull_request SET number = 12");
    });
    await reconcile(world);
    expect(await watchRow("sess_ci_failed_schedule")).toMatchObject({ head_sha: HEAD, polls: 2 });
  });

  it("a poke waits for the least interval and runs from the alarm", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_poke");
    await pushedAt(world, bridge);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    await reconcile(world);
    const before = Date.now();
    const poke = await world.stub.fetch("https://session/internal/feedback/poke", {
      method: "POST",
    });
    expect(await poke.json()).toEqual({ kind: "scheduled" });
    const due = await runInDurableObject(world.stub, (instance) => instance.feedbackDueAtMs);
    expect(due).toBeGreaterThanOrEqual(before + FEEDBACK_MIN_INTERVAL_MS - 1_000);
    // Not due yet: the alarm reads nothing.
    await runInDurableObject(world.stub, (instance) => instance.runDueFeedback());
    world.github.setCheckRuns(FULL_NAME, HEAD, [
      { id: 11, name: "test", status: "completed", conclusion: "success", completedAt: LONG_AGO },
    ]);
    await runInDurableObject(world.stub, async (instance) => {
      instance.feedbackDueAtMs = Date.now() - 1;
      await instance.alarm();
    });
    const last = (await observed(world)).at(-1);
    expect(last).toMatchObject({ source: "webhook", counts: { passed: 1 } });
    expect(await runInDurableObject(world.stub, (instance) => instance.feedbackDueAtMs)).toBeNull();
  });

  it("Refresh reads at once, and within the least interval waits for it", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_refresh");
    await pushedAt(world, bridge);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    await forgetLastRead(world);
    const client = await openClient(world);
    await client.send(command("feedback.refresh", {}, "cmd_refresh_1"));
    await waitFor(async () => (await observed(world)).length === 1, "the read");
    expect((await observed(world))[0]).toMatchObject({ source: "refresh" });
    await runInDurableObject(world.stub, (instance) => {
      instance.feedbackDueAtMs = null;
    });
    await client.send(command("feedback.refresh", {}, "cmd_refresh_2"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "command.acknowledged")).length >= 2,
      "the second refresh's answer",
    );
    await waitFor(
      async () =>
        (await runInDurableObject(world.stub, (instance) => instance.feedbackDueAtMs)) !== null,
      "the deferred read",
    );
    expect(await observed(world)).toHaveLength(1);
  });

  it("an earlier ask keeps its earlier time", async () => {
    const { world } = await quietRepositoryWorld("sess_ci_earliest");
    await runInDurableObject(world.stub, async (instance) => {
      instance.feedbackDueAtMs = 1_000;
      await instance.pokeFeedback();
      expect(instance.feedbackDueAtMs).toBe(1_000);
    });
  });
});

describe("the schedule's D1 write", () => {
  it("logs and goes on when D1 refuses it", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_ci_d1", WITH_PULL_REQUEST);
    await pushedAt(world, bridge);
    world.github.setCheckRuns(FULL_NAME, HEAD, failing);
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await env.DB.prepare("DELETE FROM session_index WHERE session_id = 'sess_ci_d1'").run();
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE pull_request SET number = 12");
    });
    expect(await reconcile(world)).toEqual({ kind: "observed" });
    expect(logged.mock.calls.some(([line]) => String(line).includes("watch_write_failed"))).toBe(
      true,
    );
    logged.mockRestore();
  });
});
