// The session's usage ledger (record 06) through the object's real seams: the
// broker's report over `/internal/usage`, the rows it leaves, and the
// `usage.updated` events the object commits for them.

import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { MAX_USAGE_MODELS } from "@oncue/protocol";
import {
  ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS,
  ANTHROPIC_ANSWER_STREAM,
  ANTHROPIC_ANSWER_USAGE,
} from "@oncue/protocol/testing";
import { describe, expect, it, vi } from "vitest";
import { deriveKeyring, sealCredential } from "../broker/envelope";
import { mintToken } from "../broker/tokens";
import type { UsageReport } from "../broker/usage-ledger";
import worker from "../index";
import { handleForwardModelRequest } from "../routes/broker";
import {
  eventsOfType,
  finishRun,
  MODAL_CREDENTIAL,
  readyBridge,
  registerSessionWorlds,
  runRowOf,
  sessionOnRealDriver,
  settle,
  stubFor,
  waitFor,
} from "../test/session-world";
import { readLastActivityMs } from "./object/store-lifecycle";
import {
  MAX_QUIET_USAGE_EMITS,
  MAX_USAGE_MODEL_ID_CHARS,
  parseUsageReport,
  USAGE_EMIT_INTERVAL_MS,
} from "./object/usage";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

type World = Awaited<ReturnType<typeof sessionOnRealDriver>>;
type Stub = World["stub"];

const MODEL = "claude-sonnet-4-5";

function report(overrides: Partial<UsageReport> = {}): UsageReport {
  return {
    provider: "anthropic",
    modelId: MODEL,
    tokens: {
      inputTokens: 8,
      outputTokens: 377,
      cachedInputTokens: 11_333,
      cacheWriteTokens: 600,
      reasoningTokens: 0,
    },
    cacheWrite1hTokens: 327,
    interrupted: false,
    longContext: false,
    ...overrides,
  };
}

/** Hands the object a report body the way the broker's route does, and returns its answer. */
async function send(stub: Stub, body: unknown): Promise<unknown> {
  const response = await stub.fetch("https://session/internal/usage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}

interface LedgerRow extends Record<string, string | number> {
  provider: string;
  model_id: string;
  calls: number;
  interrupted_calls: number;
  long_context_calls: number;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
}

const ledgerRows = (stub: Stub) =>
  runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<LedgerRow>("SELECT * FROM model_usage ORDER BY provider, model_id")
      .toArray(),
  );

const markRow = (stub: Stub) =>
  runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql
        .exec<{ since: string; reported_calls: number }>(
          "SELECT since, reported_calls FROM usage_mark",
        )
        .toArray()[0] ?? null,
  );

interface UsageEvent {
  readonly runId: string | null;
  readonly sandboxGeneration: number;
  readonly runtimeSequence: number | null;
  readonly payload: {
    readonly since: string;
    readonly models: ReadonlyArray<Record<string, unknown> & { calls: number }>;
  };
}

const usageEvents = async (stub: Stub) =>
  (await eventsOfType(stub, "usage.updated")) as unknown as UsageEvent[];

/** A session with no repository whose first run has ended and whose bridge is connected. */
async function quietWorld(sessionId: string) {
  const world = await sessionOnRealDriver(sessionId);
  const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
  await finishRun(world, bridge);
  return { world, bridge };
}

/** A session with no repository and a run still executing. */
async function runningWorld(sessionId: string) {
  const world = await sessionOnRealDriver(sessionId);
  const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
  bridge.send(bridge.event("run.started", { runId: "run_1" }));
  await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
  return { world, bridge };
}

/** Makes the last event look `ms` old, as the clock would. */
const ageLastEmit = (stub: Stub, ms: number) =>
  runInDurableObject(stub, (instance) => {
    instance.usageMemory.emittedAtMs = Date.now() - ms;
  });

const remove = (world: World) =>
  runInDurableObject(world.stub, (instance) =>
    instance.deleteSession({ requestedByUserId: "user_1", modalCredential: MODAL_CREDENTIAL }),
  );

describe("the usage ledger's rows", () => {
  it("adds each call to its model's row, every kind as the broker gave it, and states the totals", async () => {
    const { world } = await quietWorld("ses_usage_totals");
    const queuedAt = await runInDurableObject(
      world.stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ queued_at: string }>("SELECT queued_at FROM run WHERE id = 'run_1'")
          .one().queued_at,
    );

    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });
    expect(
      await send(
        world.stub,
        report({
          tokens: {
            inputTokens: 2,
            outputTokens: 0,
            cachedInputTokens: 40,
            cacheWriteTokens: 5,
            reasoningTokens: 0,
          },
          cacheWrite1hTokens: 7,
          interrupted: true,
        }),
      ),
    ).toEqual({ kind: "recorded", emitted: true });
    expect(
      await send(
        world.stub,
        report({
          provider: "openai",
          modelId: "gpt-test",
          tokens: {
            inputTokens: 300_000,
            outputTokens: 50,
            cachedInputTokens: 1_000,
            cacheWriteTokens: 0,
            reasoningTokens: 25,
          },
          cacheWrite1hTokens: 0,
          longContext: true,
        }),
      ),
    ).toEqual({ kind: "recorded", emitted: true });

    // The short-lived cache write and the 1-hour write stay apart, as given.
    expect(await ledgerRows(world.stub)).toEqual([
      {
        provider: "anthropic",
        model_id: MODEL,
        calls: 2,
        interrupted_calls: 1,
        long_context_calls: 0,
        input_tokens: 10,
        cached_input_tokens: 11_373,
        cache_write_tokens: 605,
        cache_write_1h_tokens: 334,
        output_tokens: 377,
        reasoning_tokens: 0,
      },
      {
        provider: "openai",
        model_id: "gpt-test",
        calls: 1,
        interrupted_calls: 0,
        long_context_calls: 1,
        input_tokens: 300_000,
        cached_input_tokens: 1_000,
        cache_write_tokens: 0,
        cache_write_1h_tokens: 0,
        output_tokens: 50,
        reasoning_tokens: 25,
      },
    ]);
    // The ledger began with the run that was current at its first call.
    expect(await markRow(world.stub)).toEqual({ since: queuedAt, reported_calls: 3 });

    // No run was working, so each report was stated at once, as absolute totals.
    const events = await usageEvents(world.stub);
    expect(events.map((event) => event.payload.models.map((model) => model.calls))).toEqual([
      [1],
      [2],
      [2, 1],
    ]);
    const last = events[2] as UsageEvent;
    expect(last.runId).toBeNull();
    expect(last.runtimeSequence).toBeNull();
    expect(last.sandboxGeneration).toBe(1);
    expect(last.payload).toEqual({
      since: queuedAt,
      models: [
        {
          provider: "anthropic",
          modelId: MODEL,
          calls: 2,
          interruptedCalls: 1,
          longContextCalls: 0,
          tokens: {
            inputTokens: 10,
            outputTokens: 377,
            cachedInputTokens: 11_373,
            cacheWriteTokens: 605,
            reasoningTokens: 0,
          },
          cacheWrite1hTokens: 334,
        },
        {
          provider: "openai",
          modelId: "gpt-test",
          calls: 1,
          interruptedCalls: 0,
          longContextCalls: 1,
          tokens: {
            inputTokens: 300_000,
            outputTokens: 50,
            cachedInputTokens: 1_000,
            cacheWriteTokens: 0,
            reasoningTokens: 25,
          },
          cacheWrite1hTokens: 0,
        },
      ],
    });
  });

  it("begins the ledger at the report's own time when the session has no current run", async () => {
    const { world } = await quietWorld("ses_usage_no_run");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE session SET current_run_id = NULL");
    });
    const before = Date.now();

    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });

    const since = Date.parse((await markRow(world.stub))?.since ?? "");
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(Date.now());
    // A later report leaves the beginning where it was, and so does the
    // first report of a later wake, which no longer remembers the mark.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });
    expect(Date.parse((await markRow(world.stub))?.since ?? "")).toBe(since);
    await runInDurableObject(world.stub, (instance) => {
      instance.usageMemory.reset();
    });
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });
    expect(await markRow(world.stub)).toEqual({
      since: new Date(since).toISOString(),
      reported_calls: 3,
    });
  });

  it("holds a total at the largest number the timeline can carry", async () => {
    const { world } = await quietWorld("ses_usage_clamped");
    const huge = report({
      tokens: {
        inputTokens: Number.MAX_SAFE_INTEGER,
        outputTokens: Number.MAX_SAFE_INTEGER,
        cachedInputTokens: Number.MAX_SAFE_INTEGER,
        cacheWriteTokens: Number.MAX_SAFE_INTEGER,
        reasoningTokens: Number.MAX_SAFE_INTEGER,
      },
      cacheWrite1hTokens: Number.MAX_SAFE_INTEGER,
    });

    expect(await send(world.stub, huge)).toEqual({ kind: "recorded", emitted: true });
    expect(await send(world.stub, huge)).toEqual({ kind: "recorded", emitted: true });

    expect(await ledgerRows(world.stub)).toEqual([
      {
        provider: "anthropic",
        model_id: MODEL,
        calls: 2,
        interrupted_calls: 0,
        long_context_calls: 0,
        input_tokens: Number.MAX_SAFE_INTEGER,
        cached_input_tokens: Number.MAX_SAFE_INTEGER,
        cache_write_tokens: Number.MAX_SAFE_INTEGER,
        cache_write_1h_tokens: Number.MAX_SAFE_INTEGER,
        output_tokens: Number.MAX_SAFE_INTEGER,
        reasoning_tokens: Number.MAX_SAFE_INTEGER,
      },
    ]);
    expect(await usageEvents(world.stub)).toHaveLength(2);
  });

  it(`keeps at most ${MAX_USAGE_MODELS} models, refusing a new one past that and still counting the ones it has`, async () => {
    const { world } = await quietWorld("ses_usage_models");
    for (let index = 0; index < MAX_USAGE_MODELS; index += 1) {
      expect(
        await send(world.stub, report({ modelId: `model-${String(index).padStart(2, "0")}` })),
        `model ${index}`,
      ).toMatchObject({ kind: "recorded" });
    }

    expect(await send(world.stub, report({ modelId: "model-one-too-many" }))).toEqual({
      kind: "refused",
      reason: "too_many_models",
    });
    // The same id under the other provider is another key, and is refused too.
    expect(await send(world.stub, report({ provider: "openai", modelId: "model-00" }))).toEqual({
      kind: "refused",
      reason: "too_many_models",
    });

    const rows = await ledgerRows(world.stub);
    expect(rows).toHaveLength(MAX_USAGE_MODELS);
    expect(rows.every((row) => row.calls === 1)).toBe(true);
    expect(await send(world.stub, report({ modelId: "model-00" }))).toMatchObject({
      kind: "recorded",
    });
    expect((await ledgerRows(world.stub))[0]?.calls).toBe(2);
    // Every stated list fits the event's own bound.
    for (const event of await usageEvents(world.stub)) {
      expect(event.payload.models.length).toBeLessThanOrEqual(MAX_USAGE_MODELS);
    }
  });
});

describe("a report the ledger does not take", () => {
  it("writes nothing for an object that holds no session, and makes none", async () => {
    const empty = stubFor("ses_usage_never");

    expect(await send(empty, report())).toEqual({ kind: "no_session" });

    expect(await ledgerRows(empty)).toEqual([]);
    expect(await markRow(empty)).toBeNull();
    expect(await runInDurableObject(empty, (instance) => instance.readSession())).toBeNull();
  });

  it("writes nothing once a delete has reached the session, before or after its storage is erased", async () => {
    const { world } = await quietWorld("ses_usage_deleted");
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });
    await remove(world);

    // Tombstoned, its rows still there until the deletion job erases them.
    expect(await send(world.stub, report())).toEqual({ kind: "no_session" });
    expect((await ledgerRows(world.stub)).map((row) => row.calls)).toEqual([1]);
    expect(await usageEvents(world.stub)).toHaveLength(1);

    expect(await runInDurableObject(world.stub, (instance) => instance.eraseSession())).toEqual({
      kind: "erased",
    });
    // The erase forgets when the ledger last published, with everything else.
    expect(
      await runInDurableObject(world.stub, (instance) => ({ ...instance.usageMemory })),
    ).toEqual({ emittedAtMs: null, quietEmits: 0, marked: false, projectionMarked: false });

    expect(await send(world.stub, report())).toEqual({ kind: "no_session" });
    expect(await ledgerRows(world.stub)).toEqual([]);
    expect(await markRow(world.stub)).toBeNull();
    expect(await usageEvents(world.stub)).toEqual([]);
  });

  it("writes nothing for a delete that arrived before any session", async () => {
    const stub = stubFor("ses_usage_tombstone_only");
    await runInDurableObject(stub, (instance) =>
      instance.deleteSession({ requestedByUserId: "user_1", modalCredential: MODAL_CREDENTIAL }),
    );

    expect(await send(stub, report())).toEqual({ kind: "no_session" });
    expect(await ledgerRows(stub)).toEqual([]);
  });

  const tokens = report().tokens;
  const malformed: readonly (readonly [string, unknown])[] = [
    ["text that is not JSON", "{not json"],
    ["an empty body", ""],
    ["null", null],
    ["bare text", "report"],
    ["a number", 7],
    ["an array", [report()]],
    ["an empty object", {}],
    ["a missing field", { ...report(), longContext: undefined }],
    ["a field it does not know", { ...report(), sessionId: "ses_other" }],
    ["a prompt beside the counts", { ...report(), prompt: "the user's words" }],
    ["a provider it does not know", { ...report(), provider: "mistral" }],
    ["a provider that is not text", { ...report(), provider: 1 }],
    ["an empty model id", { ...report(), modelId: "" }],
    [
      "a model id one over the longest",
      { ...report(), modelId: "m".repeat(MAX_USAGE_MODEL_ID_CHARS + 1) },
    ],
    ["a model id that is not text", { ...report(), modelId: 45 }],
    ["tokens that are not an object", { ...report(), tokens: 100 }],
    ["tokens as a list", { ...report(), tokens: [1, 2, 3, 4, 5] }],
    ["a missing token kind", { ...report(), tokens: { ...tokens, reasoningTokens: undefined } }],
    ["a token kind it does not know", { ...report(), tokens: { ...tokens, audioTokens: 1 } }],
    ["a negative count", { ...report(), tokens: { ...tokens, inputTokens: -1 } }],
    ["a fractional count", { ...report(), tokens: { ...tokens, outputTokens: 1.5 } }],
    ["a count written as text", { ...report(), tokens: { ...tokens, cachedInputTokens: "12" } }],
    ["a null count", { ...report(), tokens: { ...tokens, cacheWriteTokens: null } }],
    [
      "a count past the safe integers",
      { ...report(), tokens: { ...tokens, reasoningTokens: Number.MAX_SAFE_INTEGER + 1 } },
    ],
    [
      "a count too large to be a number",
      JSON.stringify(report()).replace('"cacheWrite1hTokens":327', '"cacheWrite1hTokens":1e999'),
    ],
    ["a negative 1-hour write", { ...report(), cacheWrite1hTokens: -5 }],
    ["an interrupted flag that is not a boolean", { ...report(), interrupted: 1 }],
    ["a long-context flag that is not a boolean", { ...report(), longContext: "false" }],
  ];

  it("refuses anything that is not a report, without reading or writing a row", async () => {
    const { world } = await quietWorld("ses_usage_malformed");
    const queries: string[] = [];
    let restore = (): void => undefined;
    await runInDurableObject(world.stub, (_instance, state) => {
      const sql = state.storage.sql;
      const exec = sql.exec;
      sql.exec = ((...args: Parameters<typeof exec>) => {
        queries.push(args[0]);
        return exec.apply(sql, args);
      }) as typeof exec;
      restore = () => {
        sql.exec = exec;
      };
    });
    try {
      for (const [what, body] of malformed) {
        expect(await send(world.stub, body), what).toEqual({
          kind: "refused",
          reason: "malformed",
        });
      }
    } finally {
      await runInDurableObject(world.stub, () => restore());
    }

    expect(queries).toEqual([]);
    expect(await ledgerRows(world.stub)).toEqual([]);
    expect(await markRow(world.stub)).toBeNull();
    expect(await usageEvents(world.stub)).toEqual([]);
  });

  it("takes a model id of exactly the longest length, and zero for every count", () => {
    const longest = report({
      modelId: "m".repeat(MAX_USAGE_MODEL_ID_CHARS),
      tokens: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
      cacheWrite1hTokens: 0,
    });
    expect(parseUsageReport(JSON.parse(JSON.stringify(longest)))).toEqual(longest);
  });
});

describe("how often the ledger is stated", () => {
  it("states 50 reports inside a minute of a working run at most twice, and the run's end brings the totals level", async () => {
    const { world, bridge } = await runningWorld("ses_usage_working");
    const reports = 50;

    const answers: unknown[] = [];
    for (let index = 0; index < reports; index += 1) {
      answers.push(await send(world.stub, report()));
    }

    // The first of a wake is stated; the rest wait for the run's end or the interval.
    expect(answers[0]).toEqual({ kind: "recorded", emitted: true });
    expect(answers.slice(1)).toEqual(
      Array.from({ length: reports - 1 }, () => ({ kind: "recorded", emitted: false })),
    );
    const during = await usageEvents(world.stub);
    expect(during.length).toBeLessThanOrEqual(2);
    expect(during.at(-1)?.payload.models[0]?.calls).toBe(1);
    // The ledger itself is never behind.
    expect((await ledgerRows(world.stub))[0]?.calls).toBe(reports);
    expect((await markRow(world.stub))?.reported_calls).toBe(1);

    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
      "the run to end",
    );
    await settle();

    const after = await usageEvents(world.stub);
    expect(after).toHaveLength(2);
    expect(after[1]?.payload.models).toEqual([
      {
        provider: "anthropic",
        modelId: MODEL,
        calls: reports,
        interruptedCalls: 0,
        longContextCalls: 0,
        tokens: {
          inputTokens: 8 * reports,
          outputTokens: 377 * reports,
          cachedInputTokens: 11_333 * reports,
          cacheWriteTokens: 600 * reports,
          reasoningTokens: 0,
        },
        cacheWrite1hTokens: 327 * reports,
      },
    ]);
    expect((await markRow(world.stub))?.reported_calls).toBe(reports);
  });

  it("states a working run's report once the last event is an interval old", async () => {
    const { world } = await runningWorld("ses_usage_interval");
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: false });

    await ageLastEmit(world.stub, USAGE_EMIT_INTERVAL_MS - 5_000);
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: false });
    await ageLastEmit(world.stub, USAGE_EMIT_INTERVAL_MS);
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });

    expect((await usageEvents(world.stub)).map((event) => event.payload.models[0]?.calls)).toEqual([
      1, 4,
    ]);
  });

  it("holds reports back while the run waits on an approval, and not once it is paused", async () => {
    const { world } = await runningWorld("ses_usage_states");
    const setRunState = (state: string) =>
      runInDurableObject(world.stub, (_instance, storage) => {
        storage.storage.sql.exec("UPDATE run SET state = ? WHERE id = 'run_1'", state);
      });
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });

    await setRunState("waiting_for_approval");
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: false });
    // A paused run's end is not coming soon, so the call its pause cut off is stated now.
    await setRunState("paused");
    expect(await send(world.stub, report({ interrupted: true }))).toEqual({
      kind: "recorded",
      emitted: true,
    });
  });

  it("commits nothing at a run's end when the timeline is level, or when the session has no ledger", async () => {
    const { world, bridge } = await runningWorld("ses_usage_level");
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });

    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
      "the run to end",
    );
    await settle();
    expect(await usageEvents(world.stub)).toHaveLength(1);

    const none = await quietWorld("ses_usage_no_ledger");
    await settle();
    expect(await usageEvents(none.world.stub)).toEqual([]);
    expect(await markRow(none.world.stub)).toBeNull();
  });

  it("states a report made after the run has ended at once, a few to an interval and then no more", async () => {
    const { world } = await quietWorld("ses_usage_quiet");

    const answers: unknown[] = [];
    for (let index = 0; index < MAX_QUIET_USAGE_EMITS + 3; index += 1) {
      answers.push(await send(world.stub, report()));
    }

    // One that was due, the interval's few more, and then the rest are held.
    expect(answers).toEqual([
      ...Array.from({ length: 1 + MAX_QUIET_USAGE_EMITS }, () => ({
        kind: "recorded",
        emitted: true,
      })),
      { kind: "recorded", emitted: false },
      { kind: "recorded", emitted: false },
    ]);
    expect(await usageEvents(world.stub)).toHaveLength(1 + MAX_QUIET_USAGE_EMITS);
    expect((await ledgerRows(world.stub))[0]?.calls).toBe(MAX_QUIET_USAGE_EMITS + 3);

    // The next interval states what was held, and allows its own few again.
    await ageLastEmit(world.stub, USAGE_EMIT_INTERVAL_MS);
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });
    const events = await usageEvents(world.stub);
    expect(events.at(-1)?.payload.models[0]?.calls).toBe(MAX_QUIET_USAGE_EMITS + 4);
    for (let index = 0; index < MAX_QUIET_USAGE_EMITS; index += 1) {
      expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });
    }
    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: false });
  });

  it("does not count as the sandbox's activity, so model calls alone hold no idle sandbox up", async () => {
    const { world } = await quietWorld("ses_usage_idle");
    const activity = () =>
      runInDurableObject(world.stub, (_instance, state) =>
        readLastActivityMs(state.storage.sql, 1),
      );
    const before = await activity();
    expect(before).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await send(world.stub, report())).toEqual({ kind: "recorded", emitted: true });
    await settle();

    expect(await usageEvents(world.stub)).toHaveLength(1);
    expect(await activity()).toBe(before);
  });
});

describe("a forwarded model call reaching its session's ledger", () => {
  const PROMPT = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] });

  /** A real sealed key on the world's connection and a model token for its sandbox, as the object mints them. */
  async function brokerAccess(world: World): Promise<string> {
    const credential = await deriveKeyring(env.ONCUE_BROKER_KEYRING, "credential");
    const token = await deriveKeyring(env.ONCUE_BROKER_KEYRING, "token");
    if (credential.kind !== "ok" || token.kind !== "ok") {
      throw new Error("the test runner always configures a keyring");
    }
    await env.DB.prepare(
      "UPDATE model_connection SET credential_reference = ? WHERE connection_id = 'conn_1'",
    )
      .bind(
        await sealCredential(
          credential.keyring,
          { connectionId: "conn_1", workspaceId: world.workspaceId, provider: "anthropic" },
          "sk-ant-usage-test-0001",
        ),
      )
      .run();
    await waitFor(
      async () =>
        (
          await env.DB.prepare("SELECT state FROM session_index WHERE session_id = ?")
            .bind(world.sessionId)
            .first<{ state: string }>()
        )?.state === "active",
      "the session's projection",
    );
    return mintToken(
      token.keyring,
      {
        sessionId: world.sessionId,
        sandboxGeneration: 1,
        connectionId: "conn_1",
        workspaceId: world.workspaceId,
        modelId: MODEL,
        effort: null,
      },
      Date.now(),
    );
  }

  /** Answers the provider's path with `answer`; every other call goes on to the world's controller. */
  function answerProviderWith(answer: () => Response): void {
    const worldFetch = globalThis.fetch;
    globalThis.fetch = ((input: unknown, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).endsWith("/v1/messages")
        ? Promise.resolve(answer())
        : worldFetch(input as string, init)) as typeof fetch;
  }

  const forwardRequest = (world: World, bearer: string) =>
    new Request(`https://oncue.example/api/broker/sessions/${world.sessionId}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: PROMPT,
    });

  it("adds a complete answer to the session's ledger and its timeline, through the route's own call to the object", async () => {
    const { world } = await quietWorld("ses_usage_forwarded");
    const bearer = await brokerAccess(world);
    answerProviderWith(
      () =>
        new Response(ANTHROPIC_ANSWER_STREAM, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const work: Promise<unknown>[] = [];

    const response = await handleForwardModelRequest(
      forwardRequest(world, bearer),
      env,
      world.sessionId,
      (pending) => work.push(pending),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(ANTHROPIC_ANSWER_STREAM);
    await Promise.all(work);

    const expected = {
      provider: "anthropic",
      model_id: MODEL,
      calls: 1,
      interrupted_calls: 0,
      long_context_calls: 0,
      input_tokens: ANTHROPIC_ANSWER_USAGE.inputTokens,
      cached_input_tokens: ANTHROPIC_ANSWER_USAGE.cacheReadTokens,
      cache_write_tokens:
        ANTHROPIC_ANSWER_USAGE.cacheWriteTokens - ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS,
      cache_write_1h_tokens: ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS,
      output_tokens: ANTHROPIC_ANSWER_USAGE.outputTokens,
      reasoning_tokens: 0,
    };
    expect(await ledgerRows(world.stub)).toEqual([expected]);
    const events = await usageEvents(world.stub);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.models[0]).toMatchObject({ modelId: MODEL, calls: 1 });
  });

  /**
   * A reader that gives up cancels the answer's stream, and the report is
   * made after that, by the promise the forward registered while the request
   * was handled. The request goes through the Worker's own entry and its
   * execution context. What this cannot show is the runtime turning a real
   * client's disconnect into that cancel: the test pool has no such client.
   */
  it("still counts a call whose reader gives up partway, as interrupted, once the Worker's waitUntil work is done", async () => {
    const { world } = await quietWorld("ses_usage_cancelled");
    const bearer = await brokerAccess(world);
    const opening = ANTHROPIC_ANSWER_STREAM.slice(
      0,
      ANTHROPIC_ANSWER_STREAM.indexOf("event: content_block_start"),
    );
    let upstreamCancelled = false;
    answerProviderWith(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              // The provider's opening event, then an answer that never ends.
              controller.enqueue(new TextEncoder().encode(opening));
            },
            cancel() {
              upstreamCancelled = true;
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );
    const ctx = createExecutionContext();

    const response = await worker.fetch(
      forwardRequest(world, bearer) as Parameters<typeof worker.fetch>[0],
      env,
      ctx,
    );
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    expect((await reader.read()).done).toBe(false);
    expect(await ledgerRows(world.stub)).toEqual([]);
    await reader.cancel();
    await waitOnExecutionContext(ctx);

    expect(upstreamCancelled).toBe(true);
    expect(await ledgerRows(world.stub)).toEqual([
      {
        provider: "anthropic",
        model_id: MODEL,
        calls: 1,
        interrupted_calls: 1,
        long_context_calls: 0,
        input_tokens: ANTHROPIC_ANSWER_USAGE.inputTokens,
        cached_input_tokens: ANTHROPIC_ANSWER_USAGE.cacheReadTokens,
        cache_write_tokens:
          ANTHROPIC_ANSWER_USAGE.cacheWriteTokens - ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS,
        cache_write_1h_tokens: ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS,
        output_tokens: 0,
        reasoning_tokens: 0,
      },
    ]);
    expect((await usageEvents(world.stub)).at(-1)?.payload.models[0]).toMatchObject({
      calls: 1,
      interruptedCalls: 1,
    });
  });
});
