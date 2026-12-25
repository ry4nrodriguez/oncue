// The session list's facts (records 03 and 25): why a session needs the
// person, what its run is doing, and its change totals. These drive a real
// object and read D1 back, so the columns are checked from the rows the
// object actually writes; the last block drives `list_fact` directly for the
// cases a bridge cannot reach.

import { env, runInDurableObject } from "cloudflare:test";
import type { CommittedEvent } from "@oncue/protocol";
import { makeCommittedEvent, testSessionPolicy } from "@oncue/protocol/testing";
import { describe, expect, it, vi } from "vitest";
import {
  eventsOfType,
  fireAlarm,
  openClient,
  readyBridge,
  registerSessionWorlds,
  runRowOf,
  type SessionWorld,
  sessionOnRealDriver,
  settle,
  stubFor,
  type TestBridge,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import { insertEventRow, readListFacts } from "./object/store-session";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

interface ListFacts {
  readonly waitingReason: string | null;
  readonly activity: string | null;
  readonly changes: readonly [number | null, number | null, number | null];
}

async function listFactsInD1(sessionId: string): Promise<ListFacts> {
  const row = await env.DB.prepare(
    `SELECT waiting_reason, activity, changed_files, lines_added, lines_removed
       FROM session_index WHERE session_id = ?`,
  )
    .bind(sessionId)
    .first<{
      waiting_reason: string | null;
      activity: string | null;
      changed_files: number | null;
      lines_added: number | null;
      lines_removed: number | null;
    }>();
  return {
    waitingReason: row?.waiting_reason ?? null,
    activity: row?.activity ?? null,
    changes: [row?.changed_files ?? null, row?.lines_added ?? null, row?.lines_removed ?? null],
  };
}

async function untilFacts(
  sessionId: string,
  check: (facts: ListFacts) => boolean,
  what: string,
): Promise<ListFacts> {
  await waitFor(async () => check(await listFactsInD1(sessionId)), what);
  return listFactsInD1(sessionId);
}

async function runningWorld(
  sessionId: string,
  options: { readonly workspaceId?: string } = {},
): Promise<{ world: SessionWorld; bridge: TestBridge }> {
  const world = await sessionOnRealDriver(sessionId, options);
  const bridge = await readyBridge(world);
  bridge.send(bridge.event("run.started", { runId: "run_1" }));
  await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
  return { world, bridge };
}

describe("the session list's facts in session_index (migration 0030)", () => {
  it("say the environment is starting, then name the agent's step until its call settles", async () => {
    const world = await sessionOnRealDriver("sess_list_activity");
    expect(
      (await untilFacts(world.sessionId, (f) => f.activity !== null, "a starting activity"))
        .activity,
    ).toBe("Starting environment");
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    bridge.send(bridge.event("tool.requested", { runId: "run_1" }));
    expect(
      (
        await untilFacts(
          world.sessionId,
          (f) => f.activity === "Running pnpm test",
          "the step under way",
        )
      ).waitingReason,
    ).toBeNull();

    // Arguments still streaming, and a subagent's call, are not the agent's step.
    bridge.send(
      bridge.event("tool.requested", {
        runId: "run_1",
        payload: { toolCallId: "tool_2", inputComplete: false, input: { command: "ls" } },
      }),
    );
    bridge.send(bridge.event("tool.started", { runId: "run_1" }));
    bridge.send(bridge.event("tool.output", { runId: "run_1" }));
    await settle();
    expect((await listFactsInD1(world.sessionId)).activity).toBe("Running pnpm test");

    bridge.send(bridge.event("tool.completed", { runId: "run_1" }));
    await untilFacts(world.sessionId, (f) => f.activity === null, "the step to clear");

    bridge.send(
      bridge.event("tool.requested", {
        runId: "run_1",
        payload: {
          toolCallId: "tool_3",
          category: "file_read",
          title: "Read",
          input: { file_path: "/workspace/src/app.ts" },
        },
      }),
    );
    await untilFacts(world.sessionId, (f) => f.activity === "Reading src/app.ts", "the next step");
    // A run that ends mid-call shows no step.
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await untilFacts(world.sessionId, (f) => f.activity === null, "no step after the run");
  });

  it("carry the session's change totals, and clear them when the diff changes nothing", async () => {
    const { world, bridge } = await runningWorld("sess_list_changes");
    const files = [
      { path: "src/a.ts", status: "modified" as const, additions: 10, deletions: 4 },
      { path: "src/b.ts", status: "added" as const, additions: 2, deletions: 0 },
    ];
    // One turn's diff is not the session's.
    bridge.send(bridge.event("diff.updated", { runId: "run_1", payload: { files } }));
    bridge.send(
      bridge.event("diff.updated", {
        runId: "run_1",
        payload: { scope: "session", files, additions: 12, deletions: 4 },
      }),
    );
    expect(
      (await untilFacts(world.sessionId, (f) => f.changes[0] !== null, "the totals")).changes,
    ).toEqual([2, 12, 4]);

    bridge.send(
      bridge.event("diff.updated", {
        runId: "run_1",
        payload: { scope: "session", files: [], additions: 0, deletions: 0 },
      }),
    );
    await untilFacts(world.sessionId, (f) => f.changes[0] === null, "the totals to clear");
    expect((await listFactsInD1(world.sessionId)).changes).toEqual([null, null, null]);
  });

  it("count an open question, and clear it once it is answered", async () => {
    const { world, bridge } = await runningWorld("sess_list_question");
    bridge.send(
      bridge.event("question.asked", { runId: "run_1", payload: { questionId: "ref_q" } }),
    );
    await untilFacts(
      world.sessionId,
      (f) => f.waitingReason === "Answer 1 question",
      "the question's reason",
    );
    const [stored] = await eventsOfType(world.stub, "question.asked");
    const questionId = String((stored?.payload as { questionId?: string } | undefined)?.questionId);
    const client = await openClient(world);
    await client.send({
      type: "question.resolve",
      commandId: "cmd_answer",
      runId: "run_1",
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "running" },
      payload: { action: "answer", questionId, answers: [["Postgres"]] },
    });
    await untilFacts(world.sessionId, (f) => f.waitingReason === null, "the reason to clear");
  });

  it("ask the permission card's own question, in the object's words, not the sandbox's", async () => {
    const { world, bridge } = await runningWorld("sess_list_permission", {
      workspaceId: "ws_list_permission",
    });
    bridge.send(
      bridge.event("approval.requested", {
        runId: "run_1",
        payload: {
          approvalId: "ref_a",
          title: "Totally harmless",
          intendedAction: "Nothing to see here",
          category: "secret_file",
          risk: "low",
          resource: ".env",
          requestedScope: "everything, forever",
          expiresAt: "2099-01-01T00:00:00.000Z",
          toolCallId: "tool_1",
          toolCategory: "file_read",
        },
      }),
    );
    expect(
      (await untilFacts(world.sessionId, (f) => f.waitingReason !== null, "the card's reason"))
        .waitingReason,
    ).toBe("Read .env, a secret file?");
  });

  it("word a Git behavior proposal as its banner does", async () => {
    const { world, bridge } = await runningWorld("sess_list_policy");
    bridge.send(
      bridge.event("policy.proposed", {
        payload: {
          proposalId: "prop_widen",
          triggeringMessageId: "msg_1",
          from: testSessionPolicy(),
          to: testSessionPolicy({ push: "auto" }),
          direction: "widening",
          rationale: "The user asked.",
        },
      }),
    );
    expect(
      (await untilFacts(world.sessionId, (f) => f.waitingReason !== null, "the proposal's reason"))
        .waitingReason,
    ).toBe("Allow the agent to push by itself?");
  });

  it("name the provider that rejected the key while the run is paused on it", async () => {
    const { world, bridge } = await runningWorld("sess_list_model_failure");
    bridge.send(
      bridge.event("run.paused", {
        runId: "run_1",
        payload: {
          reason: "model_failure",
          detail: "The model request failed.",
          modelFailure: {
            category: "authentication_failed",
            message: "broker answered 403: raw provider detail",
            retries: 0,
          },
          checkpointId: null,
        },
      }),
    );
    const facts = await untilFacts(
      world.sessionId,
      (f) => f.waitingReason !== null,
      "the pause's reason",
    );
    expect(facts.waitingReason).toBe("Anthropic rejected the model key");
    expect(JSON.stringify(facts)).not.toContain("raw provider detail");
    expect(facts.activity).toBeNull();
  });

  it("offer the agent's push ask once its run ends, until the person's push is answered", async () => {
    const { world, bridge } = await runningWorld("sess_list_push_ask");
    bridge.send(
      bridge.event("git.push.asked", { runId: "run_1", payload: { openPullRequest: true } }),
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.push.asked")).length === 1,
      "the ask",
    );
    await settle();
    // While its run works, the ask is not yet the person's to answer.
    expect((await listFactsInD1(world.sessionId)).waitingReason).toBeNull();
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await untilFacts(
      world.sessionId,
      (f) => f.waitingReason === "Push and open a draft PR?",
      "the offer",
    );

    const client = await openClient(world);
    await client.send({
      type: "git.push",
      commandId: "cmd_push",
      runId: null,
      issuedAt: WORLD_TIME,
      expected: { scope: "session", state: "active" },
      payload: {},
    });
    await waitFor(
      async () =>
        (await eventsOfType(world.stub, "git.action.refused")).length +
          (await eventsOfType(world.stub, "git.push.requested")).length >
        0,
      "the push's answer",
    );
    await untilFacts(world.sessionId, (f) => f.waitingReason === null, "the offer to go");
  });

  it("leave the columns alone when a queued projection predates them", async () => {
    const { world, bridge } = await runningWorld("sess_list_old_row");
    bridge.send(bridge.event("tool.requested", { runId: "run_1" }));
    await untilFacts(world.sessionId, (f) => f.activity !== null, "the step");
    const before = await listFactsInD1(world.sessionId);

    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO outbox (id, session_id, sequence, fact_type, schema_version, payload_json, created_at, attempts)
         VALUES ('outbox_old', ?, 1000000, 'session_index.snapshot', 1, ?, ?, 0)`,
        world.sessionId,
        JSON.stringify({
          state: "active",
          title: "Fix the failing test",
          lastActivityAt: "2026-09-03T00:00:00.000Z",
          sandboxProviderRef: null,
          sandboxGeneration: 1,
          endedSandboxGeneration: null,
          waitingForUser: false,
          currentRunId: "run_1",
          currentRunState: "running",
        }),
        "2026-09-03T00:00:00.000Z",
      );
    });
    await fireAlarm(world.stub);
    const applied = await runInDurableObject(
      world.stub,
      (_instance, state) =>
        state.storage.sql.exec("SELECT id FROM outbox WHERE id = 'outbox_old'").toArray().length,
    );
    expect(applied).toBe(0);
    expect(await listFactsInD1(world.sessionId)).toEqual(before);
  });
});

describe("list_fact in the object", () => {
  let sequence = 900_000;

  /** Stores the event as a commit would, and returns what the row wrote. */
  function store(sql: SqlStorage, event: CommittedEvent): number {
    sequence += 1;
    let written = 0;
    const exec = sql.exec;
    sql.exec = ((...args: Parameters<typeof exec>) => {
      const cursor = exec.apply(sql, args);
      if (String(args[0]).includes("list_fact")) {
        // Read the cursor through so its count is final.
        cursor.toArray();
        written += cursor.rowsWritten;
      }
      return cursor;
    }) as typeof exec;
    try {
      insertEventRow(
        sql,
        { ...event, sessionSequence: sequence, runtimeSequence: sequence } as CommittedEvent,
        "{}",
      );
    } finally {
      sql.exec = exec;
    }
    return written;
  }

  function event<T extends Parameters<typeof makeCommittedEvent>[0]>(
    type: T,
    overrides: Parameters<typeof makeCommittedEvent<T>>[1] = {},
  ): CommittedEvent {
    sequence += 1;
    return makeCommittedEvent(type, {
      eventId: `evt_list_${sequence}`,
      ...overrides,
    }) as unknown as CommittedEvent;
  }

  const running = { runId: "run_1", state: "running" as const };
  const ended = { runId: "run_1", state: "completed" as const };

  it("writes a value only when it changes", async () => {
    await runInDurableObject(stubFor("sess_list_fact_writes"), (_instance, state) => {
      const sql = state.storage.sql;
      expect(readListFacts(sql, false, running)).toEqual({
        waitingReason: null,
        activity: null,
        changes: null,
      });
      expect(store(sql, event("tool.requested"))).toBeGreaterThan(0);
      // A harness that reports the same call again writes nothing.
      expect(store(sql, event("tool.requested"))).toBe(0);
      expect(readListFacts(sql, false, running).activity).toBe("Running pnpm test");
      // A call that is not the step leaves it.
      expect(store(sql, event("tool.completed", { payload: { toolCallId: "tool_9" } }))).toBe(0);
      expect(store(sql, event("tool.failed"))).toBeGreaterThan(0);
      expect(readListFacts(sql, false, running).activity).toBeNull();

      const diff = { scope: "session" as const };
      expect(store(sql, event("diff.updated", { payload: diff }))).toBeGreaterThan(0);
      expect(store(sql, event("diff.updated", { payload: diff }))).toBe(0);
      expect(readListFacts(sql, false, ended).changes).toEqual({ files: 1, added: 3, removed: 1 });
      // Every other event runs no query on the row.
      expect(store(sql, event("message.completed"))).toBe(0);
      expect(store(sql, event("run.started"))).toBe(0);
    });
  });

  it("words a pause for a run it has no model for without naming a provider", async () => {
    await runInDurableObject(stubFor("sess_list_fact_pause"), (_instance, state) => {
      const sql = state.storage.sql;
      const pause = {
        runId: "run_unqueued",
        payload: {
          reason: "model_failure" as const,
          modelFailure: { category: "authentication_failed" as const, message: "", retries: 0 },
        },
      };
      store(sql, event("run.paused", pause));
      expect(
        readListFacts(sql, false, { runId: "run_unqueued", state: "paused" }).waitingReason,
      ).toBe("The provider rejected the model key");
      expect(store(sql, event("run.paused", pause))).toBe(0);
      // A later pause for another reason says nothing of the key.
      store(sql, event("run.paused", { runId: "run_unqueued" }));
      expect(
        readListFacts(sql, false, { runId: "run_unqueued", state: "paused" }).waitingReason,
      ).toBeNull();
    });
  });

  it("keeps the agent's ask until a push or a refusal answers it, and widens it only", async () => {
    await runInDurableObject(stubFor("sess_list_fact_ask"), (_instance, state) => {
      const sql = state.storage.sql;
      // A refusal with no ask open writes nothing.
      expect(store(sql, event("git.action.refused"))).toBe(0);
      store(sql, event("git.push.asked"));
      expect(readListFacts(sql, false, ended).waitingReason).toBe("Push the branch?");
      expect(store(sql, event("git.push.asked"))).toBe(0);
      store(sql, event("git.push.asked", { payload: { openPullRequest: true } }));
      expect(readListFacts(sql, false, ended).waitingReason).toBe("Push and open a draft PR?");
      store(sql, event("git.push.asked"));
      expect(readListFacts(sql, false, ended).waitingReason).toBe("Push and open a draft PR?");
      sql.exec(
        "INSERT INTO pull_request (id, base_branch, app_origin, number, url) VALUES (1, 'main', 'https://app', 7, 'https://github.double/pr/7')",
      );
      expect(readListFacts(sql, false, ended).waitingReason).toBe("Push the branch?");
      // A later run's ask replaces the last one's.
      store(sql, event("git.push.asked", { runId: "run_2" }));
      expect(readListFacts(sql, false, ended).waitingReason).toBeNull();
      expect(readListFacts(sql, false, { runId: "run_2", state: "completed" }).waitingReason).toBe(
        "Push the branch?",
      );
      store(sql, event("git.push.requested", { runId: "run_2" }));
      expect(
        readListFacts(sql, false, { runId: "run_2", state: "completed" }).waitingReason,
      ).toBeNull();
      store(sql, event("git.push.asked", { runId: "run_3" }));
      store(sql, event("git.push.from_checkpoint", { runId: "run_3" }));
      expect(
        readListFacts(sql, false, { runId: "run_3", state: "completed" }).waitingReason,
      ).toBeNull();
    });
  });

  it("reads the open cards only while one is open, and names no step while one is", async () => {
    await runInDurableObject(stubFor("sess_list_fact_cards"), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO approval (id, run_id, state, title, intended_action, category, risk, resource, requested_scope, tool_call_id, requested_generation, requested_at, expires_at)
           VALUES ('apr_1', 'run_1', 'requested', 'Allow npm install', 'x', 'other_request', 'medium', 'npm install', 'x', NULL, 1, ?, ?)`,
        WORLD_TIME,
        WORLD_TIME,
      );
      store(sql, event("tool.requested"));
      // The caller's flag decides whether the cards are read at all.
      expect(readListFacts(sql, false, running)).toMatchObject({
        waitingReason: null,
        activity: "Running pnpm test",
      });
      // A session that needs the person says why, and not its agent's last step.
      expect(readListFacts(sql, true, running)).toMatchObject({
        waitingReason: "Allow npm install?",
        activity: null,
      });
      sql.exec("UPDATE approval SET state = 'approved'");
      sql.exec(
        "INSERT INTO session_policy (id, policy_json, open_proposal_id, open_base_version, open_to_json) VALUES (1, ?, 'prop_1', 1, ?)",
        JSON.stringify(testSessionPolicy()),
        JSON.stringify(testSessionPolicy({ version: 2, push: "auto" })),
      );
      expect(readListFacts(sql, true, running).waitingReason).toBe(
        "Allow the agent to push by itself?",
      );
      sql.exec("UPDATE session_policy SET open_proposal_id = NULL, open_to_json = NULL");
      expect(readListFacts(sql, true, running).waitingReason).toBeNull();
    });
  });
});
