// The session's spending limit (record 06) through the object's real seams:
// the broker's usage reports, the workspace's amounts in D1, the pause and
// its stop, and the card's Continue from a browser socket.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { UsageReport } from "../broker/usage-ledger";
import {
  eventsOfType,
  eventTypes,
  openClient,
  REPOSITORY,
  readyBridge,
  registerSessionWorlds,
  reportCheckpoint,
  runRowOf,
  type SessionWorld,
  sessionGeneration,
  sessionOnRealDriver,
  settle,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import {
  forgetSpendMemory,
  readSpendFact,
  readSpendState,
  writeSpendState,
} from "./object/spend-gate";
import { INITIAL_SPEND_STATE } from "./spend";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

type Stub = SessionWorld["stub"];

/**
 * A call on Sonnet 5, whose list price is $2 a million input tokens: each
 * report of `cents` costs exactly that many cents.
 */
function costing(cents: number): UsageReport {
  return {
    provider: "anthropic",
    modelId: "claude-sonnet-5",
    tokens: {
      inputTokens: cents * 5_000,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    cacheWrite1hTokens: 0,
    interrupted: false,
    longContext: false,
  };
}

async function report(stub: Stub, body: UsageReport): Promise<void> {
  const response = await stub.fetch("https://session/internal/usage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
}

/** A repository session whose run is working, as the rejected-key tests start one. */
async function workingWorld(sessionId: string) {
  const world = await sessionOnRealDriver(sessionId, { repository: REPOSITORY });
  const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
  const git = bridge.grants("git")[0] as Record<string, unknown>;
  const model = bridge.grants("model")[0] as Record<string, unknown>;
  bridge.ack({ grantId: String(git.grantId) });
  bridge.ack({ grantId: String(model.grantId) });
  bridge.send(bridge.event("repository.status", { runId: "run_1" }));
  await waitFor(
    () => world.github.calls.some((call) => call.tokenRevoked === true),
    "the clone token's revocation",
  );
  bridge.send(bridge.event("run.started", { runId: "run_1" }));
  await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
  return { world, bridge };
}

async function spendEvents(stub: Stub) {
  return (await eventsOfType(stub, "spend.limit")).map(
    (event) => event.payload as { readonly state: string },
  );
}

function raise(commandId: string) {
  return {
    type: "spend.raise",
    commandId,
    runId: "run_1",
    issuedAt: WORLD_TIME,
    expected: { scope: "run", state: "paused" },
    payload: {},
  };
}

async function rejection(stub: Stub, commandId: string) {
  return (await eventsOfType(stub, "command.rejected")).find(
    (event) => (event.payload as { commandId: string }).commandId === commandId,
  )?.payload;
}

describe("the spending limit", () => {
  it("warns once past $1, then pauses the running run at $2 and stops its sandbox at once", async () => {
    const { world, bridge } = await workingWorld("sess_spend_defaults");
    await report(world.stub, costing(60));
    expect(await spendEvents(world.stub)).toEqual([]);

    await report(world.stub, costing(50));
    await report(world.stub, costing(10));
    expect(await spendEvents(world.stub)).toEqual([
      { state: "warned", spentCents: 110, warnCents: 100, limitCents: 200 },
    ]);
    expect((await runRowOf(world.stub, "run_1")).state).toBe("running");

    await report(world.stub, costing(95));
    expect((await spendEvents(world.stub)).at(-1)).toEqual({
      state: "paused",
      spentCents: 215,
      warnCents: 100,
      limitCents: 200,
    });
    expect((await runRowOf(world.stub, "run_1")).state).toBe("paused");
    expect((await eventsOfType(world.stub, "run.paused"))[0]?.payload).toEqual({
      reason: "spending_limit",
      detail:
        "Model spend reached about $2.15 this session, at its $2.00 limit. Modal's compute is not counted.",
      checkpointId: null,
    });
    // As for a rejected key: no idle period to wait out.
    await waitFor(() => bridge.commands("checkpoint.create").length >= 1, "the checkpoint command");
    expect(bridge.commands("checkpoint.create")[0]).toMatchObject({
      command: { payload: { reason: "idle" } },
    });

    // A late report from the stopping sandbox pauses nothing a second time.
    await report(world.stub, costing(30));
    expect(await eventsOfType(world.stub, "run.paused")).toHaveLength(1);
    expect(await spendEvents(world.stub)).toHaveLength(2);
  });

  it("reads the workspace's own amounts when a run starts", async () => {
    const world = await sessionOnRealDriver("sess_spend_workspace", { repository: REPOSITORY });
    await env.DB.prepare(
      "INSERT INTO workspace_limits (workspace_id, spend_warn_cents, spend_pause_cents, updated_at) VALUES (?, 20, 50, ?)",
    )
      .bind(world.workspaceId, WORLD_TIME)
      .run();
    const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(
      async () =>
        (
          await runInDurableObject(world.stub, (_instance, state) =>
            readSpendState(state.storage.sql),
          )
        ).pauseCents === 50,
      "the workspace's amounts",
    );
    try {
      await report(world.stub, costing(25));
      await report(world.stub, costing(25));
      expect(await spendEvents(world.stub)).toEqual([
        { state: "warned", spentCents: 25, warnCents: 20, limitCents: 50 },
        { state: "paused", spentCents: 50, warnCents: 20, limitCents: 50 },
      ]);
    } finally {
      await env.DB.prepare("DELETE FROM workspace_limits WHERE workspace_id = ?")
        .bind(world.workspaceId)
        .run();
    }
  });

  it("keeps the session's copy when the workspace's amounts cannot be read", async () => {
    const world = await sessionOnRealDriver("sess_spend_unreadable", { repository: REPOSITORY });
    const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
    const realDb = env.DB;
    await runInDurableObject(world.stub, (instance) => {
      // Only the limits read fails; the projection's writes still reach D1.
      const failing = new Proxy(realDb, {
        get(target, key) {
          if (key === "prepare") {
            return (query: string) => {
              if (query.includes("workspace_limits")) {
                throw new Error("D1 is down");
              }
              return target.prepare(query);
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      Object.assign((instance as unknown as { env: Env }).env, { DB: failing });
    });
    try {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "running",
        "running",
      );
      await settle();
    } finally {
      await runInDurableObject(world.stub, (instance) => {
        Object.assign((instance as unknown as { env: Env }).env, { DB: realDb });
      });
    }
    await report(world.stub, costing(200));
    expect((await spendEvents(world.stub)).at(-1)).toMatchObject({
      state: "paused",
      limitCents: 200,
    });
  });

  it("pauses nothing when no run is working, and never warns past the limit", async () => {
    const world = await sessionOnRealDriver("sess_spend_idle", { repository: REPOSITORY });
    await report(world.stub, costing(500));
    expect(await spendEvents(world.stub)).toEqual([]);
    expect(await eventsOfType(world.stub, "run.paused")).toEqual([]);
  });
});

describe("the card's Continue", () => {
  async function pausedAndStopped(sessionId: string) {
    const { world, bridge } = await workingWorld(sessionId);
    await report(world.stub, costing(210));
    await waitFor(() => bridge.commands("checkpoint.create").length >= 1, "the checkpoint command");
    reportCheckpoint(bridge, { checkpointId: "ckpt_spend" });
    bridge.send(
      bridge.event("runtime.disconnected", {
        payload: { reason: "shutdown_requested", expectReconnect: false },
      }),
    );
    await waitFor(
      async () => (await eventTypes(world.stub)).includes("sandbox.stopped"),
      "the stop",
    );
    expect((await runRowOf(world.stub, "run_1")).state).toBe("paused");
    return world;
  }

  it("allows $1 more and resumes the paused run on a new sandbox, told how far it may go", async () => {
    const world = await pausedAndStopped("sess_spend_raise");
    const client = await openClient(world);
    await client.send(raise("cmd_raise"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "provisioning",
      "the resume",
    );
    expect((await spendEvents(world.stub)).at(-1)).toEqual({
      state: "raised",
      spentCents: 210,
      warnCents: 100,
      limitCents: 310,
    });
    const state = await runInDurableObject(world.stub, (_instance, s) =>
      readSpendState(s.storage.sql),
    );
    expect(state).toMatchObject({ raisedCents: 110, pausedRunId: null, warned: true });
    const next = await readyBridge(world, 2);
    const start = next.commands("run.start")[0] as {
      runId: string;
      command: { commandId: string; payload: { instruction: { text: string } } };
    };
    expect(start.runId).toBe("run_1");
    expect(start.command.commandId).toBe("cmd_raise");
    expect(start.command.payload.instruction.text).toBe(
      "The person allowed more model spend for this session, up to $3.10. Carry on with the task where you left off.",
    );

    // Under the new limit the run goes on; at it, it pauses again.
    next.send(next.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    await report(world.stub, costing(90));
    expect((await runRowOf(world.stub, "run_1")).state).toBe("running");
    await report(world.stub, costing(10));
    expect((await runRowOf(world.stub, "run_1")).state).toBe("paused");
    expect(await eventsOfType(world.stub, "run.paused")).toHaveLength(2);
  });

  it("is refused for a run the limit did not pause, and a second time for the same pause", async () => {
    const world = await pausedAndStopped("sess_spend_raise_twice");
    const client = await openClient(world);
    await client.send(raise("cmd_first"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "provisioning",
      "the resume",
    );
    const generation = await sessionGeneration(world.stub);
    await client.send({
      ...raise("cmd_second"),
      expected: { scope: "run", state: "provisioning" },
    });
    expect(await rejection(world.stub, "cmd_second")).toMatchObject({ reason: "wrong_state" });
    expect(await sessionGeneration(world.stub)).toBe(generation);
    expect((await spendEvents(world.stub)).filter((p) => p.state === "raised")).toHaveLength(1);
  });

  it("is refused while the run was paused for another reason", async () => {
    const { world } = await workingWorld("sess_spend_raise_other_pause");
    const client = await openClient(world);
    await client.send({
      type: "run.pause",
      commandId: "cmd_pause",
      runId: "run_1",
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "running" },
      payload: { reason: "user_requested" },
    });
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "paused", "paused");
    await client.send(raise("cmd_raise_other"));
    expect(await rejection(world.stub, "cmd_raise_other")).toMatchObject({
      reason: "wrong_state",
      detail: "the spending limit did not pause this run",
    });
    expect(await spendEvents(world.stub)).toEqual([]);
  });
});

describe("what the object remembers of its spend", () => {
  /** A call with every kind of token, so each column the estimate prices is added. */
  function mixed(provider: string, modelId: string): UsageReport {
    return {
      provider: provider as UsageReport["provider"],
      modelId,
      tokens: {
        inputTokens: 1_000,
        outputTokens: 2_000,
        cachedInputTokens: 3_000,
        cacheWriteTokens: 4_000,
        reasoningTokens: 500,
      },
      cacheWrite1hTokens: 6_000,
      interrupted: false,
      longContext: false,
    };
  }

  it("adds each report as its statement did, and reads the ledger again only after erasure forgets it", async () => {
    const { world } = await workingWorld("sess_spend_memory_ledger");
    await report(world.stub, costing(10));
    await report(world.stub, mixed("openai", "gpt-6-sol"));
    await report(world.stub, mixed("anthropic", "claude-sonnet-5"));
    await report(world.stub, mixed("openai", "gpt-6-sol"));
    // Not in the catalog: kept in the ledger, left out of the estimate.
    await report(world.stub, mixed("anthropic", "claude-unpriced"));

    await runInDurableObject(world.stub, (_instance, state) => {
      const sql = state.storage.sql;
      const remembered = readSpendFact(sql).spentCents;
      expect(remembered).toBeGreaterThan(10);
      forgetSpendMemory(sql);
      // A fresh read of the ledger agrees with the sums kept in memory.
      expect(readSpendFact(sql).spentCents).toBe(remembered);

      // Changed behind the object's back, the table is not read again while
      // the memory holds the ledger.
      sql.exec(
        "UPDATE model_usage SET input_tokens = input_tokens + 5000000 WHERE model_id = 'claude-sonnet-5'",
      );
      expect(readSpendFact(sql).spentCents).toBe(remembered);
      forgetSpendMemory(sql);
      expect(readSpendFact(sql).spentCents).toBe(remembered + 1_000);
    });
  });

  it("reads the state again after a write, and keeps the read after that", async () => {
    const world = await sessionOnRealDriver("sess_spend_memory_state", { repository: REPOSITORY });
    await runInDurableObject(world.stub, (_instance, state) => {
      const sql = state.storage.sql;
      forgetSpendMemory(sql);
      expect(readSpendState(sql)).toEqual(INITIAL_SPEND_STATE);
      const set = (pause: number) =>
        sql.exec("UPDATE spend_limit SET pause_cents = ? WHERE id = 1", pause);

      writeSpendState(sql, { ...INITIAL_SPEND_STATE, pauseCents: 300 });
      // The commit that wrote could still roll back, so this read is not kept.
      set(310);
      expect(readSpendState(sql).pauseCents).toBe(310);
      set(320);
      expect(readSpendState(sql).pauseCents).toBe(320);
      // That read was kept: the next one comes from memory.
      set(330);
      expect(readSpendState(sql).pauseCents).toBe(320);
    });
  });

  it("writes nothing at a run's start when the workspace's amounts are the ones it holds", async () => {
    const { world } = await workingWorld("sess_spend_memory_unchanged");
    await settle();
    const rows = await runInDurableObject(
      world.stub,
      (_instance, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM spend_limit").one().n,
    );
    expect(rows).toBe(0);
  });
});
