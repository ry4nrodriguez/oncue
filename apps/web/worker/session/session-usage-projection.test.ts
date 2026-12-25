// The usage ledger's projection to D1 (record 03, "Usage") through the
// object's real seams: the broker's reports, the bridge's run end, the user's
// stop, and the outbox drain that writes migration 0031's tables.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { UsageReport } from "../broker/usage-ledger";
import {
  finishRun,
  MODAL_CREDENTIAL,
  readyBridge,
  registerSessionWorlds,
  runRowOf,
  type SessionWorld,
  sessionOnRealDriver,
  settle,
  waitFor,
} from "../test/session-world";
import { RUN_USAGE_FACT, SANDBOX_SPAN_FACT } from "../usage/facts";
import { flushUsage, projectRunUsage, recordSandboxSpan } from "./object/usage";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

function report(modelId = "claude-sonnet-4-5", input = 10): UsageReport {
  return {
    provider: "anthropic",
    modelId,
    tokens: {
      inputTokens: input,
      outputTokens: 30,
      cachedInputTokens: 500,
      cacheWriteTokens: 40,
      reasoningTokens: 0,
    },
    cacheWrite1hTokens: 4,
    interrupted: false,
    longContext: false,
  };
}

async function send(world: SessionWorld, body: UsageReport): Promise<void> {
  const response = await world.stub.fetch("https://session/internal/usage", {
    method: "POST",
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
}

const d1 = async <T>(sql: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results;

const runRowsInD1 = (sessionId: string) =>
  d1<Record<string, unknown>>(
    `SELECT run_id, provider, model_id, workspace_id, runtime_id, model_connection_id, calls,
            input_tokens, cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens
       FROM usage_run WHERE session_id = ? ORDER BY model_id`,
    sessionId,
  );

const outboxFacts = (world: SessionWorld) =>
  runInDurableObject(world.stub, (_instance, state) =>
    state.storage.sql
      .exec<{ fact_type: string; payload_json: string }>(
        "SELECT fact_type, payload_json FROM outbox WHERE fact_type LIKE 'usage.%' ORDER BY sequence",
      )
      .toArray(),
  );

/** Each test its own workspace, so the day tables it reads hold only its rows. */
async function runningWorld(sessionId: string) {
  const world = await sessionOnRealDriver(sessionId, { workspaceId: `ws_${sessionId}` });
  const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
  bridge.send(bridge.event("run.started", { runId: "run_1" }));
  await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
  return { world, bridge };
}

const stopSandbox = (world: SessionWorld) =>
  runInDurableObject(world.stub, (instance) =>
    instance.stopSandbox({ requestedByUserId: "user_1", modalCredential: MODAL_CREDENTIAL }),
  );

describe("a run's end", () => {
  it("projects the run's calls per model to D1 with its harness and connection, once", async () => {
    const { world, bridge } = await runningWorld("ses_proj_run");
    await send(world, report());
    await send(world, report());
    await send(world, report("claude-opus-5-5", 7));

    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(async () => (await runRowsInD1(world.sessionId)).length === 2, "the run's rows");

    expect(await runRowsInD1(world.sessionId)).toEqual([
      {
        run_id: "run_1",
        provider: "anthropic",
        model_id: "claude-opus-5-5",
        workspace_id: "ws_ses_proj_run",
        runtime_id: "opencode",
        model_connection_id: "conn_1",
        calls: 1,
        input_tokens: 7,
        cached_input_tokens: 500,
        cache_write_tokens: 40,
        cache_write_1h_tokens: 4,
        output_tokens: 30,
      },
      {
        run_id: "run_1",
        provider: "anthropic",
        model_id: "claude-sonnet-4-5",
        workspace_id: "ws_ses_proj_run",
        runtime_id: "opencode",
        model_connection_id: "conn_1",
        calls: 2,
        input_tokens: 20,
        cached_input_tokens: 1000,
        cache_write_tokens: 80,
        cache_write_1h_tokens: 8,
        output_tokens: 60,
      },
    ]);
    const [row] = await d1<{ started_at: string; ended_at: string; day: string }>(
      "SELECT started_at, ended_at, day FROM usage_run WHERE session_id = ? LIMIT 1",
      world.sessionId,
    );
    const startedAt = await runInDurableObject(
      world.stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ started_at: string }>("SELECT started_at FROM run WHERE id = 'run_1'")
          .one().started_at,
    );
    expect(row?.started_at).toBe(startedAt);
    expect(Date.parse(row?.ended_at ?? "")).toBeGreaterThanOrEqual(
      Date.parse(row?.started_at ?? ""),
    );
    expect(row?.day).toBe(row?.ended_at.slice(0, 10));
    expect(
      await d1(
        "SELECT runtime_id, runs, calls FROM usage_day WHERE workspace_id = 'ws_ses_proj_run' AND model_id = 'claude-sonnet-4-5'",
      ),
    ).toEqual([{ runtime_id: "opencode", runs: 1, calls: 2 }]);
    // The outbox is drained, and the ledger's growth is all handed over.
    await settle();
    expect(await outboxFacts(world)).toEqual([]);
    expect(
      await runInDurableObject(world.stub, (_instance, state) =>
        state.storage.sql
          .exec("SELECT model_id, calls FROM usage_projection ORDER BY model_id")
          .toArray(),
      ),
    ).toEqual([
      { model_id: "claude-opus-5-5", calls: 1 },
      { model_id: "claude-sonnet-4-5", calls: 2 },
    ]);
  });

  it("queues nothing again for a run already handed over, nor once storage is erased", async () => {
    const { world, bridge } = await runningWorld("ses_proj_again");
    await send(world, report());
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(async () => (await runRowsInD1(world.sessionId)).length === 1, "the run's row");
    await waitFor(async () => (await outboxFacts(world)).length === 0, "the drain");

    const queued = await runInDurableObject(world.stub, (instance, state) => {
      const session = instance.readSession();
      if (session === null) {
        throw new Error("the session row is missing");
      }
      // Nothing has grown since the run's end.
      projectRunUsage(instance, session, "run_1");
      const afterRepeat = state.storage.sql.exec("SELECT COUNT(*) AS n FROM outbox").one().n;
      // A call that has not been handed over, but the storage is gone.
      instance.erased = true;
      projectRunUsage(instance, session, "run_1");
      instance.erased = false;
      return [afterRepeat, state.storage.sql.exec("SELECT COUNT(*) AS n FROM outbox").one().n];
    });
    expect(queued).toEqual([0, 0]);
  });

  it("dates a run that never recorded its start or end by when it was queued and handed over", async () => {
    const { world } = await runningWorld("ses_proj_dates");
    await send(world, report());
    const fact = await runInDurableObject(world.stub, (instance, state) => {
      const sql = state.storage.sql;
      const session = instance.readSession();
      if (session === null) {
        throw new Error("the session row is missing");
      }
      sql.exec("UPDATE run SET started_at = NULL, ended_at = NULL WHERE id = 'run_1'");
      const queuedAt = sql
        .exec<{ q: string }>("SELECT queued_at AS q FROM run WHERE id = 'run_1'")
        .one().q;
      // A run the object has no row for falls back to the hand-over's time.
      projectRunUsage(instance, session, "run_gone");
      sql.exec("DELETE FROM outbox WHERE fact_type != ?", RUN_USAGE_FACT);
      const [gone] = sql
        .exec<{ payload_json: string }>(
          "SELECT payload_json FROM outbox WHERE fact_type = ?",
          RUN_USAGE_FACT,
        )
        .toArray();
      sql.exec("DELETE FROM outbox");
      sql.exec("DELETE FROM usage_projection");
      projectRunUsage(instance, session, "run_1");
      const [kept] = sql
        .exec<{ payload_json: string }>(
          "SELECT payload_json FROM outbox WHERE fact_type = ?",
          RUN_USAGE_FACT,
        )
        .toArray();
      return {
        queuedAt,
        gone: JSON.parse(gone?.payload_json ?? "{}"),
        kept: JSON.parse(kept?.payload_json ?? "{}"),
      };
    });
    expect(fact.gone.startedAt).toBe(fact.gone.endedAt);
    expect(fact.kept.startedAt).toBe(fact.queuedAt);
    expect(fact.kept.endedAt >= fact.queuedAt).toBe(true);
  });

  it("queues nothing for a run that made no model call", async () => {
    const world = await sessionOnRealDriver("ses_proj_none");
    const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
    await finishRun(world, bridge);
    await settle();
    expect(await outboxFacts(world)).toEqual([]);
    expect(await runRowsInD1(world.sessionId)).toEqual([]);
  });
});

describe("a sandbox's stop", () => {
  it("records its span and why it stopped, and gives a call made after the run's end to that run", async () => {
    const { world, bridge } = await runningWorld("ses_proj_stop");
    await send(world, report());
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(async () => (await runRowsInD1(world.sessionId)).length === 1, "the run's row");
    // A call the sandbox made after its run ended.
    await send(world, report());

    expect(await stopSandbox(world)).toEqual({ kind: "stopped", generation: 1 });
    await waitFor(
      async () =>
        (await d1("SELECT 1 FROM usage_sandbox_span WHERE session_id = ?", world.sessionId))
          .length === 1,
      "the span",
    );

    const [span] = await d1<Record<string, unknown>>(
      "SELECT generation, workspace_id, provider, reason, seconds, started_at, stopped_at, day FROM usage_sandbox_span WHERE session_id = ?",
      world.sessionId,
    );
    expect(span).toMatchObject({
      generation: 1,
      workspace_id: "ws_ses_proj_stop",
      provider: "modal",
      reason: "user_requested",
    });
    expect(span?.seconds).toBeGreaterThanOrEqual(0);
    expect(span?.day).toBe(String(span?.stopped_at).slice(0, 10));
    expect(
      await d1("SELECT spans FROM usage_sandbox_day WHERE workspace_id = 'ws_ses_proj_stop'"),
    ).toEqual([{ spans: 1 }]);

    await waitFor(
      async () => (await runRowsInD1(world.sessionId))[0]?.calls === 2,
      "the late call on the run's row",
    );
    // Topped up on the run's own row and day: still one run.
    expect(
      await d1(
        "SELECT runs, calls FROM usage_day WHERE workspace_id = 'ws_ses_proj_stop' AND model_id = 'claude-sonnet-4-5'",
      ),
    ).toEqual([{ runs: 1, calls: 2 }]);
  });

  it("names a failure, a replacement, and a stop with no recorded cause; ignores every other move", async () => {
    const world = await sessionOnRealDriver("ses_proj_reasons");
    await readyBridge(world, 1, { closeOnShutdown: true });
    const facts = await runInDurableObject(world.stub, (instance, state) => {
      const sql = state.storage.sql;
      for (const generation of [7, 8, 9]) {
        sql.exec(
          "INSERT INTO sandbox_attachment (generation, provider, state, started_at) VALUES (?, 'modal', 'active', '2026-12-03T10:00:00.000Z')",
          generation,
        );
      }
      sql.exec(
        "INSERT INTO sandbox_attachment (generation, provider, state, started_at) VALUES (10, 'modal', 'requested', NULL)",
      );
      sql.exec("DELETE FROM outbox");
      recordSandboxSpan(instance, 7, "failed");
      recordSandboxSpan(instance, 8, "replaced");
      recordSandboxSpan(instance, 9, "stopped");
      // Not an end, no such generation, and one that never started: nothing.
      recordSandboxSpan(instance, 9, "idle");
      recordSandboxSpan(instance, 99, "stopped");
      recordSandboxSpan(instance, 10, "failed");
      return sql
        .exec<{ fact_type: string; payload_json: string }>(
          "SELECT fact_type, payload_json FROM outbox ORDER BY rowid",
        )
        .toArray();
    });
    expect(facts.map((fact) => fact.fact_type)).toEqual([
      SANDBOX_SPAN_FACT,
      SANDBOX_SPAN_FACT,
      SANDBOX_SPAN_FACT,
    ]);
    expect(facts.map((fact) => JSON.parse(fact.payload_json).reason)).toEqual([
      "failed",
      "replaced",
      "stopped",
    ]);
  });

  it("keeps calls in the ledger when there is no current run to give them to", async () => {
    const { world } = await runningWorld("ses_proj_no_run");
    await send(world, report());
    const types = await runInDurableObject(world.stub, (instance, state) => {
      const sql = state.storage.sql;
      const session = instance.readSession();
      if (session === null) {
        throw new Error("the session row is missing");
      }
      sql.exec("DELETE FROM outbox");
      sql.exec("UPDATE session SET current_run_id = NULL");
      sql.exec(
        "INSERT INTO sandbox_attachment (generation, provider, state, started_at) VALUES (7, 'modal', 'active', '2026-12-03T10:00:00.000Z')",
      );
      recordSandboxSpan(instance, 7, "failed");
      flushUsage(instance, { ...session, currentRunId: null });
      return sql
        .exec<{ fact_type: string }>(
          "SELECT fact_type FROM outbox WHERE fact_type LIKE 'usage.%' ORDER BY sequence",
        )
        .toArray()
        .map((row) => row.fact_type);
    });
    expect(types).toEqual([SANDBOX_SPAN_FACT]);
  });

  it("records nothing for an object that holds no session", async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName("ses_proj_no_session"));
    const queued = await runInDurableObject(stub, (instance, state) => {
      recordSandboxSpan(instance, 1, "stopped");
      return state.storage.sql
        .exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'outbox'")
        .one().n === 0
        ? 0
        : state.storage.sql.exec("SELECT COUNT(*) AS n FROM outbox").one().n;
    });
    expect(queued).toBe(0);
  });

  it("records nothing once the session's storage is erased", async () => {
    const world = await sessionOnRealDriver("ses_proj_erased");
    await readyBridge(world, 1, { closeOnShutdown: true });
    const queued = await runInDurableObject(world.stub, (instance, state) => {
      state.storage.sql.exec("DELETE FROM outbox");
      instance.erased = true;
      recordSandboxSpan(instance, 1, "stopped");
      instance.erased = false;
      return state.storage.sql.exec("SELECT COUNT(*) AS n FROM outbox").one().n;
    });
    expect(queued).toBe(0);
  });
});

describe("a session whose ledger predates usage history", () => {
  it("takes the earlier ledger as already counted, and projects only later calls", async () => {
    const { world, bridge } = await runningWorld("ses_proj_older");
    // A ledger an older release kept, with no projection mark.
    await runInDurableObject(world.stub, (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO model_usage (provider, model_id, calls, interrupted_calls, long_context_calls, input_tokens,
           cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens)
         VALUES ('anthropic', 'claude-sonnet-4-5', 40, 0, 0, 9999, 0, 0, 0, 999, 0)`,
      );
      state.storage.sql.exec(
        "INSERT INTO usage_mark (id, since, reported_calls) VALUES (1, '2026-09-01T00:00:00.000Z', 40)",
      );
      instance.usageMemory.reset();
    });

    await send(world, report());
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(async () => (await runRowsInD1(world.sessionId)).length === 1, "the run's row");

    expect(await runRowsInD1(world.sessionId)).toEqual([
      expect.objectContaining({ calls: 1, input_tokens: 10, output_tokens: 30 }),
    ]);
  });

  it("projects nothing at a run's end for a session that has had no report since", async () => {
    const { world, bridge } = await runningWorld("ses_proj_unmarked");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO model_usage (provider, model_id, calls, interrupted_calls, long_context_calls, input_tokens,
           cached_input_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens)
         VALUES ('anthropic', 'claude-sonnet-4-5', 3, 0, 0, 1, 0, 0, 0, 1, 0)`,
      );
      state.storage.sql.exec(
        "INSERT INTO usage_mark (id, since, reported_calls) VALUES (1, '2026-09-01T00:00:00.000Z', 2)",
      );
    });
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
      "the run to end",
    );
    await settle();
    expect(await outboxFacts(world)).toEqual([]);
    expect(await runRowsInD1(world.sessionId)).toEqual([]);
  });
});

describe("the fact the object queues", () => {
  it("carries the run's absolute totals, so a top-up repeats what was already sent", async () => {
    const { world, bridge } = await runningWorld("ses_proj_fact");
    await send(world, report());
    // Hold the drain back so the queued facts can be read.
    await runInDurableObject(world.stub, (instance) => {
      instance.drainOutboxNow = async () => undefined;
    });
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(
      async () => (await outboxFacts(world)).some((fact) => fact.fact_type === RUN_USAGE_FACT),
      "the run's fact",
    );
    const [fact] = (await outboxFacts(world)).filter((row) => row.fact_type === RUN_USAGE_FACT);
    expect(JSON.parse(fact?.payload_json ?? "{}")).toMatchObject({
      runId: "run_1",
      runtimeId: "opencode",
      modelConnectionId: "conn_1",
      models: [
        {
          provider: "anthropic",
          modelId: "claude-sonnet-4-5",
          calls: 1,
          interruptedCalls: 0,
          longContextCalls: 0,
          inputTokens: 10,
          cachedInputTokens: 500,
          cacheWriteTokens: 40,
          cacheWrite1hTokens: 4,
          outputTokens: 30,
          reasoningTokens: 0,
        },
      ],
    });
  });
});
