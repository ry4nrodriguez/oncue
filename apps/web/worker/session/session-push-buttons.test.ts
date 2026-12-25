// Record 07: the Push and Create PR buttons, the composer's toggle, and the
// agent's `git_push` ask, through the real object, bridge socket, and GitHub
// double. Checks before a push are record 14's and tested beside it.

import { env, runInDurableObject } from "cloudflare:test";
import { testModelRecord } from "@oncue/protocol/testing";
import { describe, expect, it, vi } from "vitest";
import {
  BASE_SHA,
  connectBridge,
  eventsOfType,
  eventTypes,
  finishRun,
  idleStopIssued,
  MODAL_CREDENTIAL,
  OWNER_USER_ID,
  openClient,
  quietRepositoryWorld,
  REPOSITORY,
  readyBridge,
  registerSessionWorlds,
  reportCheckpoint,
  runRowOf,
  type SessionWorld,
  sessionOnRealDriver,
  settle,
  TASK_BRANCH,
  type TestBridge,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import { MAX_PUSH_ASKS_PER_RUN } from "./object/publish";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const HEAD = "c".repeat(40);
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

const push = (commandId: string, pushAnyway = false) =>
  command("git.push", pushAnyway ? { pushAnyway: true } : {}, commandId);
const openPullRequest = (commandId: string) => command("pull_request.open", {}, commandId);
const setPolicy = (
  commandId: string,
  pushValue: "auto" | "manual" | "never",
  pullRequest: "auto_after_verification" | "manual" | "never",
) =>
  command(
    "policy.set",
    { action: "set", policyVersion: 1, commit: "auto", push: pushValue, pullRequest },
    commandId,
  );

function startWith(commandId: string, gitAllowance?: "push" | "push_and_pull_request") {
  return command(
    "run.start",
    {
      instruction: { messageId: `msg_${commandId}`, text: "Ship it.", attachments: [] },
      model: testModelRecord(),
      continuesRunId: null,
      ...(gitAllowance === undefined ? {} : { gitAllowance }),
    },
    commandId,
  );
}

async function refusals(world: SessionWorld): Promise<Array<Record<string, unknown>>> {
  return (await eventsOfType(world.stub, "git.action.refused")).map(
    (event) => (event as { payload: Record<string, unknown> }).payload,
  );
}

async function allowanceRows(world: SessionWorld) {
  return runInDurableObject(world.stub, (_instance, state) => [
    ...state.storage.sql.exec<{ run_id: string; pull_request: number }>(
      "SELECT run_id, pull_request FROM run_git_allowance ORDER BY run_id",
    ),
  ]);
}

/** Starts the next run with the given toggle, and leaves it running. */
async function secondRun(
  world: SessionWorld,
  bridge: TestBridge,
  gitAllowance?: "push" | "push_and_pull_request",
): Promise<string> {
  const before = bridge.commands("run.start").length;
  const client = await openClient(world);
  await client.send(startWith(`cmd_run_${before + 1}`, gitAllowance));
  await waitFor(() => bridge.commands("run.start").length === before + 1, "the next run");
  const runId = String(bridge.commands("run.start")[before]?.runId);
  bridge.send(bridge.event("run.started", { runId }));
  await waitFor(async () => (await runRowOf(world.stub, runId)).state === "running", "running");
  return runId;
}

function reportPush(bridge: TestBridge, runId: string, index = 0) {
  const pushId = String((bridge.grants("push")[index] as { grantId: string }).grantId);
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
        checkpointId: `ckpt_${index}`,
        kind: "branch_push",
        headSha: HEAD,
        bundle: null,
        reason: "user_requested",
      },
    }),
  );
}

const checksFirst = () => command("checks.set", { beforePublish: true }, "cmd_checks_first");

/** Ends the given run Done, having changed files: code no checks run describes. */
async function changedFiles(world: SessionWorld, bridge: TestBridge, runId: string) {
  bridge.send(bridge.event("run.completed", { runId, payload: { changes: "files" } } as never));
  await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
}

/** Starts a checks-only run as Run checks does, and returns its id once the bridge has it. */
async function checksRun(world: SessionWorld, bridge: TestBridge): Promise<string> {
  const before = bridge.commands("run.start").length;
  const client = await openClient(world);
  await client.send({
    ...startWith(`cmd_checks_${before}`),
    payload: { ...startWith(`cmd_checks_${before}`).payload, checksOnly: true },
  });
  await waitFor(() => bridge.commands("run.start").length === before + 1, "the checks run");
  const runId = String(bridge.commands("run.start")[before]?.runId);
  bridge.send(bridge.event("run.started", { runId }));
  return runId;
}

/** Ends a checks run with warnings, which OnCue believes: the checks describe the code. */
function checksPassedWithWarnings(bridge: TestBridge, runId: string) {
  bridge.send(
    bridge.event("run.completed_with_warnings", {
      runId,
      payload: {
        summary: {
          whatChanged: "Ran the repository's checks on the current code.",
          why: "Requested.",
          verificationPerformed: "pnpm test passed.",
          limitations: [],
          nextStep: null,
        },
      },
    } as never),
  );
}

/** Reports the newest push, then presses Create PR, and returns the draft's body. */
async function pushedThenOpened(world: SessionWorld, bridge: TestBridge, runId: string) {
  reportPush(bridge, runId, bridge.grants("push").length - 1);
  await waitFor(
    async () => (await eventsOfType(world.stub, "git.push.completed")).length === 1,
    "the push",
  );
  const client = await openClient(world);
  await client.send(openPullRequest("cmd_open"));
  await waitFor(
    async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
    "the pull request",
  );
  return String(world.github.pullRequests[0]?.body);
}

describe("the Push button (record 07)", () => {
  it("is refused with a sentence while a run is still working", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_running");
    await secondRun(world, bridge);
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({
      action: "push",
      source: "user",
      reason: "run_running",
      message: "OnCue did not push: a run is still working. Push once it ends.",
    });
    expect(bridge.grants("push")).toEqual([]);
  });

  it("is refused once the sandbox has stopped, telling the user to send a message first", async () => {
    const { world } = await quietRepositoryWorld("sess_buttons_stopped");
    await world.stub.fetch("https://session/internal/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestedByUserId: OWNER_USER_ID, modalCredential: MODAL_CREDENTIAL }),
    });
    await waitFor(
      async () => (await eventsOfType(world.stub, "sandbox.stopped")).length === 1,
      "the stop",
    );
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "no_sandbox" });
    expect(String((await refusals(world))[0]?.message)).toContain("Send a message");
  });

  it("is refused while pushing is off for the session, as after the incident rule", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_never");
    const client = await openClient(world);
    await client.send(setPolicy("cmd_never", "never", "never"));
    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "pushing_off" });
    expect(bridge.grants("push")).toEqual([]);
  });

  it("is refused in a session with no repository", async () => {
    const world = await sessionOnRealDriver("sess_buttons_no_repo");
    const bridge = await readyBridge(world);
    await finishRun(world, bridge);
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "no_repository" });
  });

  it("pushes failed checks' code only when the user chooses Push anyway, and its draft says so", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_anyway", WITH_PULL_REQUEST);
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    // A checks run that found a new failure is the newest word on the code.
    const client = await openClient(world);
    await client.send({
      ...startWith("cmd_checks"),
      payload: { ...startWith("cmd_checks").payload, checksOnly: true },
    });
    await waitFor(() => bridge.commands("run.start").length === 2, "the checks run");
    const checks = String(bridge.commands("run.start")[1]?.runId);
    bridge.send(bridge.event("run.started", { runId: checks }));
    bridge.send(bridge.event("run.failed", { runId: checks }));
    await waitFor(async () => (await runRowOf(world.stub, checks)).state === "failed", "failed");

    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "checks_failed" });
    expect(bridge.grants("push")).toEqual([]);

    await client.send(push("cmd_push_anyway", true));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    const [requested] = await eventsOfType(world.stub, "git.push.requested");
    expect(requested).toMatchObject({
      payload: { policy: { rule: "user_instruction" } },
    });
    expect(await pushedThenOpened(world, bridge, checks)).toContain(
      "OnCue's checks found a new failure in this change.",
    );
  });

  it("pushes held code on Push anyway, and its draft says OnCue ran no checks", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_held", WITH_PULL_REQUEST);
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const runId = await secondRun(world, bridge);
    bridge.send(bridge.event("run.failed", { runId }));
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "failed", "failed");
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "checks_held" });
    await client.send(push("cmd_push_anyway", true));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    expect(await pushedThenOpened(world, bridge, runId)).toContain(
      "OnCue has not run checks on this change.",
    );
  });

  it("pushes code changed since its checks, and its draft says they are out of date", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_stale", WITH_PULL_REQUEST);
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const checks = await checksRun(world, bridge);
    checksPassedWithWarnings(bridge, checks);
    await waitFor(
      async () => (await runRowOf(world.stub, checks)).state === "completed_with_warnings",
      "the checks",
    );
    const runId = await secondRun(world, bridge);
    await changedFiles(world, bridge, runId);
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    expect(await pushedThenOpened(world, bridge, runId)).toContain(
      "Not checked by OnCue since the latest change",
    );
  });
});

describe("a push the bridge found nothing new for (record 07)", () => {
  it("ends with a refusal naming that push, so the person is not left with Pushing", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_nothing_new");
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    const pushId = String((bridge.grants("push")[0] as { grantId: string }).grantId);
    // The bridge's checkpoint was unchanged: no push result, only the report.
    bridge.send(
      bridge.event("repository.checkpointed", {
        runId: "run_1",
        payload: {
          checkpointId: "ckpt_unchanged",
          kind: "branch_push",
          headSha: HEAD,
          bundle: null,
          reason: "user_requested",
        },
      }),
    );
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({
      action: "push",
      source: "user",
      reason: "nothing_to_push",
      pushId,
    });
  });
});

describe("Push on a stopped sandbox, from its hidden-ref checkpoint (record 07)", () => {
  const CHAIN = "1".repeat(40);
  const CHECKPOINT = "2".repeat(40);

  /** Stops idle with the work saved at the hidden ref, and the commits GitHub then holds. */
  async function stoppedWithSavedWork(sessionId: string, onGitHub = true): Promise<SessionWorld> {
    const { world, bridge } = await quietRepositoryWorld(sessionId);
    await idleStopIssued(world, bridge);
    reportCheckpoint(bridge, {
      checkpointId: "ckpt_hidden",
      kind: "checkpoint_ref",
      headSha: CHECKPOINT,
      hidden: { chainSha: CHAIN, ref: `refs/oncue/checkpoints/${sessionId}` },
    });
    await waitFor(
      async () => (await eventTypes(world.stub)).includes("sandbox.stopped"),
      "the stop",
    );
    if (!onGitHub) {
      return world;
    }
    world.github.setCommit("acme/widgets", BASE_SHA, "tree-base", []);
    world.github.setCommit("acme/widgets", CHAIN, "tree-chain", [BASE_SHA]);
    world.github.setCommit("acme/widgets", CHECKPOINT, "tree-work", [CHAIN]);
    return world;
  }

  it("pushes the saved work to the branch from GitHub's own objects, and the next generation clones it", async () => {
    const world = await stoppedWithSavedWork("sess_buttons_saved");
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.from_checkpoint")).length === 1,
      "the push from the checkpoint",
    );
    const [made] = await eventsOfType(world.stub, "git.push.from_checkpoint");
    const head = String((made as { payload: { headSha: string } }).payload.headSha);
    expect(made).toMatchObject({
      payload: { branch: TASK_BRANCH, checkpointSha: CHECKPOINT },
    });
    expect(world.github.commitObject("acme/widgets", head)).toEqual({
      tree: "tree-work",
      parents: [CHAIN],
    });
    expect(world.github.branchNames("acme/widgets")).toContain(TASK_BRANCH);
    expect(await refusals(world)).toEqual([]);
    // Pressed again, nothing is saved off the branch: a sandbox is needed again.
    await client.send(push("cmd_push_again"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "no_sandbox" });

    await client.send(startWith("cmd_run_2"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "sandbox.provisioning")).length === 2,
      "generation 2",
    );
    const next = await connectBridge(world, 2);
    await next.hello();
    await waitFor(() => next.grants("git").length >= 1, "the git grant");
    expect(next.grants("git")[0]).toMatchObject({ headSha: head });
    expect((next.grants("git")[0] as Record<string, unknown>).checkpoint).toBeUndefined();
  });

  it("names the owner as the commit's author and falls back to a plain message", async () => {
    const world = await stoppedWithSavedWork("sess_buttons_saved_author");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO session_commit_identity (id, author_name, author_email) VALUES (1, 'octocat', '1+octocat@users.noreply.github.com')",
      );
      state.storage.sql.exec("UPDATE session SET title = NULL");
    });
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.from_checkpoint")).length === 1,
      "the push from the checkpoint",
    );
  });

  it("uses the agent's title for the commit when it gave one", async () => {
    const world = await stoppedWithSavedWork("sess_buttons_saved_title");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO pull_request_description (id, title, body, branch_name, version, applied_version) VALUES (1, 'Add a health file', NULL, NULL, 1, 0)",
      );
    });
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.from_checkpoint")).length === 1,
      "the push from the checkpoint",
    );
  });

  it("asks for a message first when a patch bundle is newer than the hidden ref, or there is no repository", async () => {
    const world = await stoppedWithSavedWork("sess_buttons_saved_bundle");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO checkpoint (id, run_id, kind, head_sha, reason, created_at) VALUES ('ckpt_bundle', 'run_1', 'patch_bundle', NULL, 'idle_shutdown', '2026-11-21T00:00:00.000Z')",
      );
    });
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "no_sandbox" });

    const bare = await sessionOnRealDriver("sess_buttons_saved_no_repo");
    const bridge = await readyBridge(bare);
    await finishRun(bare, bridge);
    await bare.stub.fetch("https://session/internal/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestedByUserId: OWNER_USER_ID, modalCredential: MODAL_CREDENTIAL }),
    });
    await waitFor(
      async () => (await eventsOfType(bare.stub, "sandbox.stopped")).length === 1,
      "the stop",
    );
    const bareClient = await openClient(bare);
    await bareClient.send(push("cmd_push"));
    await waitFor(async () => (await refusals(bare)).length === 1, "the refusal");
    expect((await refusals(bare))[0]).toMatchObject({ reason: "no_repository" });
  });

  it("ends the push as not landed without the App configured", async () => {
    const world = await stoppedWithSavedWork("sess_buttons_saved_unconfigured");
    await runInDurableObject(world.stub, (instance) => {
      Object.assign((instance as unknown as { env: Record<string, string> }).env, {
        ONCUE_GITHUB_APP_ID: "",
        ONCUE_GITHUB_APP_PRIVATE_KEY: "",
      });
    });
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "push_not_landed" });
  });

  it("ends the push as not landed when GitHub cannot read the checkpoint", async () => {
    const world = await stoppedWithSavedWork("sess_buttons_saved_missing", false);
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "push_not_landed" });
  });
});

describe("a push whose checkpoint did not land (record 07)", () => {
  it("ends with a refusal naming that push when the work was kept as a local commit", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_not_landed");
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    const pushId = String((bridge.grants("push")[0] as { grantId: string }).grantId);
    bridge.send(
      bridge.event("repository.checkpointed", {
        runId: "run_1",
        payload: {
          checkpointId: "ckpt_local",
          kind: "local_commit",
          headSha: HEAD,
          bundle: null,
          reason: "user_requested",
        },
      }),
    );
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "push_not_landed", pushId });
  });
});

describe("a push's commit subject (record 07)", () => {
  it("comes from the object, the agent's title first, so a resumed generation names it after the work", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_subject");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO pull_request_description (id, title, body, branch_name, version, applied_version) VALUES (1, 'Add a health file', NULL, NULL, 1, 0)",
      );
    });
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    expect(bridge.grants("push")[0]).toMatchObject({
      purpose: "publish",
      subject: "Add a health file",
    });
  });
});

describe("the composer's toggle (record 07)", () => {
  it("is kept for the run its message starts, and widened by a steer", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_toggle");
    const runId = await secondRun(world, bridge, "push");
    expect(await allowanceRows(world)).toEqual([{ run_id: runId, pull_request: 0 }]);
    const client = await openClient(world);
    await client.send({
      type: "run.follow_up",
      commandId: "cmd_steer",
      runId,
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "running" },
      payload: {
        messageId: "msg_steer",
        text: "And open the pull request.",
        attachments: [],
        delivery: "steer_current_run",
        gitAllowance: "push_and_pull_request",
      },
    });
    await waitFor(
      async () => (await allowanceRows(world))[0]?.pull_request === 1,
      "the widened toggle",
    );
    // A message held for the next run carries none.
    await client.send({
      type: "run.follow_up",
      commandId: "cmd_next",
      runId,
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "running" },
      payload: {
        messageId: "msg_next",
        text: "Then this.",
        attachments: [],
        delivery: "run_next",
        gitAllowance: "push",
      },
    });
    await settle();
    expect(await allowanceRows(world)).toEqual([{ run_id: runId, pull_request: 1 }]);
  });
});

describe("the agent's git_push (record 07)", () => {
  async function askAndEnd(
    world: SessionWorld,
    bridge: TestBridge,
    runId: string,
    openPullRequest: boolean,
  ): Promise<void> {
    bridge.send(bridge.event("git.push.asked", { runId, payload: { openPullRequest } }));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.asked")).length === 1,
      "the ask",
    );
    await finishRun(world, bridge, runId);
  }

  it("pushes when the run ends, under the message's toggle, and opens the pull request it allowed", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_agent", WITH_PULL_REQUEST);
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const runId = await secondRun(world, bridge, "push_and_pull_request");
    await askAndEnd(world, bridge, runId, true);
    await waitFor(() => bridge.grants("push").length === 1, "the agent's push");
    const [requested] = await eventsOfType(world.stub, "git.push.requested");
    expect(requested).toMatchObject({
      runId,
      payload: { policy: { rule: "message_allowance" } },
    });
    reportPush(bridge, runId);
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
      "the pull request",
    );
    expect(world.github.pullRequests[0]).toMatchObject({ draft: true, head: TASK_BRANCH });
  });

  it("pushes under the session's setting, and opens no pull request it did not allow", async () => {
    const { world, bridge } = await quietRepositoryWorld(
      "sess_buttons_agent_session",
      WITH_PULL_REQUEST,
    );
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const client = await openClient(world);
    await client.send(setPolicy("cmd_agent", "auto", "manual"));
    const runId = await secondRun(world, bridge);
    await askAndEnd(world, bridge, runId, true);
    await waitFor(() => bridge.grants("push").length === 1, "the agent's push");
    expect((await eventsOfType(world.stub, "git.push.requested"))[0]).toMatchObject({
      payload: { policy: { rule: "session_allowance" } },
    });
    reportPush(bridge, runId);
    await settle();
    await settle();
    expect(await eventsOfType(world.stub, "pull_request.created")).toEqual([]);
  });

  it("waits for the checks run the user asked for, then pushes under the message's toggle", async () => {
    const { world, bridge } = await quietRepositoryWorld(
      "sess_buttons_agent_checks",
      WITH_PULL_REQUEST,
    );
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const client = await openClient(world);
    await client.send(checksFirst());
    const runId = await secondRun(world, bridge, "push_and_pull_request");
    bridge.send(bridge.event("git.push.asked", { runId, payload: { openPullRequest: true } }));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.asked")).length === 1,
      "the ask",
    );
    await changedFiles(world, bridge, runId);
    await waitFor(() => bridge.commands("run.start").length === 3, "the checks before the push");
    expect(bridge.grants("push")).toEqual([]);
    const checks = String(bridge.commands("run.start")[2]?.runId);
    bridge.send(bridge.event("run.started", { runId: checks }));
    checksPassedWithWarnings(bridge, checks);
    // The checks run carries no toggle of its own: the ask keeps the one its run had.
    await waitFor(() => bridge.grants("push").length === 1, "the agent's push");
    expect((await eventsOfType(world.stub, "git.push.requested"))[0]).toMatchObject({
      payload: { policy: { rule: "message_allowance" } },
    });
    reportPush(bridge, checks);
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
      "the pull request",
    );
    expect(world.github.pullRequests[0]?.body).toContain("This change is NOT fully verified.");
  });

  it("stands as an offer at the run's end when nothing let the agent push: no push, no refusal", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_agent_offer");
    const runId = await secondRun(world, bridge);
    await askAndEnd(world, bridge, runId, false);
    await settle();
    // The ask is on record for the person to answer; nothing was the agent's to do.
    expect(await eventsOfType(world.stub, "git.push.asked")).toHaveLength(1);
    expect(await refusals(world)).toEqual([]);
    expect(bridge.grants("push")).toEqual([]);
  });

  it("pushes when the agent says the person's own message asked, with no setting", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_agent_user_asked");
    const runId = await secondRun(world, bridge);
    bridge.send(
      bridge.event("git.push.asked", {
        runId,
        payload: { openPullRequest: false, userAsked: true },
      }),
    );
    await finishRun(world, bridge, runId);
    await waitFor(() => bridge.grants("push").length === 1, "the push the message asked for");
    const requested = (await eventsOfType(world.stub, "git.push.requested")).at(-1) as {
      payload: { policy: { rule: string } };
    };
    expect(requested.payload.policy.rule).toBe("message_allowance");
  });

  it("stores no ask once the person kept pushing to themselves", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_agent_only_me");
    const client = await openClient(world);
    await client.send(
      command(
        "policy.set",
        {
          action: "set",
          policyVersion: 1,
          commit: "auto",
          push: "manual",
          pullRequest: "manual",
          agentPush: "off",
        },
        "cmd_only_me",
      ),
    );
    const runId = await secondRun(world, bridge);
    bridge.send(
      bridge.event("git.push.asked", {
        runId,
        payload: { openPullRequest: true, userAsked: true },
      }),
    );
    await finishRun(world, bridge, runId);
    await settle();
    expect(await eventsOfType(world.stub, "git.push.asked")).toEqual([]);
    expect(bridge.grants("push")).toEqual([]);
  });

  it("pushes nothing at a run's end it did not ask for, whatever the setting", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_agent_unasked");
    const client = await openClient(world);
    await client.send(setPolicy("cmd_agent", "auto", "auto_after_verification"));
    const runId = await secondRun(world, bridge);
    await finishRun(world, bridge, runId);
    await settle();
    expect(bridge.grants("push")).toEqual([]);
    expect(await refusals(world)).toEqual([]);
  });

  it("is stored only for the live current run, at most MAX_PUSH_ASKS_PER_RUN times", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_agent_bounds");
    // The first run has ended: an ask naming it is not stored.
    bridge.send(
      bridge.event("git.push.asked", { runId: "run_1", payload: { openPullRequest: false } }),
    );
    const runId = await secondRun(world, bridge, "push");
    for (let index = 0; index <= MAX_PUSH_ASKS_PER_RUN; index += 1) {
      bridge.send(
        bridge.event("git.push.asked", { runId, payload: { openPullRequest: index === 1 } }),
      );
    }
    await waitFor(
      async () =>
        (await eventsOfType(world.stub, "git.push.asked")).length === MAX_PUSH_ASKS_PER_RUN,
      "the bounded asks",
    );
    await settle();
    expect(await eventsOfType(world.stub, "git.push.asked")).toHaveLength(MAX_PUSH_ASKS_PER_RUN);
    const row = await runInDurableObject(world.stub, (_instance, state) =>
      state.storage.sql
        .exec<{ open_pull_request: number; asks: number }>(
          "SELECT open_pull_request, asks FROM run_push_ask WHERE run_id = ?",
          runId,
        )
        .one(),
    );
    expect(row).toEqual({ open_pull_request: 1, asks: MAX_PUSH_ASKS_PER_RUN });
  });
});

describe("the Create PR button (record 07)", () => {
  it("opens the draft for a pushed branch, and is refused before the branch is on GitHub", async () => {
    const newBranch = {
      repository: { ...WITH_PULL_REQUEST.repository, newBranch: true as const },
    };
    const { world, bridge } = await quietRepositoryWorld("sess_buttons_open", newBranch);
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const client = await openClient(world);
    await client.send(openPullRequest("cmd_open_early"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({
      action: "pull_request",
      reason: "not_pushed",
    });

    await client.send(push("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    reportPush(bridge, "run_1");
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.completed")).length === 1,
      "the push",
    );
    await settle();
    await client.send(openPullRequest("cmd_open"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
      "the pull request",
    );
    expect(world.github.pullRequests).toHaveLength(1);
  });

  it("is refused while pull requests are off, after the pull request was finished, and without the App", async () => {
    const { world } = await quietRepositoryWorld("sess_buttons_open_refused", WITH_PULL_REQUEST);
    const client = await openClient(world);
    await client.send(setPolicy("cmd_off", "manual", "never"));
    await client.send(openPullRequest("cmd_open_off"));
    await waitFor(async () => (await refusals(world)).length === 1, "the first refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "pull_requests_off" });

    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE pull_request SET state = 'merged'");
    });
    await client.send({
      ...setPolicy("cmd_on", "manual", "manual"),
      payload: { ...setPolicy("cmd_on", "manual", "manual").payload, policyVersion: 2 },
    });
    await client.send(openPullRequest("cmd_open_merged"));
    await waitFor(async () => (await refusals(world)).length === 2, "the second refusal");
    expect((await refusals(world))[1]).toMatchObject({ reason: "pull_request_finished" });

    await runInDurableObject(world.stub, (instance, state) => {
      state.storage.sql.exec("UPDATE pull_request SET state = 'draft'");
      Object.assign((instance as unknown as { env: Record<string, string> }).env, {
        ONCUE_GITHUB_APP_ID: "",
        ONCUE_GITHUB_APP_PRIVATE_KEY: "",
      });
    });
    await client.send(openPullRequest("cmd_open_unconfigured"));
    await waitFor(async () => (await refusals(world)).length === 3, "the third refusal");
    expect((await refusals(world))[2]).toMatchObject({ reason: "github_unconfigured" });
  });

  it("is refused in a session with no repository", async () => {
    const world = await sessionOnRealDriver("sess_buttons_open_no_repo");
    const bridge = await readyBridge(world);
    await finishRun(world, bridge);
    const client = await openClient(world);
    await client.send(openPullRequest("cmd_open"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "no_repository" });
  });
});

describe("cleanup after the pull request (record 07)", () => {
  const command = (commandId: string) => ({
    type: "git.cleanup",
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload: {},
  });

  /** A session that made its branch, pushed it, and opened its draft pull request. */
  async function withPullRequest(sessionId: string) {
    const newBranch = {
      repository: { ...WITH_PULL_REQUEST.repository, newBranch: true as const },
    };
    const { world, bridge } = await quietRepositoryWorld(sessionId, newBranch);
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    world.github.setHiddenRef(
      "acme/widgets",
      `refs/oncue/checkpoints/${sessionId}`,
      "d".repeat(40),
    );
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    reportPush(bridge, "run_1");
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.completed")).length === 1,
      "the push",
    );
    await settle();
    await client.send(openPullRequest("cmd_open"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
      "the pull request",
    );
    return { world, bridge, client };
  }

  it("deletes the branch and the hidden ref once GitHub says the pull request is merged, and only on the button", async () => {
    const { world, client } = await withPullRequest("sess_cleanup_merged");
    world.github.finishPullRequest("acme/widgets", 1, true);
    await settle();
    // Never automatic: a merged pull request alone deletes nothing.
    expect(world.github.branchNames("acme/widgets")).toContain(TASK_BRANCH);
    await client.send(command("cmd_cleanup"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.branch.deleted")).length === 1,
      "the deletion",
    );
    expect((await eventsOfType(world.stub, "git.branch.deleted"))[0]).toMatchObject({
      payload: { branch: TASK_BRANCH, branchDeleted: true, checkpointRefDeleted: true },
    });
    expect(world.github.branchNames("acme/widgets")).not.toContain(TASK_BRANCH);
    expect(world.github.hiddenRefNames("acme/widgets")).toEqual([]);
  });

  /** The session's own read of GitHub, as Refresh, the alarm, and the cron ask for it. */
  async function reconcile(world: SessionWorld): Promise<Record<string, unknown>> {
    const answer = await world.stub.fetch("https://session/internal/feedback/reconcile", {
      method: "POST",
    });
    return (await answer.json()) as Record<string, unknown>;
  }

  async function stateChanges(world: SessionWorld): Promise<Array<Record<string, unknown>>> {
    return (await eventsOfType(world.stub, "pull_request.state_changed")).map(
      (event) => (event as { payload: Record<string, unknown> }).payload,
    );
  }

  it("sees a pull request closed with no delivery, names who closed it, and offers the cleanup", async () => {
    const { world, client } = await withPullRequest("sess_cleanup_closed_unseen");
    // An open draft read as such records nothing.
    await reconcile(world);
    expect(await stateChanges(world)).toEqual([]);
    world.github.finishPullRequest("acme/widgets", 1, false, "maintainer");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE feedback_state SET last_read_at_ms = 0");
    });
    await reconcile(world);
    expect(await stateChanges(world)).toEqual([
      expect.objectContaining({
        number: 1,
        from: "draft",
        to: "closed",
        actor: "maintainer",
        mergedSha: null,
      }),
    ]);
    // A finished pull request ends the schedule, and the next read records nothing again.
    expect(
      await env.DB.prepare("SELECT session_id FROM feedback_watch WHERE session_id = ?")
        .bind("sess_cleanup_closed_unseen")
        .first(),
    ).toBeNull();
    expect(await reconcile(world)).toEqual({ kind: "skipped", reason: "pull_request_finished" });
    expect(await stateChanges(world)).toHaveLength(1);
    await client.send(command("cmd_cleanup_after_read"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.branch.deleted")).length === 1,
      "the deletion",
    );
  });

  it("sees a merge with no delivery, with who merged it and the merge commit, even once the branch is gone", async () => {
    const { world } = await withPullRequest("sess_cleanup_merged_unseen");
    world.github.finishPullRequest("acme/widgets", 1, true, "lead");
    world.github.deleteRef("acme/widgets", TASK_BRANCH);
    expect(await reconcile(world)).toEqual({ kind: "skipped", reason: "pull_request_finished" });
    expect(await stateChanges(world)).toEqual([
      expect.objectContaining({ to: "merged", actor: "lead", mergedSha: HEAD }),
    ]);
    // The branch's absence was the close's consequence, not a read failure.
    expect(await eventsOfType(world.stub, "ci.read_failed")).toEqual([]);
  });

  it("names no one for a close it cannot read the issue of, and keeps an open pull request open", async () => {
    const { world } = await withPullRequest("sess_cleanup_closed_no_issues");
    world.github.setGrantedPermissions(["checks", "contents", "pull_requests"]);
    await reconcile(world);
    expect(await stateChanges(world)).toEqual([]);
    world.github.finishPullRequest("acme/widgets", 1, false, "maintainer");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE feedback_state SET last_read_at_ms = 0");
    });
    await reconcile(world);
    expect(await stateChanges(world)).toEqual([
      expect.objectContaining({ to: "closed", actor: "unknown" }),
    ]);
  });

  it("refuses while the pull request is open, and once someone pushed after the session", async () => {
    const { world, client } = await withPullRequest("sess_cleanup_refused");
    await client.send(command("cmd_open_still"));
    await waitFor(async () => (await refusals(world)).length === 1, "the first refusal");
    expect((await refusals(world))[0]).toMatchObject({
      action: "cleanup",
      reason: "pull_request_open",
    });
    world.github.finishPullRequest("acme/widgets", 1, false);
    world.github.setRef("acme/widgets", TASK_BRANCH, "e".repeat(40));
    await client.send(command("cmd_moved"));
    await waitFor(async () => (await refusals(world)).length === 2, "the second refusal");
    expect((await refusals(world))[1]).toMatchObject({ reason: "branch_moved" });
    expect(world.github.branchNames("acme/widgets")).toContain(TASK_BRANCH);
  });

  it("refuses a branch the session did not make, one it never pushed, and with no repository or App", async () => {
    const existing = await quietRepositoryWorld("sess_cleanup_existing", {
      repository: {
        ...WITH_PULL_REQUEST.repository,
        taskBranch: "feature/login",
        existingBranch: true as const,
      },
    });
    const existingClient = await openClient(existing.world);
    await existingClient.send(command("cmd_existing"));
    await waitFor(async () => (await refusals(existing.world)).length === 1, "the refusal");
    expect((await refusals(existing.world))[0]).toMatchObject({ reason: "not_session_branch" });

    const unpushed = await quietRepositoryWorld("sess_cleanup_unpushed", {
      repository: { ...WITH_PULL_REQUEST.repository, newBranch: true as const },
    });
    const unpushedClient = await openClient(unpushed.world);
    await unpushedClient.send(command("cmd_unpushed"));
    await waitFor(async () => (await refusals(unpushed.world)).length === 1, "the refusal");
    expect((await refusals(unpushed.world))[0]).toMatchObject({ reason: "not_pushed" });

    const bare = await sessionOnRealDriver("sess_cleanup_no_repo");
    const bareBridge = await readyBridge(bare);
    await finishRun(bare, bareBridge);
    const bareClient = await openClient(bare);
    await bareClient.send(command("cmd_bare"));
    await waitFor(async () => (await refusals(bare)).length === 1, "the refusal");
    expect((await refusals(bare))[0]).toMatchObject({ reason: "no_repository" });

    const { world, client } = await withPullRequest("sess_cleanup_unconfigured");
    world.github.finishPullRequest("acme/widgets", 1, true);
    await runInDurableObject(world.stub, (instance) => {
      Object.assign((instance as unknown as { env: Record<string, string> }).env, {
        ONCUE_GITHUB_APP_ID: "",
        ONCUE_GITHUB_APP_PRIVATE_KEY: "",
      });
    });
    await client.send(command("cmd_unconfigured"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "github_unconfigured" });
  });

  it("deletes nothing for a session with no push on record, whose last push it cannot vouch for", async () => {
    const { world, client } = await withPullRequest("sess_cleanup_no_record");
    world.github.finishPullRequest("acme/widgets", 1, true);
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM git_push");
    });
    await client.send(command("cmd_no_record"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "branch_moved" });
    expect(world.github.branchNames("acme/widgets")).toContain(TASK_BRANCH);
  });

  it("refuses with no pull request, and says when GitHub could not be read", async () => {
    const newBranch = {
      repository: { ...WITH_PULL_REQUEST.repository, newBranch: true as const },
    };
    const { world, bridge } = await quietRepositoryWorld("sess_cleanup_no_pull", newBranch);
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const client = await openClient(world);
    await client.send(push("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push's grant");
    reportPush(bridge, "run_1");
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.completed")).length === 1,
      "the push",
    );
    await settle();
    await client.send(command("cmd_no_pull"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "pull_request_open" });

    const failed = await withPullRequest("sess_cleanup_github_down");
    failed.world.github.setMode("token_mint_fails");
    await failed.client.send(command("cmd_down"));
    await waitFor(async () => (await refusals(failed.world)).length === 1, "the refusal");
    expect((await refusals(failed.world))[0]).toMatchObject({ reason: "github_failed" });
  });
});

describe("update from base (record 07)", () => {
  const update = (commandId: string) => ({
    type: "git.update_from_base",
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload: {},
  });
  const BASE_NEW = "f".repeat(40);
  const report = (
    bridge: TestBridge,
    outcome: "merged" | "conflicts" | "up_to_date",
    files: readonly string[] = [],
  ) =>
    bridge.send(
      bridge.event("git.base.updated", {
        payload: {
          baseBranch: "main",
          baseSha: BASE_NEW,
          headSha: outcome === "up_to_date" ? null : HEAD,
          outcome,
          files,
          failure: null,
        },
      } as never),
    );
  const sessionBase = (world: SessionWorld) =>
    runInDurableObject(
      world.stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ base_sha: string }>("SELECT base_sha FROM session_repository")
          .one().base_sha,
    );

  it("sends the bridge a read-only grant for the base branch, and moves the session's base after a merge", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_update_merged");
    const client = await openClient(world);
    await client.send(update("cmd_update"));
    await waitFor(() => bridge.grants("base").length === 1, "the base grant");
    expect(bridge.grants("base")[0]).toMatchObject({
      kind: "base",
      baseBranch: "main",
      repository: { fullName: "acme/widgets" },
    });
    const mint = world.github.calls.filter((call) => call.tokenNarrowing !== undefined).at(-1);
    expect(mint?.tokenNarrowing).toEqual({
      repositoryIds: [REPOSITORY.repositoryId],
      permissions: { contents: "read" },
    });
    // A second press while it runs is refused.
    await client.send(update("cmd_update_again"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({
      action: "update",
      reason: "update_in_progress",
    });
    report(bridge, "merged");
    await waitFor(async () => (await sessionBase(world)) === BASE_NEW, "the base to move");
    // Nothing reached GitHub: no push grant, no checkpoint.
    expect(bridge.grants("push")).toEqual([]);
  });

  it("keeps a merge left with conflicts pending into the next generation's grant, and up to date moves nothing", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_update_conflicts");
    const client = await openClient(world);
    await client.send(update("cmd_update"));
    await waitFor(() => bridge.grants("base").length === 1, "the base grant");
    report(bridge, "conflicts", ["src/a.ts"]);
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.base.updated")).length === 1,
      "the report",
    );
    const pending = await runInDurableObject(world.stub, (_instance, state) =>
      state.storage.sql.exec("SELECT base_sha, base_branch FROM pending_base_merge").toArray(),
    );
    expect(pending).toEqual([{ base_sha: BASE_NEW, base_branch: "main" }]);
    await idleStopIssued(world, bridge);
    reportCheckpoint(bridge, { checkpointId: "ckpt_idle", headSha: HEAD });
    await waitFor(
      async () => (await eventTypes(world.stub)).includes("sandbox.stopped"),
      "the stop",
    );
    await client.send(startWith("cmd_run_2"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "sandbox.provisioning")).length === 2,
      "generation 2",
    );
    const next = await connectBridge(world, 2);
    await next.hello();
    await waitFor(() => next.grants("git").length >= 1, "the git grant");
    expect(next.grants("git")[0]).toMatchObject({
      pendingBaseMerge: { baseSha: BASE_NEW, baseBranch: "main" },
    });

    const { world: same, bridge: sameBridge } = await quietRepositoryWorld("sess_update_same");
    const before = await sessionBase(same);
    const sameClient = await openClient(same);
    await sameClient.send(update("cmd_update"));
    await waitFor(() => sameBridge.grants("base").length === 1, "the base grant");
    // A failed update changes nothing; the next one may start at once.
    sameBridge.send(
      sameBridge.event("git.base.updated", {
        payload: {
          baseBranch: "main",
          baseSha: null,
          headSha: null,
          outcome: "failed",
          files: [],
          failure: "fetch_failed",
        },
      } as never),
    );
    await waitFor(
      async () => (await eventsOfType(same.stub, "git.base.updated")).length === 1,
      "the failure",
    );
    expect(await sessionBase(same)).toBe(before);
    await sameClient.send(update("cmd_update_again"));
    await waitFor(() => sameBridge.grants("base").length === 2, "the second base grant");
    report(sameBridge, "up_to_date");
    await waitFor(
      async () => (await eventsOfType(same.stub, "git.base.updated")).length === 2,
      "the report",
    );
    expect(await sessionBase(same)).toBe(before);
  });

  it("sends no grant without the App, or when its token cannot be minted", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_update_unconfigured");
    await runInDurableObject(world.stub, (instance) => {
      Object.assign((instance as unknown as { env: Record<string, string> }).env, {
        ONCUE_GITHUB_APP_ID: "",
        ONCUE_GITHUB_APP_PRIVATE_KEY: "",
      });
    });
    const client = await openClient(world);
    await client.send(update("cmd_update"));
    await settle();
    expect(bridge.grants("base")).toEqual([]);

    const failing = await quietRepositoryWorld("sess_update_mint_fails");
    failing.world.github.setMode("token_mint_fails");
    const failingClient = await openClient(failing.world);
    await failingClient.send(update("cmd_update"));
    await settle();
    expect(failing.bridge.grants("base")).toEqual([]);
  });

  it("is refused while a run works, while a stop is under way, on a stopped sandbox, and with no repository", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_update_running");
    await secondRun(world, bridge);
    const client = await openClient(world);
    await client.send(update("cmd_update"));
    await waitFor(async () => (await refusals(world)).length === 1, "the refusal");
    expect((await refusals(world))[0]).toMatchObject({ reason: "run_running" });

    const { world: stopped } = await quietRepositoryWorld("sess_update_stopped");
    await stopped.stub.fetch("https://session/internal/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestedByUserId: OWNER_USER_ID, modalCredential: MODAL_CREDENTIAL }),
    });
    await waitFor(
      async () => (await eventsOfType(stopped.stub, "sandbox.stopped")).length === 1,
      "the stop",
    );
    const stoppedClient = await openClient(stopped);
    await stoppedClient.send(update("cmd_update"));
    await waitFor(async () => (await refusals(stopped)).length === 1, "the refusal");
    expect((await refusals(stopped))[0]).toMatchObject({ reason: "no_sandbox" });

    const idling = await quietRepositoryWorld("sess_update_stopping");
    await idleStopIssued(idling.world, idling.bridge);
    const idlingClient = await openClient(idling.world);
    await idlingClient.send(update("cmd_update"));
    await waitFor(async () => (await refusals(idling.world)).length === 1, "the refusal");
    expect((await refusals(idling.world))[0]).toMatchObject({ reason: "stopping" });

    const bare = await sessionOnRealDriver("sess_update_no_repo");
    const bareBridge = await readyBridge(bare);
    await finishRun(bare, bareBridge);
    const bareClient = await openClient(bare);
    await bareClient.send(update("cmd_update"));
    await waitFor(async () => (await refusals(bare)).length === 1, "the refusal");
    expect((await refusals(bare))[0]).toMatchObject({ reason: "no_repository" });
  });
});
