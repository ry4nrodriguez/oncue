// A card that waits (records 04, 09, and 11): no deadline; a run waiting on
// one parks after the longer of the idle period and the hold, with its card
// still open; an answer after that resumes the run on a new sandbox with
// OnCue's message, and an allowed ask passes once there without another card.

import { env, runInDurableObject } from "cloudflare:test";
import { buildWithdrawFrame } from "@oncue/bridge";
import { describe, expect, it, vi } from "vitest";
import {
  ageEvents,
  connectBridge,
  eventsOfType,
  eventTypes,
  fireAlarm,
  followUpCommand,
  openClient,
  REPOSITORY,
  REPOSITORY_ID,
  readyBridge,
  registerSessionWorlds,
  reportCheckpoint,
  runRowOf,
  type SessionWorld,
  sessionGeneration,
  sessionOnRealDriver,
  setAttachmentExpiry,
  settle,
  type TestBridge,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import { APPROVAL_IDLE_DETAIL } from "./lifecycle";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const MIN = 60_000;
const DIGEST = "a".repeat(64);
const OTHER_DIGEST = "b".repeat(64);

let worlds = 0;

/** A repository session parks through a checkpoint; one without is used where a bridge reconnects. */
async function runningWorld(
  repository = true,
): Promise<{ world: SessionWorld; bridge: TestBridge }> {
  worlds += 1;
  const world = await sessionOnRealDriver(
    `sess_wait_${worlds}`,
    repository ? { repository: REPOSITORY } : undefined,
  );
  const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
  if (repository) {
    bridge.ack({ grantId: String((bridge.grants("git")[0] as Record<string, unknown>).grantId) });
    bridge.ack({ grantId: String((bridge.grants("model")[0] as Record<string, unknown>).grantId) });
    bridge.send(bridge.event("repository.status", { runId: "run_1" }));
  }
  bridge.send(bridge.event("run.started", { runId: "run_1" }));
  await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
  return { world, bridge };
}

/** An ask as the bridge sends it; an override of undefined leaves that field out. */
function ask(bridge: TestBridge, ref: string, overrides: Record<string, unknown> = {}) {
  const payload = {
    approvalId: ref,
    title: "x",
    intendedAction: "x",
    category: "other_request",
    risk: "low",
    resource: "/etc/hosts",
    requestedScope: "x",
    expiresAt: "9999-12-31T23:59:59.000Z",
    toolCallId: "tool_1",
    toolCategory: "file_read",
    resourceDigest: DIGEST,
    ...overrides,
  };
  return bridge.event("approval.requested", {
    runId: "run_1",
    payload: Object.fromEntries(
      Object.entries(payload).filter(([, value]) => value !== undefined),
    ) as never,
  });
}

async function openCard(
  world: SessionWorld,
  bridge: TestBridge,
  ref = "ref_1",
  overrides: Record<string, unknown> = {},
): Promise<string> {
  bridge.send(ask(bridge, ref, overrides));
  await waitFor(
    async () => (await runRowOf(world.stub, "run_1")).state === "waiting_for_approval",
    "the card",
  );
  await settle();
  const requested = await eventsOfType(world.stub, "approval.requested");
  const newest = requested.at(-1);
  if (newest === undefined) {
    throw new Error("no approval.requested");
  }
  return (newest.payload as { approvalId: string }).approvalId;
}

/** An answer as the clients send it: they always expect the run to be waiting, even once it parked. */
function resolve(commandId: string, approvalId: string, decision: "approved" | "rejected") {
  return {
    type: "approval.resolve",
    commandId,
    runId: "run_1",
    issuedAt: WORLD_TIME,
    expected: { scope: "run", state: "waiting_for_approval" },
    payload: { approvalId, decision },
  };
}

async function approvalRows(world: SessionWorld) {
  return runInDurableObject(world.stub, (_instance, state) =>
    state.storage.sql
      .exec<Record<string, string | number | null>>(
        "SELECT id, state, expired_effect, requested_generation FROM approval ORDER BY rowid",
      )
      .toArray(),
  );
}

async function allowances(world: SessionWorld) {
  return runInDurableObject(world.stub, (_instance, state) =>
    state.storage.sql
      .exec<Record<string, string>>(
        "SELECT run_id, category, resource_key, tool_kind FROM approval_allowance",
      )
      .toArray(),
  );
}

async function rejection(world: SessionWorld, commandId: string) {
  const rejected = await eventsOfType(world.stub, "command.rejected");
  return rejected.find((event) => (event.payload as { commandId: string }).commandId === commandId)
    ?.payload;
}

/** The idle stop runs to its end while the card waits; the card is still open after it. */
async function parkWhileWaiting(world: SessionWorld, bridge: TestBridge): Promise<void> {
  await ageEvents(world.stub, 30 * MIN);
  await fireAlarm(world.stub);
  await waitFor(() => bridge.commands("checkpoint.create").length >= 1, "the idle checkpoint");
  expect((await runRowOf(world.stub, "run_1")).state).toBe("paused");
  expect((await eventsOfType(world.stub, "run.paused"))[0]?.payload).toMatchObject({
    reason: "idle_stop",
    detail: APPROVAL_IDLE_DETAIL,
  });
  reportCheckpoint(bridge, { checkpointId: "ckpt_idle" });
  bridge.send(
    bridge.event("runtime.disconnected", {
      payload: { reason: "shutdown_requested", expectReconnect: false },
    }),
  );
  await waitFor(async () => (await eventTypes(world.stub)).includes("sandbox.stopped"), "the stop");
}

/** The bridge's word that the harness ended the held call behind a card itself. */
function sendWithdraw(world: SessionWorld, socket: TestBridge, ref: string): void {
  socket.client.send(
    JSON.stringify(buildWithdrawFrame({ sessionId: world.sessionId, generation: 1 }, ref)),
  );
}

/** An optional secret the session declared and the workspace saved, so a request for it is admitted. */
async function declareSavedSecret(world: SessionWorld, name: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO github_installation (
         installation_row_id, workspace_id, github_installation_id, github_user_id,
         account_login, account_type, status, user_token_reference, refresh_token_reference,
         user_token_expires_at, refresh_token_expires_at, last_verified_at, created_at, updated_at
       ) VALUES ('ins_wait', 'ws_1', 4001, 42, 'acme', 'Organization', 'active', 'oncue1.1.n.c', 'oncue1.1.n.r', ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    ).bind(WORLD_TIME, WORLD_TIME, WORLD_TIME, WORLD_TIME, WORLD_TIME),
    env.DB.prepare(
      `INSERT INTO repository_connection (
         repository_connection_id, workspace_id, installation_row_id, github_repository_id,
         full_name, default_branch, status, created_at, updated_at
       ) VALUES ('rpc_wait', 'ws_1', 'ins_wait', ?, 'acme/widgets', 'main', 'verified', ?, ?)
       ON CONFLICT DO NOTHING`,
    ).bind(REPOSITORY_ID, WORLD_TIME, WORLD_TIME),
    env.DB.prepare(
      `INSERT INTO development_secret (
         secret_id, workspace_id, repository_connection_id, name, value_reference,
         status, created_at, updated_at
       ) VALUES (?, 'ws_1', 'rpc_wait', ?, 'oncue1.1.n.v', 'active', ?, ?)
       ON CONFLICT DO NOTHING`,
    ).bind(`dsc_wait_${name}`, name, WORLD_TIME, WORLD_TIME),
  ]);
  await runInDurableObject(world.stub, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO session_secret (name, kind, selected, supplied_generation) VALUES (?, 'optional', 0, NULL)",
      name,
    );
  });
}

async function startText(next: TestBridge): Promise<string> {
  const start = next.commands("run.start")[0] as {
    command: { payload: { instruction: { text: string } } };
  };
  return start.command.payload.instruction.text;
}

describe("a run waiting on a card", () => {
  it("keeps its sandbox past the idle period, until the hold has passed", async () => {
    const { world, bridge } = await runningWorld();
    await openCard(world, bridge);
    // Past the five-minute idle period, short of the ten-minute hold.
    await ageEvents(world.stub, 6 * MIN);
    await fireAlarm(world.stub);
    await settle();
    expect(bridge.commands("checkpoint.create")).toEqual([]);
    expect((await runRowOf(world.stub, "run_1")).state).toBe("waiting_for_approval");
  });

  it("parks once the hold has passed: the sandbox stops and the card stays open", async () => {
    const { world, bridge } = await runningWorld();
    await openCard(world, bridge);
    await parkWhileWaiting(world, bridge);
    expect((await approvalRows(world))[0]).toMatchObject({ state: "requested" });
    expect(await eventsOfType(world.stub, "approval.expired")).toEqual([]);
  });

  it("parks at the lifetime ceiling instead of restarting on a sandbox with no call to answer", async () => {
    const { world, bridge } = await runningWorld();
    await openCard(world, bridge);
    await setAttachmentExpiry(world.stub, 1, Date.now() + 29 * MIN);
    await fireAlarm(world.stub);
    await waitFor(() => bridge.commands("checkpoint.create").length >= 1, "the checkpoint");
    expect((await runRowOf(world.stub, "run_1")).state).toBe("paused");
    expect((await eventsOfType(world.stub, "run.paused"))[0]?.payload).toMatchObject({
      reason: "idle_stop",
      detail: APPROVAL_IDLE_DETAIL,
    });
    expect(await eventsOfType(world.stub, "run.interrupted")).toEqual([]);
    expect((await approvalRows(world))[0]).toMatchObject({ state: "requested" });
  });

  it("ends its card when the person pauses the run, whose call the pause aborts", async () => {
    const { world, bridge } = await runningWorld();
    const approvalId = await openCard(world, bridge);
    const client = await openClient(world);
    await client.send({
      type: "run.pause",
      commandId: "cmd_pause",
      runId: "run_1",
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "waiting_for_approval" },
      payload: { reason: "user_requested" },
    });
    await settle();
    expect((await eventsOfType(world.stub, "approval.expired"))[0]?.payload).toEqual({
      approvalId,
      effect: "run_paused",
    });
    expect((await runRowOf(world.stub, "run_1")).state).toBe("paused");
  });

  it("keeps its card through a steer while the sandbox still holds the call", async () => {
    const { world, bridge } = await runningWorld();
    await openCard(world, bridge);
    const client = await openClient(world);
    await client.send(followUpCommand("cmd_steer", "msg_steer", "run_1", "waiting_for_approval"));
    await settle();
    expect(await eventsOfType(world.stub, "approval.expired")).toEqual([]);
    expect((await approvalRows(world))[0]).toMatchObject({ state: "requested" });
  });
});

describe("an answer after the run parked", () => {
  it("to allow resumes the run with OnCue's message, and the redo passes once without a card", async () => {
    const { world, bridge } = await runningWorld();
    const approvalId = await openCard(world, bridge);
    await parkWhileWaiting(world, bridge);
    const client = await openClient(world);
    await client.send(resolve("cmd_allow", approvalId, "approved"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "provisioning",
      "the resume",
    );
    expect(await allowances(world)).toEqual([
      {
        run_id: "run_1",
        category: "other_request",
        resource_key: DIGEST,
        tool_kind: "file_read",
      },
    ]);
    const next = await readyBridge(world, 2);
    const text = await startText(next);
    expect(text).toContain("> Allow /etc/hosts");
    expect(text).toContain("They allowed it once.");
    expect(text).toContain("make it again in the same words");

    next.send(next.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    next.send(ask(next, "ref_redo"));
    await waitFor(() => next.frames("bridge.approval").length >= 1, "the redo's answer");
    expect(next.frames("bridge.approval")[0]).toMatchObject({
      requestRef: "ref_redo",
      outcome: "allowed",
    });
    const resolved = await eventsOfType(world.stub, "approval.resolved");
    expect(resolved.at(-1)?.payload).toMatchObject({
      decision: "approved",
      scope: "once",
      automatic: true,
    });
    expect((await runRowOf(world.stub, "run_1")).state).toBe("running");
    expect(await allowances(world)).toEqual([]);

    // Used once: the same ask again shows a card.
    next.send(ask(next, "ref_again"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "waiting_for_approval",
      "a card again",
    );
  });

  it("is missed by an ask with another digest, which shows a card and keeps the allowance", async () => {
    const { world, bridge } = await runningWorld();
    const approvalId = await openCard(world, bridge);
    await parkWhileWaiting(world, bridge);
    const client = await openClient(world);
    await client.send(resolve("cmd_allow_miss", approvalId, "approved"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "provisioning",
      "the resume",
    );
    const next = await readyBridge(world, 2);
    next.send(next.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    next.send(ask(next, "ref_other", { resourceDigest: OTHER_DIGEST }));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "waiting_for_approval",
      "the card",
    );
    expect(await allowances(world)).toHaveLength(1);
  });

  it("to deny resumes the run with the denial as its message, and leaves no allowance", async () => {
    const { world, bridge } = await runningWorld();
    const approvalId = await openCard(world, bridge);
    await parkWhileWaiting(world, bridge);
    const client = await openClient(world);
    await client.send(resolve("cmd_deny", approvalId, "rejected"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "provisioning",
      "the resume",
    );
    const next = await readyBridge(world, 2);
    const text = await startText(next);
    expect(text).toContain("They denied it. Do not try to reach it another way.");
    expect(await allowances(world)).toEqual([]);
  });

  it("is refused while the sandbox is still stopping, and the card stays open", async () => {
    const { world, bridge } = await runningWorld();
    const approvalId = await openCard(world, bridge);
    await ageEvents(world.stub, 30 * MIN);
    await fireAlarm(world.stub);
    await waitFor(() => bridge.commands("checkpoint.create").length >= 1, "the checkpoint");
    const client = await openClient(world);
    await client.send(resolve("cmd_early", approvalId, "approved"));
    await settle();
    expect(await rejection(world, "cmd_early")).toMatchObject({
      reason: "wrong_state",
      detail: "the sandbox is still stopping; the answer can resume the run once it has stopped",
    });
    expect((await approvalRows(world))[0]).toMatchObject({ state: "requested" });
  });

  it("is not needed after a message: the message ends the card and resumes the run", async () => {
    const { world, bridge } = await runningWorld();
    const approvalId = await openCard(world, bridge);
    await parkWhileWaiting(world, bridge);
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO approval_allowance (run_id, category, resource_key, tool_kind, approval_id, created_at) VALUES ('run_1', 'other_request', 'k', '', 'apr_old', ?)",
        WORLD_TIME,
      );
    });
    const client = await openClient(world);
    await client.send(followUpCommand("cmd_msg", "msg_1", "run_1", "paused"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "provisioning",
      "the resume",
    );
    expect((await eventsOfType(world.stub, "approval.expired"))[0]?.payload).toEqual({
      approvalId,
      effect: "run_paused",
    });
    // The person's own message is the run's next word; an earlier allowance goes.
    expect(await allowances(world)).toEqual([]);
    const types = await eventTypes(world.stub);
    expect(types.lastIndexOf("approval.expired")).toBeLessThan(types.lastIndexOf("message.queued"));
    expect(await sessionGeneration(world.stub)).toBe(2);
  });
});

describe("a secret answered after the run parked", () => {
  it("joins the names every later sandbox receives, and the run resumes with OnCue's message", async () => {
    const { world, bridge } = await runningWorld();
    await declareSavedSecret(world, "STRIPE_TEST_KEY");
    const approvalId = await openCard(world, bridge, "ref_secret", {
      category: "development_secret",
      resource: "STRIPE_TEST_KEY",
      toolCategory: undefined,
      resourceDigest: undefined,
    });
    await parkWhileWaiting(world, bridge);

    const client = await openClient(world);
    await client.send(resolve("cmd_secret", approvalId, "approved"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "provisioning",
      "the resume",
    );
    const selected = await runInDurableObject(
      world.stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ selected: number }>(
            "SELECT selected FROM session_secret WHERE name = ?",
            "STRIPE_TEST_KEY",
          )
          .one().selected,
    );
    expect(selected).toBe(1);
    // A secret leaves no allowance: the agent asks again and the value is there.
    expect(await allowances(world)).toEqual([]);
    const next = await readyBridge(world, 2);
    const text = await startText(next);
    expect(text).toContain("STRIPE_TEST_KEY is in place in this sandbox");
  });
});

describe("a withdrawal the object does not take", () => {
  it("leaves a parked card open: the run no longer waits on the call", async () => {
    const { world, bridge } = await runningWorld();
    await openCard(world, bridge);
    await ageEvents(world.stub, 30 * MIN);
    await fireAlarm(world.stub);
    await waitFor(() => bridge.commands("checkpoint.create").length >= 1, "the checkpoint");
    expect((await runRowOf(world.stub, "run_1")).state).toBe("paused");
    // The stop aborts the turn, and the bridge says the call ended.
    sendWithdraw(world, bridge, "ref_1");
    await settle();
    expect(await eventsOfType(world.stub, "approval.expired")).toEqual([]);
    expect((await approvalRows(world))[0]).toMatchObject({ state: "requested" });
  });

  it("from a socket that is not the current bridge", async () => {
    const { world, bridge } = await runningWorld(false);
    await openCard(world, bridge);
    const stranger = await connectBridge(world, 1);
    sendWithdraw(world, stranger, "ref_1");
    await settle();
    expect(await eventsOfType(world.stub, "approval.expired")).toEqual([]);
    expect((await runRowOf(world.stub, "run_1")).state).toBe("waiting_for_approval");
  });
});

describe("a parked run whose run ends", () => {
  it("takes its card and its allowances with it", async () => {
    const { world, bridge } = await runningWorld();
    const approvalId = await openCard(world, bridge);
    await parkWhileWaiting(world, bridge);
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO approval_allowance (run_id, category, resource_key, tool_kind, approval_id, created_at) VALUES ('run_1', 'other_request', 'k', '', 'apr_old', ?)",
        WORLD_TIME,
      );
    });
    const client = await openClient(world);
    await client.send({
      type: "run.cancel",
      commandId: "cmd_cancel",
      runId: "run_1",
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "paused" },
      payload: { reason: null, checkpointFirst: false },
    });
    await waitFor(
      async () => (await eventsOfType(world.stub, "approval.expired")).length === 1,
      "the card's end",
    );
    expect((await eventsOfType(world.stub, "approval.expired"))[0]?.payload).toEqual({
      approvalId,
      effect: "run_paused",
    });
    expect(await allowances(world)).toEqual([]);
  });
});

describe("a bridge that reconnects", () => {
  it("is told nothing about a card still open", async () => {
    const { world, bridge } = await runningWorld(false);
    await openCard(world, bridge);
    bridge.close();
    const again = await readyBridge(world, 1);
    await settle();
    expect(again.frames("bridge.approval")).toEqual([]);
  });

  it("is told again the answer it missed while it was away", async () => {
    const { world, bridge } = await runningWorld(false);
    const approvalId = await openCard(world, bridge);
    bridge.close();
    await waitFor(
      async () =>
        runInDurableObject(world.stub, (_instance, state) =>
          state.getWebSockets("bridge").every((ws) => ws.readyState !== WebSocket.OPEN),
        ),
      "the bridge to leave",
    );
    const client = await openClient(world);
    await client.send(resolve("cmd_offline", approvalId, "approved"));
    await settle();
    const again = await readyBridge(world, 1);
    await waitFor(() => again.frames("bridge.approval").length >= 1, "the resent answer");
    expect(again.frames("bridge.approval")[0]).toMatchObject({
      requestRef: "ref_1",
      outcome: "allowed",
    });
  });
});

describe("the per-sandbox bounds", () => {
  it("count asks in the generation they were made in", async () => {
    const { world, bridge } = await runningWorld();
    await openCard(world, bridge);
    const counts = await runInDurableObject(world.stub, (_instance, state) =>
      state.storage.sql
        .exec("SELECT run_id, generation, asked FROM generation_permission_count")
        .toArray(),
    );
    expect(counts).toEqual([{ run_id: "run_1", generation: 1, asked: 1 }]);
  });
});
