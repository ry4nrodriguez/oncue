// `pull_request.described` at the object's boundary (record 07): text with no
// authority, admitted only while its run is live, bounded per run, and never a
// reason to push or open anything.

import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { SUMMARY_END, SUMMARY_START, VERIFICATION_START } from "../github/pull-requests";
import {
  eventsOfType,
  finishRun,
  openClient,
  quietRepositoryWorld,
  REPOSITORY,
  registerSessionWorlds,
  runRowOf,
  runStartCommand,
  type SessionWorld,
  settle,
  TASK_BRANCH,
  type TestBridge,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import type { SessionHost } from "./object/host";
import { maybeOpenPullRequest, REWRITE_FAILED_MESSAGE } from "./object/pull-request";
import type { SessionRow } from "./object/types";
import { MAX_COMMITS_PER_RUN, MAX_DESCRIPTIONS_PER_RUN } from "./pr-description";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const HEAD = "c".repeat(40);
const UNNAMED = { ...REPOSITORY, taskBranch: null };
const WITH_PULL_REQUEST = {
  repository: { ...REPOSITORY, baseBranch: "main", appOrigin: "https://oncue.example" },
};

/** The Push button (record 07); `pull_request` is the Create PR button. */
function setPolicy(
  commandId: string,
  button: "manual" | "auto_after_verification" | "pull_request",
) {
  return {
    type: button === "pull_request" ? "pull_request.open" : "git.push",
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}

function describedFrame(
  bridge: TestBridge,
  runId: string,
  payload: { title?: string | null; body?: string | null; branchName?: string | null },
) {
  return bridge.event("pull_request.described", {
    runId,
    payload: { title: null, body: null, branchName: null, ...payload },
  });
}

/** A second run on a quiet session, with the agent's description sent while it runs. */
async function describedRun(
  world: SessionWorld,
  bridge: TestBridge,
  payload: Parameters<typeof describedFrame>[2],
): Promise<string> {
  const client = await openClient(world);
  await client.send(runStartCommand("cmd_run_2", "msg_run_2", "Now fix the typo."));
  await waitFor(() => bridge.commands("run.start").length === 2, "the next run");
  const runId = String(bridge.commands("run.start")[1]?.runId);
  bridge.send(bridge.event("run.started", { runId }));
  bridge.send(describedFrame(bridge, runId, payload));
  await waitFor(
    async () => (await eventsOfType(world.stub, "pull_request.described")).length >= 1,
    "the description",
  );
  await finishRun(world, bridge, runId);
  return runId;
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** The agent's own commit, as the bridge reports one made through `git_commit`. */
function committedFrame(bridge: TestBridge, runId: string, sha: string, parentSha: string) {
  return bridge.event("git.committed", {
    runId,
    payload: {
      commitSha: sha,
      parentSha,
      branch: "main",
      message: "Fix the typo\n\nIt was wrong.",
      authorType: "agent",
      authorName: "OnCue",
      committedAt: WORLD_TIME,
      files: [{ path: "README.md", status: "modified", additions: 1, deletions: 1 }],
      additions: 1,
      deletions: 1,
      verificationState: "none",
      policy: { policyVersion: 1, rule: "auto_commit", approvalId: null },
    },
  });
}

async function setRunState(world: SessionWorld, runId: string, state: string) {
  await runInDurableObject(world.stub, (_instance, s) => {
    s.storage.sql.exec("UPDATE run SET state = ? WHERE id = ?", state, runId);
  });
}

async function descriptionRow(world: SessionWorld) {
  return runInDurableObject(world.stub, (_instance, state) => [
    ...state.storage.sql.exec<Record<string, string | number | null>>(
      "SELECT title, body, branch_name, version, applied_version FROM pull_request_description",
    ),
  ]);
}

describe("pull_request.described", () => {
  it("is stored while its run runs, pushes nothing, and keeps the latest value of each field", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_described_stored");
    const client = await openClient(world);
    await client.send(runStartCommand("cmd_run_2", "msg_run_2", "Now fix the typo."));
    await waitFor(() => bridge.commands("run.start").length === 2, "the next run");
    const runId = String(bridge.commands("run.start")[1]?.runId);
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(describedFrame(bridge, runId, { title: "Fix the typo", body: "First." }));
    bridge.send(describedFrame(bridge, runId, { body: "Second." }));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.described")).length === 2,
      "both descriptions",
    );
    expect(await descriptionRow(world)).toEqual([
      { title: "Fix the typo", body: "Second.", branch_name: null, version: 2, applied_version: 0 },
    ]);
    expect(bridge.grants("push")).toEqual([]);
    expect(world.github.pullRequests).toEqual([]);
  });

  it("is refused, and never stored, when its run is not running or not the session's", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_described_refused");
    // run_1 has ended.
    bridge.send(describedFrame(bridge, "run_1", { title: "Late" }));
    bridge.send(describedFrame(bridge, "run_other", { title: "Elsewhere" }));
    await settle();
    expect(await eventsOfType(world.stub, "pull_request.described")).toEqual([]);
    expect(await descriptionRow(world)).toEqual([]);
  });

  it(`admits at most ${MAX_DESCRIPTIONS_PER_RUN} a run`, async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_described_bounded");
    const client = await openClient(world);
    await client.send(runStartCommand("cmd_run_2", "msg_run_2", "Now fix the typo."));
    await waitFor(() => bridge.commands("run.start").length === 2, "the next run");
    const runId = String(bridge.commands("run.start")[1]?.runId);
    bridge.send(bridge.event("run.started", { runId }));
    for (let index = 0; index <= MAX_DESCRIPTIONS_PER_RUN; index += 1) {
      bridge.send(describedFrame(bridge, runId, { title: `Title ${index}` }));
    }
    await waitFor(
      async () =>
        (await eventsOfType(world.stub, "pull_request.described")).length ===
        MAX_DESCRIPTIONS_PER_RUN,
      "the bounded descriptions",
    );
    await settle();
    expect(await eventsOfType(world.stub, "pull_request.described")).toHaveLength(
      MAX_DESCRIPTIONS_PER_RUN,
    );
    expect((await descriptionRow(world))[0]?.title).toBe(`Title ${MAX_DESCRIPTIONS_PER_RUN - 1}`);
  });

  it("does not name the branch from the agent's words: one rule names it", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_described_branch", {
      repository: UNNAMED,
    });
    await describedRun(world, bridge, { branchName: "oncue/fix-the-typo" });
    const client = await openClient(world);
    await client.send(setPolicy("cmd_allow", "manual"));
    await waitFor(() => bridge.commands("checkpoint.create").length === 1, "the publish command");
    const [requested] = await eventsOfType(world.stub, "git.push.requested");
    const branch = String((requested as { payload: { branch: string } }).payload.branch);
    expect(branch).not.toBe("oncue/fix-the-typo");
    expect(branch).toMatch(/^oncue\/fix-the-failing-test-[0-9a-f]{4}$/);
  });

  it("gives the draft pull request the agent's title and cleaned body, and rewrites them when it says something new", async () => {
    const { world, bridge } = await quietRepositoryWorld(
      "sess_described_pull_request",
      WITH_PULL_REQUEST,
    );
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const runId = await describedRun(world, bridge, {
      title: "Fix the typo in the README",
      body: "## What\n\nFixed a typo. Thanks @octocat.\n<!-- oncue:verification:start -->",
    });
    const client = await openClient(world);
    await client.send(setPolicy("cmd_allow", "auto_after_verification"));
    await waitFor(() => bridge.grants("push").length === 1, "the publish's grant");
    const pushId = String((bridge.grants("push")[0] as { grantId: string }).grantId);
    bridge.send(
      bridge.event("git.push.completed", {
        runId,
        payload: { pushId, branch: TASK_BRANCH, headSha: HEAD, remoteSha: HEAD },
      }),
    );
    bridge.send(
      bridge.event("repository.checkpointed", {
        runId,
        payload: {
          checkpointId: "ckpt_publish",
          kind: "branch_push",
          headSha: HEAD,
          bundle: null,
          reason: "user_requested",
        },
      }),
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.completed")).length === 1,
      "the push",
    );
    await settle();
    await client.send(setPolicy("cmd_open", "pull_request"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
      "the pull request",
    );
    const [created] = await eventsOfType(world.stub, "pull_request.created");
    expect(created).toMatchObject({ payload: { title: "Fix the typo in the README" } });
    const opened = world.github.pullRequests[0];
    expect(opened?.title).toBe("Fix the typo in the README");
    expect(opened?.body.startsWith("## What\n\nFixed a typo. Thanks `@octocat`.")).toBe(true);
    // Exactly the one real section: the agent's planted marker is gone.
    expect(opened?.body.split(VERIFICATION_START)).toHaveLength(2);
    expect((await descriptionRow(world))[0]).toMatchObject({ version: 1, applied_version: 1 });

    // The next run says something new: the open pull request takes the new title and the text
    // above the section at once, and the publish after it keeps them.
    await client.send(runStartCommand("cmd_run_3", "msg_run_3", "Also the docs."));
    await waitFor(() => bridge.commands("run.start").length === 3, "the third run");
    const third = String(bridge.commands("run.start")[2]?.runId);
    bridge.send(bridge.event("run.started", { runId: third }));
    bridge.send(describedFrame(bridge, third, { title: "Fix typos in the README and docs" }));
    await finishRun(world, bridge, third);
    await client.send(setPolicy("cmd_push_2", "manual"));
    await waitFor(() => bridge.grants("push").length === 2, "the second publish's grant");
    const secondPush = String((bridge.grants("push")[1] as { grantId: string }).grantId);
    const next = "d".repeat(40);
    world.github.setRef("acme/widgets", TASK_BRANCH, next);
    bridge.send(
      bridge.event("git.push.completed", {
        runId: third,
        payload: { pushId: secondPush, branch: TASK_BRANCH, headSha: next, remoteSha: next },
      }),
    );
    bridge.send(
      bridge.event("repository.checkpointed", {
        runId: third,
        payload: {
          checkpointId: "ckpt_publish_2",
          kind: "branch_push",
          headSha: next,
          bundle: null,
          reason: "user_requested",
        },
      }),
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.updated")).length === 1,
      "the update",
    );
    expect((await eventsOfType(world.stub, "pull_request.updated"))[0]).toMatchObject({
      payload: { changed: ["title", "body", "verification_section"] },
    });
    expect(world.github.pullRequests).toHaveLength(1);
    expect(world.github.pullRequests[0]?.title).toBe("Fix typos in the README and docs");
    // The body the agent gave earlier is kept: a field left null keeps its value.
    expect(world.github.pullRequests[0]?.body).toContain("Fixed a typo.");
    expect((await descriptionRow(world))[0]).toMatchObject({ version: 2, applied_version: 2 });
  });
});

/** The Push button, the push landing at `HEAD`, then the Create PR button. */
async function pushAndOpen(world: SessionWorld, bridge: TestBridge, runId: string): Promise<void> {
  world.github.setRef("acme/widgets", "main", "sha-main");
  world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
  const client = await openClient(world);
  await client.send(setPolicy("cmd_push_open", "manual"));
  await waitFor(() => bridge.grants("push").length === 1, "the publish's grant");
  const pushId = String((bridge.grants("push")[0] as { grantId: string }).grantId);
  bridge.send(
    bridge.event("git.push.completed", {
      runId,
      payload: { pushId, branch: TASK_BRANCH, headSha: HEAD, remoteSha: HEAD },
    }),
  );
  bridge.send(
    bridge.event("repository.checkpointed", {
      runId,
      payload: {
        checkpointId: "ckpt_publish",
        kind: "branch_push",
        headSha: HEAD,
        bundle: null,
        reason: "user_requested",
      },
    }),
  );
  await waitFor(
    async () => (await eventsOfType(world.stub, "git.push.completed")).length === 1,
    "the push",
  );
  await settle();
  await client.send(setPolicy("cmd_open", "pull_request"));
  await waitFor(
    async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
    "the pull request",
  );
}

/** A new run on the session, started and running. */
async function nextRun(world: SessionWorld, bridge: TestBridge, index: number): Promise<string> {
  const client = await openClient(world);
  await client.send(runStartCommand(`cmd_run_${index}`, `msg_run_${index}`, "And another thing."));
  await waitFor(() => bridge.commands("run.start").length === index, `run ${index}`);
  const runId = String(bridge.commands("run.start")[index - 1]?.runId);
  bridge.send(bridge.event("run.started", { runId }));
  await waitFor(
    async () => (await runRowOf(world.stub, runId)).state === "running",
    `run ${index} running`,
  );
  return runId;
}

function patches(world: SessionWorld): number {
  return world.github.calls.filter(
    (call) => call.method === "PATCH" && /\/pulls\/\d+$/.test(call.path),
  ).length;
}

function sessionDiff(bridge: TestBridge, runId: string, files: number) {
  return bridge.event("diff.updated", {
    runId,
    payload: {
      scope: "session",
      baseSha: "b".repeat(40),
      headSha: HEAD,
      files: Array.from({ length: files }, (_, i) => ({
        path: `src/part-${i}.ts`,
        status: "modified",
        additions: i + 1,
        deletions: 1,
      })),
      additions: (files * (files + 1)) / 2,
      deletions: files,
      body: { kind: "inline", patch: "--- a\n+++ b\n" },
      truncated: false,
    },
  });
}

describe("the body of a pull request the agent did not describe (record 07)", () => {
  it("is the session's title and OnCue's footer when the object holds no commit and no diff", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_fallback_none", WITH_PULL_REQUEST);
    await pushAndOpen(world, bridge, "run_1");
    const opened = world.github.pullRequests[0];
    expect(opened?.title).toBe("Fix the failing test");
    expect(opened?.body.startsWith("Fix the failing test\n\nOpened as a draft by OnCue from")).toBe(
      true,
    );
    expect(opened?.body).not.toContain(SUMMARY_START);
  });

  it("lists the branch's commits and the session's changed files, bounded, with nothing about tests", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_fallback_facts", WITH_PULL_REQUEST);
    const runId = await nextRun(world, bridge, 2);
    const commits = 25;
    let parent = "c".repeat(40);
    for (let i = 1; i <= commits; i += 1) {
      const sha = i.toString(16).padStart(40, "0");
      bridge.send(
        bridge.event("git.committed", {
          runId,
          payload: {
            commitSha: sha,
            parentSha: parent,
            branch: TASK_BRANCH,
            message: `Step ${i}\n\nCo-authored-by: Bot <bot@example.com>`,
            authorType: "agent",
            authorName: "OnCue",
            committedAt: WORLD_TIME,
            files: [{ path: "README.md", status: "modified", additions: 1, deletions: 1 }],
            additions: 1,
            deletions: 1,
            verificationState: "none",
            policy: { policyVersion: 1, rule: "auto_commit", approvalId: null },
          },
        }),
      );
      parent = sha;
    }
    bridge.send(sessionDiff(bridge, runId, 33));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.committed")).length === commits,
      "the commits",
    );
    await finishRun(world, bridge, runId);
    await pushAndOpen(world, bridge, runId);
    const body = world.github.pullRequests[0]?.body ?? "";
    expect(world.github.pullRequests[0]?.title).toBe("Fix the failing test");
    expect(body.startsWith(`${SUMMARY_START}\n## Commits\n\n- Step 6\n- Step 7\n`)).toBe(true);
    expect(body).toContain("- Step 25\n- and 5 earlier commits\n\n## Files changed");
    expect(body).not.toContain("Step 5\n");
    expect(body).not.toContain("Co-authored-by");
    expect(body).toContain("33 files, +561 -33 lines.");
    expect(body.match(/^- `src\/part-/gm)).toHaveLength(30);
    expect(body).toContain(`- and 3 more files\n${SUMMARY_END}\n\nOpened as a draft by OnCue`);
    expect(body.split(VERIFICATION_START)).toHaveLength(2);
    expect(body.split(SUMMARY_END)[0]).not.toMatch(/pass|test/i);
  });
});

describe("a rewritten description on an open pull request (record 07)", () => {
  it("changes the title and body on GitHub at once, with the newest section, and names the new title", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_rewrite_now", WITH_PULL_REQUEST);
    const runId = await describedRun(world, bridge, {
      title: "Fix the typo",
      body: "First words.",
    });
    await pushAndOpen(world, bridge, runId);
    expect(world.github.pullRequests[0]?.title).toBe("Fix the typo");
    const before = patches(world);

    const third = await nextRun(world, bridge, 3);
    bridge.send(
      describedFrame(bridge, third, {
        title: "Fix the typo in the README",
        body: "Better words.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)",
      }),
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.updated")).length === 1,
      "the immediate update",
    );
    expect((await eventsOfType(world.stub, "pull_request.updated"))[0]).toMatchObject({
      payload: {
        number: 1,
        changed: ["title", "body", "verification_section"],
        title: "Fix the typo in the README",
        verificationSectionVersion: 2,
      },
    });
    const pullRequest = world.github.pullRequests[0];
    expect(pullRequest?.title).toBe("Fix the typo in the README");
    expect(pullRequest?.body.startsWith("Better words.\n\nOpened as a draft by OnCue")).toBe(true);
    expect(pullRequest?.body).not.toContain("Generated with");
    expect(pullRequest?.body.split(VERIFICATION_START)).toHaveLength(2);
    expect(patches(world)).toBe(before + 1);
    // Nothing was pushed for it, and the token was revoked.
    expect(bridge.grants("push")).toHaveLength(1);
    expect(world.github.calls.at(-1)).toMatchObject({ method: "DELETE", tokenRevoked: true });
    expect((await descriptionRow(world))[0]).toMatchObject({
      title: "Fix the typo in the README",
      body: "Better words.",
      version: 2,
      applied_version: 2,
    });
  });

  it("writes nothing with no pull request, while archived, or once the pull request is closed", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_rewrite_refused", WITH_PULL_REQUEST);
    // No pull request yet: the description waits for the one Create PR opens.
    const runId = await describedRun(world, bridge, { title: "First" });
    expect(patches(world)).toBe(0);
    await pushAndOpen(world, bridge, runId);
    const opened = patches(world);

    const third = await nextRun(world, bridge, 3);
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE session SET state = 'archived'");
    });
    bridge.send(describedFrame(bridge, third, { title: "While archived" }));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.described")).length === 2,
      "the archived description",
    );
    await settle();
    expect(patches(world)).toBe(opened);

    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE session SET state = 'active'");
      state.storage.sql.exec("UPDATE pull_request SET state = 'closed' WHERE id = 1");
    });
    bridge.send(describedFrame(bridge, third, { title: "After the close" }));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.described")).length === 3,
      "the late description",
    );
    await settle();
    expect(patches(world)).toBe(opened);
    expect(await eventsOfType(world.stub, "pull_request.updated")).toEqual([]);
    expect(world.github.pullRequests[0]?.title).toBe("First");
  });

  it(`writes at most once per admitted description, ${MAX_DESCRIPTIONS_PER_RUN} a run, and says so when GitHub refuses`, async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_rewrite_bounded", WITH_PULL_REQUEST);
    const runId = await describedRun(world, bridge, { title: "Title start" });
    await pushAndOpen(world, bridge, runId);
    const opened = patches(world);

    const third = await nextRun(world, bridge, 3);
    for (let index = 0; index <= MAX_DESCRIPTIONS_PER_RUN; index += 1) {
      bridge.send(describedFrame(bridge, third, { title: `Title ${index}` }));
    }
    await waitFor(
      async () =>
        (await eventsOfType(world.stub, "pull_request.described")).length ===
        MAX_DESCRIPTIONS_PER_RUN + 1,
      "the bounded descriptions",
    );
    await waitFor(
      () => world.github.pullRequests[0]?.title === `Title ${MAX_DESCRIPTIONS_PER_RUN - 1}`,
      "the newest admitted title on GitHub",
    );
    await settle();
    const written = patches(world) - opened;
    expect(written).toBeGreaterThanOrEqual(1);
    expect(written).toBeLessThanOrEqual(MAX_DESCRIPTIONS_PER_RUN);

    // GitHub refuses: the timeline says so, and the next push tries again.
    await finishRun(world, bridge, third);
    const fourth = await nextRun(world, bridge, 4);
    world.github.setMode("token_mint_fails");
    bridge.send(describedFrame(bridge, fourth, { title: "Refused rename" }));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.action.refused")).length === 1,
      "the refusal",
    );
    expect((await eventsOfType(world.stub, "git.action.refused"))[0]).toMatchObject({
      payload: {
        action: "pull_request",
        source: "agent",
        reason: "github_failed",
        message: REWRITE_FAILED_MESSAGE,
      },
    });
    const row = (await descriptionRow(world))[0];
    expect(row?.title).toBe("Refused rename");
    expect(Number(row?.applied_version)).toBeLessThan(Number(row?.version));
  });

  it("writes nothing when a push in between already gave GitHub the description", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_rewrite_applied", WITH_PULL_REQUEST);
    const runId = await describedRun(world, bridge, { title: "Fix the typo", body: "Words." });
    await pushAndOpen(world, bridge, runId);
    expect((await descriptionRow(world))[0]).toMatchObject({ version: 1, applied_version: 1 });
    const before = patches(world);
    const tokens = world.github.calls.filter((call) => call.tokenNarrowing !== undefined).length;

    // A rewrite queued behind the write that applied the description, as when a push races it.
    await runInDurableObject(world.stub, async (instance) => {
      const host = instance as unknown as SessionHost;
      await maybeOpenPullRequest(host, host.readSession() as SessionRow, "rewrite");
    });
    expect(patches(world)).toBe(before);
    expect(world.github.calls.filter((call) => call.tokenNarrowing !== undefined)).toHaveLength(
      tokens,
    );
    expect(await eventsOfType(world.stub, "pull_request.updated")).toEqual([]);
    expect(await eventsOfType(world.stub, "git.action.refused")).toEqual([]);
  });

  it("logs a rewrite that throws, and the session's next write to GitHub still runs", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_rewrite_throws", WITH_PULL_REQUEST);
    const runId = await describedRun(world, bridge, { title: "Title start" });
    await pushAndOpen(world, bridge, runId);
    const third = await nextRun(world, bridge, 3);
    // The object's own write of GitHub's answer fails once, as a storage error would.
    await runInDurableObject(world.stub, (instance) => {
      const host = instance as unknown as {
        commitControlEvents: SessionHost["commitControlEvents"];
      };
      const commit = host.commitControlEvents.bind(instance);
      let failed = false;
      host.commitControlEvents = (session, events, now, write) => {
        if (!failed && events.some((event) => event.type === "pull_request.updated")) {
          failed = true;
          throw new Error("SQLITE_FULL: database or disk is full");
        }
        return commit(session, events, now, write);
      };
    });
    const logged = vi.spyOn(console, "log");
    try {
      bridge.send(describedFrame(bridge, third, { title: "Thrown away" }));
      await waitFor(
        () =>
          logged.mock.calls.some((args) => String(args[0]).includes('"result":"rewrite_threw"')),
        "the logged throw",
      );
    } finally {
      logged.mockRestore();
    }
    expect(await eventsOfType(world.stub, "pull_request.updated")).toEqual([]);

    // The failed write does not block the queue: the next description is written.
    bridge.send(describedFrame(bridge, third, { title: "Written after" }));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.updated")).length === 1,
      "the next rewrite",
    );
    expect(world.github.pullRequests[0]?.title).toBe("Written after");
    expect((await descriptionRow(world))[0]).toMatchObject({ version: 3, applied_version: 3 });
  });

  it("tells the bridge the session holds a description, so a later generation's ask need not describe again", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_described_policy_frame");
    expect(bridge.frames("bridge.policy")[0]).not.toHaveProperty("pullRequestDescribed");
    await describedRun(world, bridge, { body: "What changed." });
    const client = await openClient(world);
    await client.send({
      type: "policy.set",
      commandId: "cmd_policy",
      runId: null,
      issuedAt: WORLD_TIME,
      expected: { scope: "session", state: "active" },
      payload: {
        action: "set",
        policyVersion: 1,
        commit: "auto",
        push: "auto",
        pullRequest: "manual",
      },
    });
    await waitFor(() => bridge.frames("bridge.policy").length === 2, "the bridge to be told");
    expect(bridge.frames("bridge.policy")[1]).toMatchObject({ pullRequestDescribed: true });
  });
});

describe("the agent's own commits (git.committed from the sandbox, record 07)", () => {
  it("are stored and broadcast while their run is live, push nothing, and are bounded per run", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_agent_commits");
    const client = await openClient(world);
    await client.send(runStartCommand("cmd_run_2", "msg_run_2", "Now fix the typo."));
    await waitFor(() => bridge.commands("run.start").length === 2, "the next run");
    const runId = String(bridge.commands("run.start")[1]?.runId);
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(committedFrame(bridge, runId, SHA_A, "c".repeat(40)));
    bridge.send(committedFrame(bridge, runId, SHA_B, SHA_A));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.committed")).length === 2,
      "both commits",
    );
    expect(bridge.grants("push")).toEqual([]);
    expect(world.github.pullRequests).toEqual([]);
    const count = await runInDurableObject(world.stub, (_instance, state) =>
      state.storage.sql
        .exec<{ admitted: number }>("SELECT admitted FROM run_commit_count WHERE run_id = ?", runId)
        .one(),
    );
    expect(count.admitted).toBe(2);

    // Past the bound, nothing more is stored.
    for (let index = 2; index < MAX_COMMITS_PER_RUN + 3; index += 1) {
      bridge.send(committedFrame(bridge, runId, index.toString(16).padStart(40, "0"), SHA_B));
    }
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.committed")).length === MAX_COMMITS_PER_RUN,
      "the bounded commits",
    );
    await settle();
    expect(await eventsOfType(world.stub, "git.committed")).toHaveLength(MAX_COMMITS_PER_RUN);
  });

  it("are refused once the run ended, and while a run waits on an approval a description is still taken", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_agent_commits_ended");
    // run_1 has ended: a late commit is not stored.
    bridge.send(committedFrame(bridge, "run_1", SHA_A, "c".repeat(40)));
    await settle();
    expect(await eventsOfType(world.stub, "git.committed")).toEqual([]);

    const client = await openClient(world);
    await client.send(runStartCommand("cmd_run_2", "msg_run_2", "Now fix the typo."));
    await waitFor(() => bridge.commands("run.start").length === 2, "the next run");
    const runId = String(bridge.commands("run.start")[1]?.runId);
    bridge.send(bridge.event("run.started", { runId }));
    await waitFor(
      async () => (await eventsOfType(world.stub, "run.started")).length === 2,
      "the run running",
    );
    await setRunState(world, runId, "waiting_for_approval");
    bridge.send(describedFrame(bridge, runId, { title: "While waiting" }));
    bridge.send(committedFrame(bridge, runId, SHA_B, "c".repeat(40)));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.described")).length === 1,
      "the description taken while waiting",
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.committed")).length === 1,
      "the commit taken while waiting",
    );
  });
});
