// What a bridge frame costs in rows read. Durable Objects are billed by rows
// read and the Workers Free plan stops an account at 5 million a day, so a
// frame's reads must not grow with the event log (record 01). A long log sits
// behind a live generation here.

import { env, runInDurableObject } from "cloudflare:test";
import { buildWithdrawFrame } from "@oncue/bridge";
import {
  encodeTerminalFrame,
  KEEPALIVE_REPLY,
  KEEPALIVE_REQUEST,
  SIDE_LIMITS,
  TERMINAL_LIMITS,
} from "@oncue/protocol";
import { makeEvent, testSessionPolicy } from "@oncue/protocol/testing";
import { describe, expect, it, vi } from "vitest";
import { deriveKeyring, sealCredential } from "../broker/envelope";
import { openListSocket } from "../test/list-socket";
import { previewWorld, ticketThrough } from "../test/preview-world";
import { createProviderDouble } from "../test/provider-double";
import {
  allowSubagentStart,
  completeVerification,
  eventCount,
  eventsOfType,
  finishRun,
  fireAlarm,
  OWNER_USER_ID,
  openClient,
  quietRepositoryWorld,
  REAL_KEYRING_VALUE,
  REPOSITORY,
  REPOSITORY_ID,
  readyBridge,
  recordCheck,
  registerSessionWorlds,
  runRowOf,
  runStartCommand,
  sessionOnRealDriver,
  settle,
  stubFor,
  TASK_BRANCH,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import { openedTerminal, terminalWorld } from "../test/terminal-world";
import { SOON_SPACING_MS } from "../workspace/session-signal";
import { MAX_ITEMS_PER_RECONCILE } from "./feedback-model";
import { PROVISION_CHECK_MS } from "./lifecycle";
import {
  LATE_STOP_MAX_ATTEMPTS,
  LATE_STOPS_PER_ALARM,
  MAX_PREPARE_POLLS,
  PROVISION_PACING,
} from "./object/constants";
import { countHeldMessages, queueFrameFor } from "./object/held-messages";
import type { SideChatResult } from "./object/side-chat";
import { MAX_COVER_RUNS } from "./publish-cover";
import { REPLAY_READS } from "./resume-replay";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const LOG_ROWS = 5_000;
/**
 * The costliest frame here (a backed `run.verified`) reads about 40 rows, so
 * 45 leaves headroom while still failing any read that grows with the log: a
 * scan costs 5,000 rows.
 */
const READ_BUDGET_PER_FRAME = 45;

/**
 * An alarm wake reads each of its owners' facts once, by key: about 50 rows
 * when the lifecycle has a check to make. 100 leaves room and still fails a
 * scan of the log.
 */
const READ_BUDGET_PER_WAKE = 100;

/** Commits `LOG_ROWS` durable rows to the generation, as a long run would have left them. */
async function seedLongLog(sessionId: string, generation: number): Promise<void> {
  await runInDurableObject(stubFor(sessionId), (_instance, state) => {
    const last = state.storage.sql
      .exec<{ m: number }>("SELECT COALESCE(MAX(session_sequence), 0) AS m FROM event")
      .one().m;
    const at = new Date().toISOString();
    for (let i = 1; i <= LOG_ROWS; i += 1) {
      state.storage.sql.exec(
        `INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        last + i,
        `evt_seeded_${i}`,
        "tool.completed",
        null,
        generation,
        null,
        at,
        at,
        "{}",
      );
    }
  });
}

interface ReadCost {
  readonly total: number;
  /** The heaviest queries, so a failure names the one that scans. */
  readonly heaviest: ReadonlyArray<readonly [string, number]>;
  /** How many times each query ran, for a read that must happen once and not per frame. */
  readonly runs: ReadonlyMap<string, number>;
  /** Rows each query read in all. */
  readonly rows: ReadonlyMap<string, number>;
  /** Rows each query wrote in all. */
  readonly written: ReadonlyMap<string, number>;
}

/**
 * Sums `rowsRead` over every query run while `act` does. The test's own reads
 * count too, so `act` waits only on the run row, one lookup by id.
 */
async function rowsReadWhile(sessionId: string, act: () => Promise<void>): Promise<ReadCost> {
  const cursors: QueryRun[] = [];
  let restore = (): void => undefined;
  await runInDurableObject(stubFor(sessionId), (_instance, state) => {
    const sql = state.storage.sql;
    const exec = sql.exec;
    sql.exec = ((...args: Parameters<typeof exec>) => {
      const cursor = exec.apply(sql, args);
      cursors.push(queryRun(args[0], cursor));
      return cursor;
    }) as typeof exec;
    restore = () => {
      sql.exec = exec;
    };
  });
  try {
    await act();
  } finally {
    await runInDurableObject(stubFor(sessionId), () => restore());
  }
  return readCostOf(cursors);
}

/** One query that ran, with the cursor that says how many rows it read. */
interface QueryRun {
  readonly query: string;
  readonly cursor: { readonly rowsRead: number; readonly rowsWritten: number };
}

function queryRun(
  query: string,
  cursor: { readonly rowsRead: number; readonly rowsWritten: number },
): QueryRun {
  return { query: query.replace(/\s+/g, " ").slice(0, 160), cursor };
}

function readCostOf(cursors: readonly QueryRun[]): ReadCost {
  const byQuery = new Map<string, number>();
  const runs = new Map<string, number>();
  const written = new Map<string, number>();
  for (const { query, cursor } of cursors) {
    byQuery.set(query, (byQuery.get(query) ?? 0) + cursor.rowsRead);
    runs.set(query, (runs.get(query) ?? 0) + 1);
    written.set(query, (written.get(query) ?? 0) + cursor.rowsWritten);
  }
  return {
    runs,
    rows: byQuery,
    written,
    total: cursors.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
    heaviest: [...byQuery.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5),
  };
}

describe("rows read per bridge frame", () => {
  it("does not grow with the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    const before = await eventCount(world.stub);

    const deltas = 20;
    const messages = 10;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      for (let i = 0; i < deltas; i += 1) {
        bridge.send(bridge.event("message.delta", { runId: "run_1" }));
      }
      for (let i = 0; i < messages; i += 1) {
        bridge.send(
          bridge.event("message.completed", {
            runId: "run_1",
            payload: {
              messageId: `msg_read_cost_${i}`,
              role: "assistant",
              parts: [{ type: "text", text: `Step ${i} done.` }],
            },
          }),
        );
      }
      // Frames arrive in order on one socket, so the run's terminal state
      // means every frame before it has been handled.
      bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
        "the run to end",
      );
      await settle();
    });

    expect(await eventCount(world.stub)).toBeGreaterThanOrEqual(before + messages + 2);
    const frames = 1 + deltas + messages + 1;
    const heaviest = JSON.stringify(cost.heaviest);
    expect(cost.total).toBeGreaterThan(0);
    expect(cost.total / frames, heaviest).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * The completion gate (record 14) reads only the run's check rows, its
   * summary, and each evidence artifact by id, so log length does not matter.
   */
  it("judging a forged run.verified does not read the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_forged");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      bridge.send(bridge.event("run.verified", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
        "the downgraded outcome",
      );
      await settle();
    });

    expect(await eventsOfType(world.stub, "run.verified")).toEqual([]);
    const frames = 2;
    const figures = `forged run.verified: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  it("judging a backed run.verified reads its records and not the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_backed");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      await recordCheck(world, bridge, { checkId: "chk_test" });
      completeVerification(bridge);
      bridge.send(bridge.event("run.verified", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "verified",
        "the verified outcome",
      );
      await settle();
    });

    expect(await eventsOfType(world.stub, "run.verified")).toHaveLength(1);
    // run.started, verification.started, artifact.uploading, verification.result,
    // verification.completed, run.verified; the artifact's completion through
    // the object's upload path is counted with them.
    const frames = 6;
    const figures = `backed run.verified: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * The proposal gate reads four rows by key per `policy.proposed`. A refused
   * frame writes nothing but still pays its reads, so all outcomes are measured.
   */
  it("judging policy.proposed frames does not read the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_policy");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    const propose = (proposalId: string, push: "auto" | "never", triggeringMessageId: string) =>
      bridge.event("policy.proposed", {
        payload: {
          proposalId,
          triggeringMessageId,
          from: testSessionPolicy(),
          to: testSessionPolicy({ push }),
          direction: "narrowing",
          rationale: "The user asked.",
        },
      });

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      bridge.send(propose("prop_cost_forged", "auto", "msg_forged"));
      bridge.send(propose("prop_cost_held", "auto", "msg_1"));
      bridge.send(propose("prop_cost_applied", "never", "msg_1"));
      await waitFor(
        async () => (await eventsOfType(world.stub, "policy.updated")).length === 1,
        "the narrowing to apply",
      );
      await settle();
    });

    expect(await eventsOfType(world.stub, "policy.proposed")).toHaveLength(2);
    const frames = 4;
    const figures = `policy.proposed: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * Record 07: the agent's `git_push` ask reads its run's row and its ask
   * count in one keyed statement, and the run's end reads two keyed rows when
   * there is an ask to decide. A forged ask for an ended run is measured too.
   */
  it("judging git.push.asked frames, and the push the run's end decides, do not read the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_push_ask");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    // `userAsked` makes the run's end decide a push, the heavier path; an ask
    // without it stands as an offer and reads less.
    const ask = (runId: string) =>
      bridge.event("git.push.asked", {
        runId,
        payload: { openPullRequest: true, userAsked: true },
      });

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      bridge.send(ask("run_forged"));
      bridge.send(ask("run_1"));
      bridge.send(ask("run_1"));
      await waitFor(
        async () => (await eventsOfType(world.stub, "git.push.asked")).length === 2,
        "the asks",
      );
      bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
      await waitFor(
        async () =>
          (await eventsOfType(world.stub, "git.action.refused")).length +
            (await eventsOfType(world.stub, "git.push.requested")).length ===
          1,
        "the run's end to decide the ask",
      );
      await settle();
    });

    const frames = 5;
    const figures = `git.push.asked: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  it("judging git.branch.rename_asked frames, and the rename the run's end decides, do not read the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_rename_ask", {
      repository: { ...REPOSITORY, taskBranch: null },
    });
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    const ask = (runId: string, userAsked = true) =>
      bridge.event("git.branch.rename_asked", {
        runId,
        payload: { words: "login redirect fix", userAsked },
      });

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      bridge.send(ask("run_forged"));
      bridge.send(ask("run_1", false));
      bridge.send(ask("run_1"));
      bridge.send(ask("run_1"));
      await waitFor(
        async () => (await eventsOfType(world.stub, "git.branch.rename_asked")).length === 2,
        "the asks",
      );
      bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
      await waitFor(
        async () =>
          (await eventsOfType(world.stub, "git.branch.renamed")).length +
            (await eventsOfType(world.stub, "git.action.refused")).length ===
          1,
        "the run's end to decide the rename",
      );
      await settle();
    });

    const frames = 6;
    const figures = `git.branch.rename_asked: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * A subagent's start reads the run row, its own row, and the approval that
   * allowed its call by key, and the run's subagents on its sandbox by index
   * (at most the run's bound); its end
   * and each of its tagged messages and calls read its row by key, and the run
   * row too when that row does not support the frame. Refused frames are
   * measured too.
   */
  it("judging subagent frames does not read the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_agents");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    const agents = ["ses_cost_a", "ses_cost_b", "ses_cost_c", "ses_cost_d"];
    for (const agentId of agents) {
      await allowSubagentStart(world, "run_1", `call_${agentId}`);
    }

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      for (const agentId of agents) {
        bridge.send(
          bridge.event("agent.started", {
            runId: "run_1",
            payload: { agentId, parentToolCallId: `call_${agentId}` },
          }),
        );
        bridge.send(
          bridge.event("tool.requested", {
            runId: "run_1",
            payload: { toolCallId: `call_in_${agentId}`, agentId },
          }),
        );
        bridge.send(
          bridge.event("message.completed", {
            runId: "run_1",
            payload: {
              messageId: `msg_${agentId}`,
              role: "assistant",
              parts: [{ type: "text", text: "Found it." }],
              agentId,
            },
          }),
        );
        bridge.send(bridge.event("agent.completed", { runId: "run_1", payload: { agentId } }));
      }
      // Refused: a second start of a known subagent, an end for one never
      // started, and a call under an agentId nothing announced.
      bridge.send(
        bridge.event("agent.started", {
          runId: "run_1",
          payload: { agentId: "ses_cost_a", parentToolCallId: "call_again" },
        }),
      );
      bridge.send(
        bridge.event("agent.completed", { runId: "run_1", payload: { agentId: "ses_cost_x" } }),
      );
      bridge.send(
        bridge.event("tool.requested", {
          runId: "run_1",
          payload: { toolCallId: "call_in_ses_cost_x", agentId: "ses_cost_x" },
        }),
      );
      bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
        "the run to end",
      );
      await settle();
    });

    expect(await eventsOfType(world.stub, "agent.completed")).toHaveLength(agents.length);
    expect(await eventsOfType(world.stub, "tool.requested")).toHaveLength(agents.length);
    const frames = 1 + agents.length * 4 + 3 + 1;
    const figures = `subagents: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
    for (const [query, rows] of cost.heaviest) {
      expect(rows, query).toBeLessThan(LOG_ROWS);
    }
  });

  /**
   * A publish's report (commit, push, checkpoint) is matched to the `publish`
   * row by key. A forged report a sandbox could send is measured too.
   */
  it("a publish's report does not read the event log", async () => {
    const { world, bridge } = await quietRepositoryWorld("ses_read_cost_publish");
    const client = await openClient(world);
    await client.send({
      type: "git.push",
      commandId: "cmd_allow",
      runId: null,
      issuedAt: WORLD_TIME,
      expected: { scope: "session", state: "active" },
      payload: {},
    });
    await waitFor(() => bridge.grants("push").length === 1, "the publish's grant");
    const pushId = String((bridge.grants("push")[0] as { grantId: string }).grantId);
    await seedLongLog(world.sessionId, 1);

    const head = "c".repeat(40);
    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("git.push.completed", { runId: "run_1" }));
      bridge.send(bridge.event("git.committed", { runId: "run_1" }));
      bridge.send(
        bridge.event("git.push.completed", {
          runId: "run_1",
          payload: { pushId, branch: "oncue/task", headSha: head, remoteSha: head },
        }),
      );
      bridge.send(
        bridge.event("repository.checkpointed", {
          runId: "run_1",
          payload: {
            checkpointId: "ckpt_cost",
            kind: "branch_push",
            headSha: head,
            bundle: null,
            reason: "user_requested",
          },
        }),
      );
      await waitFor(
        () => world.github.calls.filter((call) => call.tokenRevoked).length >= 2,
        "the push token's revocation",
      );
      await settle();
    });

    expect(await eventsOfType(world.stub, "git.push.completed")).toHaveLength(1);
    const frames = 4;
    const figures = `publish report: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * `sandbox.checkpoint_failed` settles a publish and signals the stop, both
   * keyed. A sandbox can send it unprompted and repeatedly, so repeats are measured.
   */
  it("a failed checkpoint's report does not read the event log", async () => {
    const { world, bridge } = await quietRepositoryWorld("ses_read_cost_ckpt_failed");
    await seedLongLog(world.sessionId, 1);

    const failed = (checkpointId: string) =>
      bridge.event("sandbox.checkpoint_failed", {
        payload: { checkpointId, reason: "user", failure: "add_failed", durationMs: 120 },
      });
    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(failed("ckpt_cost_1"));
      bridge.send(failed("ckpt_cost_2"));
      bridge.send(failed("ckpt_cost_3"));
      bridge.send(failed("ckpt_cost_4"));
      await settle();
    });

    // Counted outside the measurement: the harness's own read of the log by
    // type is a full scan, and it is not the object's cost.
    expect(await eventsOfType(world.stub, "sandbox.checkpoint_failed")).toHaveLength(4);
    const frames = 4;
    const figures = `checkpoint failed: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
    console.log(figures);
  });

  /** A workspace with one saved name for the world's repository, and that name pinned as optional. */
  async function approvalWorld(sessionId: string) {
    const world = await sessionOnRealDriver(sessionId, { repository: REPOSITORY });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO github_installation (
           installation_row_id, workspace_id, github_installation_id, github_user_id,
           account_login, account_type, status, user_token_reference, refresh_token_reference,
           user_token_expires_at, refresh_token_expires_at, last_verified_at, created_at, updated_at
         ) VALUES ('ins_cost', 'ws_1', 4001, 42, 'acme', 'Organization', 'active', 'oncue1.1.n.c', 'oncue1.1.n.r', ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).bind(WORLD_TIME, WORLD_TIME, WORLD_TIME, WORLD_TIME, WORLD_TIME),
      env.DB.prepare(
        `INSERT INTO repository_connection (
           repository_connection_id, workspace_id, installation_row_id, github_repository_id,
           full_name, default_branch, status, created_at, updated_at
         ) VALUES ('rpc_cost', 'ws_1', 'ins_cost', ?, 'acme/widgets', 'main', 'verified', ?, ?)
         ON CONFLICT DO NOTHING`,
      ).bind(REPOSITORY_ID, WORLD_TIME, WORLD_TIME),
      env.DB.prepare(
        `INSERT INTO development_secret (
           secret_id, workspace_id, repository_connection_id, name, value_reference, status, created_at, updated_at
         ) VALUES ('dsc_cost', 'ws_1', 'rpc_cost', 'STRIPE_TEST_KEY', 'oncue1.1.n.v', 'active', ?, ?)
         ON CONFLICT DO NOTHING`,
      ).bind(WORLD_TIME, WORLD_TIME),
      // The placeholder envelope opens under no key, and D1 outlives the test,
      // so the row's state is stated here.
      env.DB.prepare(
        "UPDATE development_secret SET status = 'active' WHERE secret_id = 'dsc_cost'",
      ),
    ]);
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO session_secret (name, kind, selected, supplied_generation) VALUES ('STRIPE_TEST_KEY', 'optional', 0, NULL)",
      );
    });
    const bridge = await readyBridge(world);
    const request = (ref: string, resource: string) =>
      bridge.event("approval.requested", {
        runId: "run_1",
        payload: {
          approvalId: ref,
          title: "x",
          intendedAction: "x",
          category: "development_secret",
          risk: "low",
          resource,
          requestedScope: "x",
          expiresAt: "2099-01-01T00:00:00.000Z",
          toolCallId: null,
        },
      });
    return { world, bridge, request };
  }

  /**
   * `approval.requested` is judged by key and the partial open-approval index.
   * Measured: a refused frame, an admitted one, and an honest repeat.
   */
  it("judging approval.requested frames does not read the event log", async () => {
    const { world, bridge, request } = await approvalWorld("ses_read_cost_approval");
    await seedLongLog(world.sessionId, 1);

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      bridge.send(request("ref_cost_refused", "DEPLOY_KEY"));
      bridge.send(request("ref_cost_admitted", "STRIPE_TEST_KEY"));
      bridge.send(request("ref_cost_repeat", "STRIPE_TEST_KEY"));
      await waitFor(() => bridge.frames("bridge.approval").length === 3, "three answers");
      await settle();
    });

    expect(await eventsOfType(world.stub, "approval.requested")).toHaveLength(1);
    const frames = 4;
    const figures = `approval.requested: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * A harness permission ask comes once per tool call that asks, so its
   * judgement reads by key and the partial open-approval index. Measured: a
   * saved choice answering at once, a repeat answered before any rule, a card
   * opening, and an honest repeat while it is open.
   */
  it("judging permission asks does not read the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_permission", {
      body: { approvalMode: "session" },
    });
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    const ask = (ref: string, category: string) =>
      bridge.event("approval.requested", {
        runId: "run_1",
        payload: {
          approvalId: ref,
          title: "x",
          intendedAction: "x",
          category: category as "outside_project",
          risk: "low",
          resource: "/etc/hosts",
          requestedScope: "x",
          expiresAt: "2099-01-01T00:00:00.000Z",
          toolCallId: null,
        },
      });

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      bridge.send(ask("ref_auto", "other_request"));
      await waitFor(() => bridge.frames("bridge.approval").length === 1, "the automatic answer");
      // A repeat under the quiet ten: one keyed row read and written, no record.
      bridge.send(ask("ref_quiet", "repeated_action"));
      await waitFor(() => bridge.frames("bridge.approval").length === 2, "the quiet answer");
      bridge.send(ask("ref_card", "secret_file"));
      bridge.send(ask("ref_repeat", "secret_file"));
      await waitFor(() => bridge.frames("bridge.approval").length === 4, "four answers");
      await settle();
    });

    expect(bridge.frames("bridge.approval").map((frame) => frame.outcome)).toEqual([
      "allowed",
      "allowed",
      "pending",
      "refused",
    ]);
    const frames = 5;
    const figures = `permission asks: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
    console.log(figures);
  });

  /** The redactor is rebuilt from names once per wake after an eviction, never per frame. */
  it("rebuilding the redactor after a wake reads once, not per frame", async () => {
    const { world, bridge } = await approvalWorld("ses_read_cost_redactor");
    await seedLongLog(world.sessionId, 1);
    await runInDurableObject(world.stub, (instance, state) => {
      state.storage.sql.exec(
        "UPDATE session_secret SET supplied_generation = 1 WHERE name = 'STRIPE_TEST_KEY'",
      );
      // What an eviction does to the two things kept only in memory.
      const held = instance as unknown as {
        pendingRedactionSecrets: readonly string[];
        redactorGeneration: number | null;
      };
      held.pendingRedactionSecrets = [];
      held.redactorGeneration = null;
    });

    const frames = 30;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      for (let i = 0; i < frames - 2; i += 1) {
        bridge.send(bridge.event("message.delta", { runId: "run_1" }));
      }
      bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
        "the run to end",
      );
      await settle();
    });

    const rebuilds = [...cost.runs.entries()].filter(([query]) =>
      query.startsWith("SELECT secret_id FROM secret_sent WHERE generation"),
    );
    const figures = `redactor rebuild: ${JSON.stringify(rebuilds)}; ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(
      rebuilds.map(([, count]) => count),
      figures,
    ).toEqual([1]);
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * While a run waits for a person the alarm can fire many times; each rearm
   * reads the open card through the partial index, never the log.
   */
  it("an alarm with an approval open, and the decision, do not read the event log", async () => {
    const { world, bridge, request } = await approvalWorld("ses_read_cost_waiting");
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    bridge.send(request("ref_cost_waiting", "STRIPE_TEST_KEY"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "approval.requested")).length === 1,
      "the open approval",
    );
    await seedLongLog(world.sessionId, 1);
    const [stored] = await eventsOfType(world.stub, "approval.requested");
    const approvalId = (stored?.payload as { approvalId: string } | undefined)?.approvalId;
    const client = await openClient(world);

    const alarms = 5;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let index = 0; index < alarms; index += 1) {
        await fireAlarm(world.stub);
      }
      await client.send({
        type: "approval.resolve",
        commandId: "cmd_cost_resolve",
        runId: "run_1",
        issuedAt: WORLD_TIME,
        expected: { scope: "run", state: "waiting_for_approval" },
        payload: {
          approvalId,
          decision: "rejected",
        },
      });
      await settle();
    });

    expect(await eventsOfType(world.stub, "approval.resolved")).toHaveLength(1);
    expect(await eventsOfType(world.stub, "approval.expired")).toEqual([]);
    const steps = alarms + 1;
    const figures = `waiting: ${cost.total} rows over ${steps} steps (${alarms} alarms and one decision), ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / steps, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * A bridge's withdrawal finds the card through the partial open-card index;
   * one naming no open card reads the generation's newest card by its index.
   * Measured: withdrawals for unknown references, then the real one.
   */
  it("judging bridge.withdraw frames does not read the event log", async () => {
    const { world, bridge, request } = await approvalWorld("ses_read_cost_withdraw");
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    bridge.send(request("ref_cost_withdraw", "STRIPE_TEST_KEY"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "approval.requested")).length === 1,
      "the open approval",
    );
    await seedLongLog(world.sessionId, 1);
    const identity = { sessionId: world.sessionId, generation: 1 };
    const unknown = 4;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let index = 0; index < unknown; index += 1) {
        bridge.client.send(JSON.stringify(buildWithdrawFrame(identity, `ref_unknown_${index}`)));
      }
      bridge.client.send(JSON.stringify(buildWithdrawFrame(identity, "ref_cost_withdraw")));
      await waitFor(
        async () => (await eventsOfType(world.stub, "approval.expired")).length === 1,
        "the withdrawn card",
      );
    });
    const frames = unknown + 1;
    const figures = `bridge.withdraw: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
    console.log(figures);
  });

  /**
   * `question.asked` is judged by key and the partial open-question index, and
   * a question that waits is read the same way on each alarm and commit.
   * Measured: a refused frame, an admitted one, an honest repeat, alarms while
   * it waits, and the answer.
   */
  it("judging question.asked frames, waiting, and the answer do not read the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_question");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    const ask = (ref: string, runId = "run_1") =>
      bridge.event("question.asked", { runId, payload: { questionId: ref } });
    const client = await openClient(world);

    const alarms = 5;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      bridge.send(ask("ref_cost_refused", "run_other"));
      bridge.send(ask("ref_cost_admitted"));
      bridge.send(ask("ref_cost_repeat"));
      await waitFor(() => bridge.frames("bridge.question").length === 2, "two refusals");
      await settle();
      for (let index = 0; index < alarms; index += 1) {
        await fireAlarm(world.stub);
      }
      const [stored] = await eventsOfType(world.stub, "question.asked");
      await client.send({
        type: "question.resolve",
        commandId: "cmd_cost_question",
        runId: "run_1",
        issuedAt: WORLD_TIME,
        expected: { scope: "run", state: "running" },
        payload: {
          action: "answer",
          questionId: (stored?.payload as { questionId: string } | undefined)?.questionId,
          answers: [["Postgres"]],
        },
      });
      await settle();
    });

    expect(await eventsOfType(world.stub, "question.answered")).toHaveLength(1);
    const steps = 4 + alarms + 1;
    const figures = `question: ${cost.total} rows over ${steps} steps, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / steps, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  const PAUSE_READ = "SELECT run_id, envelope_json FROM event WHERE event_type = 'run.paused'";
  const pauseFor = (
    bridge: Awaited<ReturnType<typeof readyBridge>>,
    category: "authentication_failed" | "usage_limit_reached",
  ) =>
    bridge.event("run.paused", {
      runId: "run_1",
      payload: {
        reason: "model_failure",
        detail: `Model request failed: ${category}`,
        modelFailure: { category, message: "The provider refused the request.", retries: 0 },
        checkpointId: null,
      },
    });

  /**
   * While a run is paused, every rearm and alarm asks why, so that a rejected
   * key stops its sandbox at once. The answer is the newest pause of the
   * generation, one row from the end of an index, however long the log grew
   * before the pause or after it. A run that is not paused never asks.
   */
  it("a paused run's rearms and alarms read its pause in one row, and a working run's read none", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_paused");
    const bridge = await readyBridge(world);

    const working = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "running",
        "the run to start",
      );
      await fireAlarm(world.stub);
      await settle();
    });
    expect([...working.runs.keys()].filter((query) => query.startsWith(PAUSE_READ))).toEqual([]);

    // Paused on a failure that leaves the sandbox up, so the reads go on.
    bridge.send(pauseFor(bridge, "usage_limit_reached"));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "paused",
      "the pause",
    );
    // The long log lands after the pause, where a read that walked the
    // generation looking for it would have to cross every row.
    await seedLongLog(world.sessionId, 1);

    const messages = 10;
    const alarms = 5;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < messages; i += 1) {
        bridge.send(
          bridge.event("message.completed", {
            runId: "run_1",
            payload: {
              messageId: `msg_paused_cost_${i}`,
              role: "assistant",
              parts: [{ type: "text", text: `Late line ${i}.` }],
            },
          }),
        );
      }
      await settle();
      for (let index = 0; index < alarms; index += 1) {
        await fireAlarm(world.stub);
      }
      await settle();
    });

    expect(await eventsOfType(world.stub, "sandbox.idle")).toEqual([]);
    const pauseReads = [...cost.runs.entries()].filter(([query]) => query.startsWith(PAUSE_READ));
    const steps = messages + alarms;
    const figures = `paused: ${cost.total} rows over ${steps} steps, pause reads ${JSON.stringify(pauseReads)}, ${JSON.stringify(cost.heaviest)}`;
    expect(pauseReads, figures).toHaveLength(1);
    const [query, runs] = pauseReads[0] as [string, number];
    expect(runs, figures).toBeGreaterThanOrEqual(steps);
    expect(cost.rows.get(query), figures).toBe(runs);
    expect(cost.total / steps, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  /**
   * A rejected key's pause makes the stop due at once: the frame's rearm sets
   * the alarm, and the alarm begins the stop and issues the checkpoint with
   * its push grant. That is one frame and one wake with several commits, about
   * 300 rows, every read keyed; 500 leaves room and still fails a scan of the log.
   */
  it("a rejected key's pause and the stop it starts do not read the event log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_rejected_key", {
      repository: REPOSITORY,
    });
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(
      async () => (await runRowOf(world.stub, "run_1")).state === "running",
      "the run to start",
    );
    await seedLongLog(world.sessionId, 1);

    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(pauseFor(bridge, "authentication_failed"));
      await waitFor(
        () => bridge.commands("checkpoint.create").length >= 1,
        "the checkpoint command",
      );
      await settle();
    });

    expect(await eventsOfType(world.stub, "sandbox.idle")).toHaveLength(1);
    const figures = `rejected key: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total, figures).toBeLessThan(500);
    for (const [query, rows] of cost.heaviest) {
      expect(rows, query).toBeLessThan(READ_BUDGET_PER_WAKE);
    }
  });

  /** The resume replay runs once per resume with a bound per event type, so a long log costs only the bounds. */
  it("composing the resume replay reads each event type's bound, not the log", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_replay");
    await readyBridge(world);
    await seedLongLog(world.sessionId, 1);

    const cost = await rowsReadWhile(world.sessionId, async () => {
      await runInDurableObject(world.stub, (instance) => {
        const object = instance as unknown as {
          readSession(): unknown;
          composeContext(session: unknown, reason: string, start: unknown): string;
        };
        const text = object.composeContext(
          object.readSession(),
          "resume",
          runStartCommand("cmd_replay_cost", "msg_replay_cost", "Carry on"),
        );
        expect(text).toContain("[OnCue session context]");
      });
    });

    // The log holds 5,000 tool.completed rows and little else; the replay
    // reads that type's bound of them, and one row for each other read.
    const toolBound = REPLAY_READS.find((read) => read.type === "tool.completed")?.limit ?? 0;
    const figures = `replay: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total, figures).toBeLessThan(toolBound + 50);
  });

  /**
   * A run's subagents can write many times the rows its primary agent does.
   * The replay reads the primary agent's rows through their own index, so a
   * subagent's rows neither push an earlier turn's past the bound nor cost a
   * read.
   */
  it("composing the resume replay does not read a subagent's rows", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_replay_agents");
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    bridge.send(
      bridge.event("tool.requested", {
        runId: "run_1",
        payload: { toolCallId: "call_primary", title: "Read src/retry.ts" },
      }),
    );
    bridge.send(
      bridge.event("tool.completed", { runId: "run_1", payload: { toolCallId: "call_primary" } }),
    );
    await finishRun(world, bridge);
    const messageBound = REPLAY_READS.find((read) => read.type === "message.completed")?.limit ?? 0;
    const toolBound = REPLAY_READS.find((read) => read.type === "tool.requested")?.limit ?? 0;
    const perType = Math.max(messageBound, toolBound) + 100;
    await runInDurableObject(world.stub, (_instance, state) => {
      const sql = state.storage.sql;
      let sequence = sql
        .exec<{ m: number }>("SELECT MAX(session_sequence) AS m FROM event")
        .one().m;
      const seed = (event: { readonly type: string; readonly eventId: string }) => {
        sequence += 1;
        sql.exec(
          `INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          sequence,
          event.eventId,
          event.type,
          "run_1",
          1,
          null,
          WORLD_TIME,
          WORLD_TIME,
          JSON.stringify(event),
        );
      };
      for (let i = 0; i < perType; i += 1) {
        seed(
          makeEvent("tool.requested", {
            eventId: `evt_agent_call_${i}`,
            runId: "run_1",
            payload: { toolCallId: `call_agent_${i}`, title: "grep", agentId: "ses_many" },
          }),
        );
        seed(
          makeEvent("tool.completed", {
            eventId: `evt_agent_done_${i}`,
            runId: "run_1",
            payload: { toolCallId: `call_agent_${i}`, agentId: "ses_many" },
          }),
        );
        seed(
          makeEvent("message.completed", {
            eventId: `evt_agent_message_${i}`,
            runId: "run_1",
            payload: {
              messageId: `msg_agent_${i}`,
              role: "assistant",
              parts: [{ type: "text", text: "A subagent's own words." }],
              agentId: "ses_many",
            },
          }),
        );
      }
    });

    let text = "";
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await runInDurableObject(world.stub, (instance) => {
        const object = instance as unknown as {
          readSession(): unknown;
          composeContext(session: unknown, reason: string, start: unknown): string;
        };
        text = object.composeContext(
          object.readSession(),
          "resume",
          runStartCommand("cmd_replay_agents", "msg_replay_agents", "Carry on"),
        );
      });
    });

    expect(text).toContain("I changed the assertion and the test passes.");
    expect(text).toContain("Read src/retry.ts");
    expect(text).not.toContain("A subagent's own words.");
    const figures = `replay beside subagents: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total, figures).toBeLessThan(100);
  });

  /**
   * The index over the primary agent's rows reads each stored envelope as
   * JSON, and SQLite refuses JSON nested past its depth limit. A tool input is
   * the sandbox's and bounded by size, not depth, so such a frame must still
   * be stored.
   */
  it("stores a frame nested deeper than SQLite reads JSON", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_deep_json");
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    let nested: unknown = "bottom";
    for (let depth = 0; depth < 1_500; depth += 1) {
      nested = [nested];
    }
    bridge.send(
      bridge.event("tool.requested", {
        runId: "run_1",
        payload: { toolCallId: "call_deep", input: { nested } },
      }),
    );
    await finishRun(world, bridge);
    const stored = await eventsOfType(world.stub, "tool.requested");
    expect(stored.map((event) => (event.payload as { toolCallId: string }).toolCallId)).toEqual([
      "call_deep",
    ]);
  });
});

describe("rows read while a provisioning waits for its image", () => {
  /**
   * A cold build is polled for minutes. Each poll asks only whether the
   * generation ended, one lookup by key, and `MAX_PREPARE_POLLS` bounds the
   * count however slow the build.
   */
  it("reads one row per poll, not the log", async () => {
    const sessionId = "ses_read_cost_prepare";
    await seedLongLog(sessionId, 1);
    const polls = 12;
    let asked = 0;
    const cost = await rowsReadWhile(sessionId, async () => {
      await sessionOnRealDriver(sessionId, {
        controller: (operation) => {
          if (operation !== "prepareImage") {
            return undefined;
          }
          asked += 1;
          return asked <= polls
            ? Response.json({ kind: "ok", value: { state: "building" } })
            : undefined;
        },
      });
      await settle();
    });

    const poll = [...cost.runs.entries()].find(([query]) =>
      query.includes("FROM sandbox_attachment WHERE generation = ? AND state IN"),
    );
    // One check before the provider is first asked (a stop or a delete during
    // the run's dispatch), one per `building` poll, then one after the `ready`
    // answer and after each later provider answer (create, start, getConnection).
    expect(poll?.[1]).toBe(polls + 5);
    expect(asked).toBe(polls + 1);
    // The world's own wait for the attachment lists every event type; it is
    // the test's read, not the object's.
    const objectReads = cost.heaviest.filter(
      ([query]) => !query.startsWith("SELECT event_type FROM event ORDER BY"),
    );
    for (const [query, rows] of objectReads) {
      expect(rows, query).toBeLessThan(LOG_ROWS);
    }
  });

  it("is bounded in polls whatever the clock allows", () => {
    expect(MAX_PREPARE_POLLS * PROVISION_PACING.minPreparePollMs).toBeLessThanOrEqual(
      PROVISION_PACING.prepareBudgetMs,
    );
  });
});

describe("rows read per rearm for owed late stops", () => {
  /**
   * Every rearm asks for the earliest owed late stop. It walks
   * `idx_late_stop_due` and stops at the first row, so it reads at most one
   * row however many generations owe one.
   */
  it("reads at most one row per rearm", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_late_stop");
    const bridge = await readyBridge(world);
    await runInDurableObject(stubFor(world.sessionId), (_instance, state) => {
      for (let generation = 100; generation < 150; generation += 1) {
        state.storage.sql.exec(
          "INSERT INTO late_stop (generation, provider, due_at_ms, attempts) VALUES (?, 'modal', ?, 0)",
          generation,
          Date.now() + 3_600_000 + generation,
        );
      }
    });
    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      for (let i = 0; i < 5; i += 1) {
        bridge.send(bridge.event("message.delta", { runId: "run_1" }));
      }
      bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
        "the run to end",
      );
      await settle();
    });

    const query = [...cost.runs.keys()].find((key) => key.includes("FROM late_stop ORDER BY"));
    expect(query).toBeDefined();
    const runs = cost.runs.get(query as string) as number;
    expect(cost.rows.get(query as string) as number).toBeLessThanOrEqual(runs);
  });
});

describe("rows read when the alarm checks a provisioning nothing drives", () => {
  /**
   * A generation left `provisioning` by a restart, with a long log behind it,
   * a check interval old. While the provider cannot answer, the alarm comes
   * back every interval for up to twenty minutes, so one wake must cost a few
   * lookups by key and never the log.
   */
  async function lostProvisioning(
    sessionId: string,
    status: () => Response,
  ): Promise<{ readonly asked: () => number }> {
    let asked = 0;
    const world = await sessionOnRealDriver(sessionId, {
      awaitAttachment: false,
      controller: (operation, body) => {
        if (operation === "prepareImage") {
          return new Promise<Response>(() => undefined);
        }
        // An earlier test's object, probing the bridge its test closed, asks
        // through the same global `fetch`; only this session's asks count.
        if (operation === "getStatus" && body.sessionId === sessionId) {
          asked += 1;
          return status();
        }
        return undefined;
      },
    });
    await waitFor(() => world.controllerCalls.length >= 1, "the first poll");
    await seedLongLog(sessionId, 1);
    await runInDurableObject(world.stub, (instance, state) => {
      instance.provisioningInFlight = null;
      state.storage.sql.exec(
        "UPDATE sandbox_attachment SET started_at = ? WHERE generation = 1",
        new Date(Date.now() - 2 * PROVISION_CHECK_MS).toISOString(),
      );
    });
    return { asked: () => asked };
  }

  it("does not read the log on a wake that must ask again later", async () => {
    const sessionId = "ses_read_cost_recover_wait";
    const lost = await lostProvisioning(sessionId, () =>
      Response.json(
        { kind: "error", category: "unknown", message: "busy", retryable: true },
        { status: 500 },
      ),
    );
    const wakes = 5;

    const cost = await rowsReadWhile(sessionId, async () => {
      for (let wake = 0; wake < wakes; wake += 1) {
        await fireAlarm(stubFor(sessionId));
      }
    });

    expect(lost.asked()).toBe(wakes);
    const perWake = cost.total / wakes;
    const figures = `${perWake.toFixed(1)} rows per wake, ${JSON.stringify(cost.heaviest)}`;
    expect(perWake, figures).toBeLessThan(READ_BUDGET_PER_WAKE);
  });

  it("does not read the log on the wake that adopts the sandbox", async () => {
    const sessionId = "ses_read_cost_recover_adopt";
    await lostProvisioning(sessionId, () => Response.json({ kind: "ok", value: "active" }));

    const cost = await rowsReadWhile(sessionId, async () => {
      await fireAlarm(stubFor(sessionId));
      await settle();
    });

    expect(await eventsOfType(stubFor(sessionId), "sandbox.attached")).toHaveLength(1);
    // The wake also commits `sandbox.attached` and the controller's note,
    // and starts the output relay.
    const figures = `adoption: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total, figures).toBeLessThan(2 * READ_BUDGET_PER_WAKE);
  });
});

describe("rows read when the alarm runs owed late stops", () => {
  /** More than one wake's worth, so the bound is what limits a wake and not the rows there are. */
  const OWED = 50;
  const FIRST_GENERATION = 100;

  /** One alarm wake the runtime delivered: what it read, and the generations it asked the controller to stop. */
  interface Wake {
    readonly cost: ReadCost;
    readonly stopped: readonly number[];
  }

  interface Drain {
    readonly wakes: readonly Wake[];
    /** Whether a wake began while another was still running, which the runtime never does. */
    readonly overlapped: boolean;
  }

  /**
   * Many generations can owe a late stop at once. One wake reads only the
   * `LATE_STOPS_PER_ALARM` it will run, through `idx_late_stop_due`, and each
   * stop's outcome (paid, owed again, or given up and named on the output)
   * costs no read of the log.
   *
   * A wake that leaves stops owed arms the alarm for a moment already past,
   * so the runtime delivers the next wake within a millisecond of the last.
   * The test therefore never calls `alarm()` itself, where anything read
   * afterwards could count that next wake too: it owes the stops, arms the
   * alarm, and measures every wake the runtime delivers on its own, until all
   * the stops have been run.
   */
  async function drain(
    sessionId: string,
    attempts: number,
    stop: () => Response | undefined,
  ): Promise<Drain> {
    const world = await sessionOnRealDriver(sessionId, {
      controller: (operation) => (operation === "stop" ? stop() : undefined),
    });
    await readyBridge(world);
    await seedLongLog(sessionId, 1);
    const stopsAsked = (): number[] =>
      world.controllerCalls
        .filter((call) => call.operation === "stop" && call.body.sessionId === sessionId)
        .map((call) => call.body.generation as number);

    const wakes: Wake[] = [];
    let overlapped = false;
    let restore = (): void => undefined;
    // One turn of the object wraps its reads and its alarm, owes the stops,
    // and arms the alarm, so no wake can run before it is being measured.
    await runInDurableObject(world.stub, async (instance, state) => {
      const sql = state.storage.sql;
      const exec = sql.exec;
      let running: QueryRun[] | null = null;
      sql.exec = ((...args: Parameters<typeof exec>) => {
        const cursor = exec.apply(sql, args);
        running?.push(queryRun(args[0], cursor));
        return cursor;
      }) as typeof exec;
      const alarm = instance.alarm;
      // An own property, which the runtime's delivery finds before the class's method.
      const measured = instance as unknown as { alarm?: () => Promise<void> };
      measured.alarm = async () => {
        if (running !== null) {
          overlapped = true;
        }
        const cursors: QueryRun[] = [];
        const asked = stopsAsked().length;
        running = cursors;
        try {
          await alarm.call(instance);
        } finally {
          running = null;
          wakes.push({ cost: readCostOf(cursors), stopped: stopsAsked().slice(asked) });
        }
      };
      restore = () => {
        sql.exec = exec;
        delete measured.alarm;
      };
      for (
        let generation = FIRST_GENERATION;
        generation < FIRST_GENERATION + OWED;
        generation += 1
      ) {
        exec.call(
          sql,
          "INSERT INTO late_stop (generation, provider, due_at_ms, attempts) VALUES (?, 'modal', ?, ?)",
          generation,
          Date.now() - 1_000 + generation,
          attempts,
        );
      }
      await state.storage.setAlarm(Date.now());
    });
    try {
      await waitFor(
        () => wakes.reduce((sum, wake) => sum + wake.stopped.length, 0) >= OWED,
        "every owed late stop to be run",
      );
      // A wake past the last stop would be one that read rows it had no stop for.
      await settle();
    } finally {
      await runInDurableObject(world.stub, () => restore());
    }
    return { wakes, overlapped };
  }

  function dueQuery(cost: ReadCost): string {
    return [...cost.runs.keys()].find((key) => key.includes("FROM late_stop WHERE")) as string;
  }

  /**
   * What holds for every outcome: each wake runs at most the bound, reads
   * through the index only the rows it runs, and stays under `budget`; the
   * wakes together stop every generation once, in the order they fell due.
   */
  function expectBoundedWakes(result: Drain, budget: number): void {
    expect(result.overlapped).toBe(false);
    expect(result.wakes).toHaveLength(Math.ceil(OWED / LATE_STOPS_PER_ALARM));
    for (const [index, wake] of result.wakes.entries()) {
      const last = index === result.wakes.length - 1;
      const figures = `wake ${index + 1}: ${wake.cost.total} rows, ${JSON.stringify(wake.cost.heaviest)}`;
      expect(wake.stopped, figures).toHaveLength(
        last ? OWED - LATE_STOPS_PER_ALARM * index : LATE_STOPS_PER_ALARM,
      );
      expect(wake.cost.runs.get(dueQuery(wake.cost)), figures).toBe(1);
      // The rows it runs, and on the last wake at most the one that ends the index's range.
      const dueRows = wake.cost.rows.get(dueQuery(wake.cost));
      expect(dueRows, figures).toBeGreaterThanOrEqual(wake.stopped.length);
      expect(dueRows, figures).toBeLessThanOrEqual(LATE_STOPS_PER_ALARM);
      expect(wake.cost.total, figures).toBeLessThan(budget);
    }
    expect(result.wakes.flatMap((wake) => wake.stopped)).toEqual(
      Array.from({ length: OWED }, (_, index) => FIRST_GENERATION + index),
    );
  }

  const refused = () =>
    Response.json(
      { kind: "error", category: "unknown", message: "busy", retryable: true },
      { status: 500 },
    );

  it("reads only the stops it runs when they succeed", async () => {
    expectBoundedWakes(
      await drain("ses_read_cost_late_run", 0, () => undefined),
      READ_BUDGET_PER_WAKE,
    );
  });

  it("reads no more when they are refused, or given up and named on the output", async () => {
    expectBoundedWakes(await drain("ses_read_cost_late_retry", 0, refused), READ_BUDGET_PER_WAKE);

    // Each given-up stop commits one output event, which is a write.
    expectBoundedWakes(
      await drain("ses_read_cost_late_given_up", LATE_STOP_MAX_ATTEMPTS - 1, refused),
      4 * READ_BUDGET_PER_FRAME,
    );
  });
});

/**
 * Record 17: a notification is decided at the commit that changes a session's
 * attention, from facts the snapshot already read. The last class and the next
 * due time are kept in memory, so after a wake each is read once, and a frame
 * that changes nothing runs no notification query at all, even with a
 * notification waiting out its settle delay.
 */
describe("rows read for notifications", () => {
  const MARK_READ = "SELECT kind, run_id FROM notification_mark WHERE id = 1";
  const DUE_READ = "SELECT due_at_ms FROM notification_outbox ORDER BY due_at_ms ASC LIMIT 1";
  const DRAIN_READ = "FROM notification_outbox WHERE due_at_ms <=";

  function runsOf(cost: ReadCost, fragment: string): number {
    let total = 0;
    for (const [query, count] of cost.runs) {
      if (query.includes(fragment)) {
        total += count;
      }
    }
    return total;
  }

  it("reads the mark and the due time once per wake, and nothing per frame", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_notify", {
      envOverrides: { ONCUE_NOTIFY_SETTLE_SECONDS: "600" },
    });
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    bridge.send(
      bridge.event("question.asked", { runId: "run_1", payload: { questionId: "ref_n" } }),
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "question.asked")).length === 1,
      "the question",
    );
    await settle();
    const queued = await runInDurableObject(world.stub, (instance, state) => {
      // As after a wake: neither fact is in memory.
      instance.notificationMark = undefined;
      instance.notificationDueAtMs = undefined;
      return state.storage.sql.exec("SELECT kind FROM notification_outbox").toArray();
    });
    expect(queued).toEqual([{ kind: "needs_you" }]);

    const deltas = 20;
    const messages = 10;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < deltas; i += 1) {
        bridge.send(bridge.event("message.delta", { runId: "run_1" }));
      }
      for (let i = 0; i < messages; i += 1) {
        bridge.send(
          bridge.event("message.completed", {
            runId: "run_1",
            payload: {
              messageId: `msg_notify_cost_${i}`,
              role: "assistant",
              parts: [{ type: "text", text: `Step ${i}.` }],
            },
          }),
        );
      }
      await waitFor(
        async () => (await eventsOfType(world.stub, "message.completed")).length === messages,
        "the messages",
      );
      await settle();
    });

    expect(runsOf(cost, MARK_READ)).toBe(1);
    expect(runsOf(cost, DUE_READ)).toBe(1);
    expect(runsOf(cost, DRAIN_READ)).toBe(0);
    const frames = deltas + messages;
    const figures = `notify: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  it("reads nothing for notifications on a frame when none is queued", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_notify_none", {
      envOverrides: { ONCUE_NOTIFY_SETTLE_SECONDS: "600" },
    });
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    await settle();
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < 10; i += 1) {
        bridge.send(bridge.event("message.delta", { runId: "run_1" }));
      }
      bridge.send(bridge.event("tool.started", { runId: "run_1" }));
      await waitFor(
        async () => (await eventsOfType(world.stub, "tool.started")).length === 1,
        "the tool",
      );
      await settle();
    });
    expect(runsOf(cost, MARK_READ)).toBe(0);
    expect(runsOf(cost, DUE_READ)).toBe(0);
    expect(runsOf(cost, DRAIN_READ)).toBe(0);
  });

  it("re-checks a due notification within a wake's budget", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_notify_due", {
      envOverrides: { ONCUE_NOTIFY_SETTLE_SECONDS: "600" },
    });
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    bridge.send(
      bridge.event("question.asked", { runId: "run_1", payload: { questionId: "ref_d" } }),
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "question.asked")).length === 1,
      "the question",
    );
    await settle();
    await runInDurableObject(world.stub, (instance, state) => {
      state.storage.sql.exec("UPDATE notification_outbox SET due_at_ms = ?", Date.now() - 1);
      instance.notificationDueAtMs = undefined;
    });
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await fireAlarm(world.stub);
      await settle();
    });
    expect(runsOf(cost, DRAIN_READ)).toBe(1);
    const figures = `notify due: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total, figures).toBeLessThan(READ_BUDGET_PER_WAKE);
  });
});

describe("rows read and written for the session list's facts", () => {
  const FACT_READ = "SELECT step_run_id, step_tool_call_id, step_text";
  const FACT_WRITE = "list_fact";
  const SNAPSHOT_INSERT = "INSERT INTO outbox";

  function sumOf(map: ReadonlyMap<string, number>, fragment: string, only?: string): number {
    let total = 0;
    for (const [query, count] of map) {
      if (query.includes(fragment) && (only === undefined || query.includes(only))) {
        total += count;
      }
    }
    return total;
  }

  /** Whether the frame is stored: one lookup on the unique `event_id` index, so waiting costs a row a poll. */
  async function storedFrame(sessionId: string, frame: Record<string, unknown>): Promise<boolean> {
    return runInDurableObject(
      stubFor(sessionId),
      (_instance, state) =>
        state.storage.sql
          .exec("SELECT 1 FROM event WHERE event_id = ?", String(frame.eventId))
          .toArray().length === 1,
    );
  }

  /**
   * A working run's tool calls, each as a harness sends them: arguments
   * streaming, the complete call twice, its start, output, and its end, with
   * the model's text streaming between. Only the complete call and its end
   * may write `list_fact`; the snapshot each stored event already queues
   * carries it to D1, and reads it by key only after a write.
   */
  it("writes the step only when it changes, reads it only after a write, and adds no D1 write", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_list_facts");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    await settle();
    const storedBefore = await eventCount(world.stub);

    // Every D1 statement the object prepares while the calls run.
    const d1: string[] = [];
    let restoreD1 = (): void => undefined;
    await runInDurableObject(world.stub, (instance) => {
      const db = (instance as unknown as { env: Env }).env.DB;
      const prepare = db.prepare;
      db.prepare = ((query: string) => {
        d1.push(query.replace(/\s+/g, " "));
        return prepare.call(db, query);
      }) as typeof prepare;
      restoreD1 = () => {
        db.prepare = prepare;
      };
    });

    const calls = 10;
    const outputs = 3;
    const deltas = 2;
    let cost: ReadCost;
    try {
      cost = await rowsReadWhile(world.sessionId, async () => {
        let last: Record<string, unknown> = {};
        for (let i = 0; i < calls; i += 1) {
          const toolCallId = `tool_list_${i}`;
          const call = { toolCallId, input: { command: `pnpm test --shard ${i}` } };
          bridge.send(
            bridge.event("tool.requested", {
              runId: "run_1",
              payload: { ...call, inputComplete: false },
            }),
          );
          bridge.send(bridge.event("tool.requested", { runId: "run_1", payload: call }));
          bridge.send(bridge.event("tool.requested", { runId: "run_1", payload: call }));
          bridge.send(bridge.event("tool.started", { runId: "run_1", payload: { toolCallId } }));
          for (let j = 0; j < outputs; j += 1) {
            bridge.send(
              bridge.event("tool.output", {
                runId: "run_1",
                payload: { toolCallId, chunkIndex: j },
              }),
            );
          }
          last = bridge.event("tool.completed", { runId: "run_1", payload: { toolCallId } });
          bridge.send(last);
          for (let j = 0; j < deltas; j += 1) {
            bridge.send(bridge.event("message.delta", { runId: "run_1" }));
          }
        }
        // Frames arrive in order on one socket, so the last call's end means
        // every frame before it has been handled.
        // Ninety frames on one socket: a busy machine needs more than the usual wait.
        await waitFor(() => storedFrame(world.sessionId, last), "the last call's end", 45_000);
        await settle();
        await settle();
      });
    } finally {
      await runInDurableObject(world.stub, () => restoreD1());
    }

    const stored = (await eventCount(world.stub)) - storedBefore;
    // Five stored events a call (three asks, the start, the end); output and
    // deltas are never stored.
    expect(stored).toBe(calls * 5);
    const factWrites = sumOf(cost.written, FACT_WRITE);
    const factReads = sumOf(cost.runs, FACT_READ, "SELECT");
    const factRowsRead = sumOf(cost.rows, FACT_READ, "SELECT");
    const snapshots = sumOf(cost.runs, SNAPSHOT_INSERT);
    const projections = d1.filter((query) => query.includes("UPDATE session_index")).length;
    const figures = JSON.stringify({
      stored,
      factWrites,
      factReads,
      factRowsRead,
      snapshots,
      projections,
      rowsPerFrame: cost.total / (calls * (5 + outputs + deltas)),
      heaviest: cost.heaviest,
    });
    // One write when a call becomes the step and one when it settles; the
    // streaming arguments, the repeat, the start, the output, and the deltas write nothing.
    expect(factWrites, figures).toBe(calls * 2);
    // Each stored event already queued its snapshot. A snapshot reads the row
    // only after a write changed it: once in the commit that wrote, which might
    // still roll back, and once in the next, which is kept.
    expect(snapshots, figures).toBe(stored);
    expect(factReads, figures).toBeLessThanOrEqual(2 * factWrites + 1);
    expect(factRowsRead, figures).toBeLessThanOrEqual(factReads);
    // The facts ride the one projection statement a snapshot already makes.
    expect(projections, figures).toBeLessThanOrEqual(snapshots);
    expect(
      d1.filter((query) => query.includes("activity") && !query.includes("UPDATE session_index")),
      figures,
    ).toEqual([]);
    const frames = calls * (5 + outputs + deltas);
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  it("reads the row once a wake while no commit changes it", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_list_quiet");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    await settle();
    const messages = 10;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      let last: Record<string, unknown> = {};
      for (let i = 0; i < messages; i += 1) {
        last = bridge.event("message.completed", {
          runId: "run_1",
          payload: {
            messageId: `msg_list_quiet_${i}`,
            role: "assistant",
            parts: [{ type: "text", text: `Step ${i}.` }],
          },
        });
        bridge.send(last);
      }
      await waitFor(() => storedFrame(world.sessionId, last), "the last message");
      await settle();
    });
    const figures = JSON.stringify(cost.heaviest);
    expect(sumOf(cost.runs, FACT_READ, "SELECT"), figures).toBe(0);
    expect(sumOf(cost.written, FACT_WRITE), figures).toBe(0);
  });

  it("reads the open cards' words only while a card is open", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_list_cards");
    const bridge = await readyBridge(world);
    await seedLongLog(world.sessionId, 1);
    const cost = await rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      for (let i = 0; i < 10; i += 1) {
        bridge.send(
          bridge.event("tool.requested", {
            runId: "run_1",
            payload: { toolCallId: `tool_cards_${i}` },
          }),
        );
      }
      bridge.send(
        bridge.event("question.asked", { runId: "run_1", payload: { questionId: "ref_c" } }),
      );
      // The question is stored under the object's own id, so its commit is
      // waited on through its card.
      await waitFor(
        () =>
          runInDurableObject(
            world.stub,
            (_instance, state) =>
              state.storage.sql.exec("SELECT 1 FROM question WHERE state = 'open'").toArray()
                .length === 1,
          ),
        "the question",
      );
      await settle();
    });
    const cardReads = sumOf(cost.runs, "AS approval_title");
    const figures = `cards: ${cardReads} reads, ${JSON.stringify(cost.heaviest)}`;
    // The question's own commit; none of the eleven before it.
    expect(cardReads, figures).toBe(1);
    expect(cost.total / 12, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });
});

describe("rows read by checks on demand (record 14)", () => {
  async function nextRun(
    world: Awaited<ReturnType<typeof quietRepositoryWorld>>["world"],
    bridge: Awaited<ReturnType<typeof quietRepositoryWorld>>["bridge"],
  ): Promise<string> {
    const before = bridge.commands("run.start").length;
    const client = await openClient(world);
    const command = runStartCommand(`cmd_next_${before}`, `msg_next_${before}`, "Rename it.");
    await client.send({ ...command, payload: { ...command.payload, continuesRunId: "run_1" } });
    await waitFor(() => bridge.commands("run.start").length === before + 1, "the next run");
    return String((bridge.commands("run.start")[before] as { runId: string }).runId);
  }

  async function doneCost(sessionId: string, changes: "files" | null): Promise<ReadCost> {
    const { world, bridge } = await quietRepositoryWorld(sessionId);
    const runId = await nextRun(world, bridge);
    await seedLongLog(world.sessionId, 1);
    return rowsReadWhile(world.sessionId, async () => {
      bridge.send(bridge.event("run.started", { runId }));
      bridge.send(
        bridge.event(
          "run.completed",
          (changes === null ? { runId } : { runId, payload: { changes } }) as never,
        ),
      );
      await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
      await settle();
    });
  }

  it("a Done run that changed files reads what a Done run that changed nothing reads, and not the log", async () => {
    const unchanged = await doneCost("ses_read_cost_done_none", null);
    const changed = await doneCost("ses_read_cost_done_changes", "files");
    const figures = `Done: ${unchanged.total} rows; Done with changes: ${changed.total} rows over 2 frames each, ${JSON.stringify(changed.heaviest)}`;
    // The fact is one write by key in the terminal frame's transaction.
    expect(changed.total - unchanged.total, figures).toBeLessThanOrEqual(2);
    expect(changed.total, figures).toBeLessThan(LOG_ROWS);
  });

  it("the push the Push button decides walks at most MAX_COVER_RUNS runs, however many the session has", async () => {
    const { world, bridge } = await quietRepositoryWorld("ses_read_cost_cover_walk");
    // Two hundred earlier runs, all Done with no changes, so the walk would
    // read every one of them if it were not bounded.
    await runInDurableObject(stubFor(world.sessionId), (_instance, state) => {
      for (let index = 0; index < 200; index += 1) {
        state.storage.sql.exec(
          `INSERT INTO run (id, session_id, state, outcome, trigger, sandbox_generation, created_by_command_id, queued_at)
             VALUES (?, ?, 'completed', 'completed', 'follow_up', 1, ?, ?)`,
          `run_old_${index}`,
          world.sessionId,
          `cmd_old_${index}`,
          new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        );
      }
    });
    const client = await openClient(world);
    await client.send({
      type: "checks.set",
      commandId: "cmd_checks_first",
      runId: null,
      issuedAt: WORLD_TIME,
      expected: { scope: "session", state: "active" },
      payload: { beforePublish: true },
    });
    const runId = await nextRun(world, bridge);
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(bridge.event("run.completed", { runId, payload: { changes: "files" } } as never));
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
    await seedLongLog(world.sessionId, 1);

    const cost = await rowsReadWhile(world.sessionId, async () => {
      await client.send({
        type: "git.push",
        commandId: "cmd_allow",
        runId: null,
        issuedAt: WORLD_TIME,
        expected: { scope: "session", state: "active" },
        payload: {},
      });
      await waitFor(() => bridge.commands("run.start").length >= 3, "the checks before the push");
      await settle();
    });

    const walk = [...cost.rows.entries()].filter(([query]) => query.includes("FROM run AS r"));
    expect(walk.length, JSON.stringify(cost.heaviest)).toBeGreaterThan(0);
    for (const [query, rows] of walk) {
      // The walk's rows, its LEFT JOIN by key, and the asking run's lookup.
      expect(rows, query).toBeLessThan(3 * MAX_COVER_RUNS + 5);
    }
    const figures = `cover walk on a Push: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total, figures).toBeLessThan(LOG_ROWS);
  });
});

/**
 * Each signal to the workspace's lists is one Durable Object request, and each
 * list that hears one makes one request more. A working run's stored events
 * must cost neither, apart from a paced few, and reading them no row.
 */
describe("signals to the workspace's lists", () => {
  it("sends at most one a spacing for a busy run, none for commits the list does not show, and reads no row for either", async () => {
    const workspaceId = "ws_read_cost_signals";
    const world = await sessionOnRealDriver("ses_read_cost_signals", {
      workspaceId,
      realLists: true,
    });
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    // Past any signal the start still held.
    await new Promise((resolve) => setTimeout(resolve, SOON_SPACING_MS + 500));
    const list = await openListSocket(workspaceId);
    await waitFor(() => list.frames.length === 1, "connected");

    const send = async (frames: ReadonlyArray<Record<string, unknown>>) => {
      const before = await eventCount(world.stub);
      for (const frame of frames) {
        bridge.send(frame);
      }
      await waitFor(
        async () => (await eventCount(world.stub)) === before + frames.length,
        "every frame stored",
        45_000,
      );
      await settle();
    };

    const quiet = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < 20; i += 1) {
        bridge.send(
          bridge.event("message.completed", {
            runId: "run_1",
            payload: {
              messageId: `msg_signal_${i}`,
              role: "assistant",
              parts: [{ type: "text", text: `Step ${i}.` }],
            },
          }),
        );
      }
      await settle();
      await settle();
    });
    expect(list.paces()).toEqual([]);
    expect(quiet.total).toBeGreaterThan(0);

    const toolCalls = (names: readonly string[]) =>
      names.flatMap((toolCallId) => [
        bridge.event("tool.requested", {
          runId: "run_1",
          payload: { toolCallId, input: { command: `pnpm test ${toolCallId}` } },
        }),
        bridge.event("tool.completed", { runId: "run_1", payload: { toolCallId } }),
      ]);
    const startedAt = Date.now();
    await send(toolCalls(Array.from({ length: 25 }, (_, i) => `tool_signal_${i}`)));
    await waitFor(() => list.paces().length > 0, "the burst's signal", SOON_SPACING_MS + 5_000);

    // Right after a signal, so this one is held to the end of the spacing; it
    // goes out with no query at all.
    const heard = list.paces().length;
    await send(toolCalls(["tool_signal_held"]));
    const held = await rowsReadWhile(world.sessionId, async () => {
      await waitFor(
        () => list.paces().length === heard + 1,
        "the held signal",
        SOON_SPACING_MS + 5_000,
      );
    });
    expect(held.runs.size, JSON.stringify([...held.runs])).toBe(0);

    // Fifty-two stored events, and no more signals than the spacing allows.
    const elapsed = Date.now() - startedAt;
    expect(list.paces().length, `${elapsed} ms`).toBeLessThanOrEqual(
      1 + Math.ceil(elapsed / SOON_SPACING_MS),
    );
    expect(new Set(list.paces())).toEqual(new Set(["soon"]));
  });
});

// Record 01's terminal rule: a terminal frame reads and writes no row. Each
// case prints its figures under "[read-cost terminal]".
describe("rows read for the keepalive", () => {
  it("is answered by the runtime with no row read and no call into the object", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_keepalive");
    // The phone's end of a client socket, upgraded as the Worker forwards it.
    const response = await world.stub.fetch(
      new Request(`https://do/ws/sessions/${world.sessionId}/client?after=0`, {
        headers: { Upgrade: "websocket", "x-oncue-user-id": OWNER_USER_ID },
      }),
    );
    const phoneEnd = response.webSocket;
    if (phoneEnd === null || phoneEnd === undefined) {
      throw new Error("the upgrade carried no socket");
    }
    const received: string[] = [];
    phoneEnd.addEventListener("message", (event: MessageEvent) => {
      received.push(String(event.data));
    });
    phoneEnd.accept();
    await waitFor(() => received.some((text) => text.includes('"caught_up"')), "the replay");
    await seedLongLog(world.sessionId, 1);
    // Counts calls into the object's own handler, so a reply is known to come from the runtime.
    type Counted = { keepaliveProbeCalls?: number };
    await runInDurableObject(world.stub, (instance) => {
      const handle = instance.webSocketMessage.bind(instance);
      (instance as unknown as Counted).keepaliveProbeCalls = 0;
      instance.webSocketMessage = (ws, message) => {
        const counted = instance as unknown as Counted;
        counted.keepaliveProbeCalls = (counted.keepaliveProbeCalls ?? 0) + 1;
        return handle(ws, message);
      };
    });
    const handlerCalls = () =>
      runInDurableObject(
        world.stub,
        (instance) => (instance as unknown as Counted).keepaliveProbeCalls ?? 0,
      );
    const pings = 50;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < pings; i += 1) {
        phoneEnd.send(KEEPALIVE_REQUEST);
      }
      await waitFor(
        () => received.filter((text) => text === KEEPALIVE_REPLY).length === pings,
        "every keepalive reply",
      );
    });
    expect(cost.runs.size, JSON.stringify([...cost.runs])).toBe(0);
    expect(cost.total).toBe(0);
    expect(await handlerCalls()).toBe(0);
    const answeredAt = await runInDurableObject(world.stub, (_instance, state) => {
      const [server] = state.getWebSockets("client");
      return server === undefined ? null : state.getWebSocketAutoResponseTimestamp(server);
    });
    expect(answeredAt).not.toBeNull();

    // Only the exact text is answered; anything else reaches the object, which
    // ignores a frame that is not a command, so the count above is a real one.
    phoneEnd.send(`${KEEPALIVE_REQUEST} `);
    await waitFor(async () => (await handlerCalls()) === 1, "the near miss at the object");
    await settle();
    expect(received.filter((text) => text === KEEPALIVE_REPLY)).toHaveLength(pings);
  });
});

describe("rows read for the terminal", () => {
  const ATTACH = (terminalId: string, viewerId = "v1") =>
    encodeTerminalFrame({
      type: "terminal.attach",
      terminalId,
      viewerId,
      rows: 24,
      cols: 80,
      resumeFrom: null,
    });

  function runsOf(cost: ReadCost, fragment: string): number {
    let total = 0;
    for (const [query, count] of cost.runs) {
      if (query.includes(fragment)) {
        total += count;
      }
    }
    return total;
  }

  function report(name: string, cost: ReadCost, frames: number): void {
    console.info(
      `[read-cost terminal] ${name}: ${cost.total} rows read, ${[...cost.runs.values()].reduce((a, b) => a + b, 0)} queries over ${frames} frames`,
    );
  }

  it("relaying output, input, resizes, and acks reads and writes no row", async () => {
    const { world, bridge, client } = await terminalWorld("ses_read_cost_terminal");
    await seedLongLog(world.sessionId, 1);
    const terminalId = await openedTerminal(world, bridge, client);
    await client.raw(ATTACH(terminalId));
    await waitFor(
      () => bridge.frames("bridge.terminal").some((frame) => frame.action === "attach"),
      "the attach at the bridge",
    );
    // One key before the window writes the typing mark; the window's keys fall within its interval.
    await client.raw(encodeTerminalFrame({ type: "terminal.input", terminalId, data: "w" }));
    const outputs = 300;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < outputs; i += 1) {
        bridge.send({ type: "terminal.output", terminalId, offset: i * 3, data: btoa("abc") });
        if (i % 3 === 0) {
          await client.raw(encodeTerminalFrame({ type: "terminal.input", terminalId, data: "x" }));
          await client.raw(
            encodeTerminalFrame({ type: "terminal.resize", terminalId, rows: 30, cols: 90 }),
          );
          await client.raw(
            encodeTerminalFrame({ type: "terminal.ack", terminalId, offset: (i + 1) * 3 }),
          );
        }
      }
      await waitFor(
        () =>
          client.received.filter((frame) => frame.type === "terminal.output").length === outputs,
        "every output frame at the browser",
      );
    });
    report("relay", cost, outputs + 300);
    expect(cost.runs.size, JSON.stringify([...cost.runs])).toBe(0);
    expect(cost.total).toBe(0);
  });

  it("a bridge flooding the relay costs no row until the terminal closes, and that close is one commit", async () => {
    const { world, bridge, client } = await terminalWorld("ses_read_cost_terminal_flood");
    await seedLongLog(world.sessionId, 1);
    const terminalId = await openedTerminal(world, bridge, client);
    const flood = async (): Promise<void> => {
      for (let i = 0; i < 70; i += 1) {
        bridge.send({ type: "terminal.output", terminalId, offset: i, data: btoa("x") });
      }
      // Every frame of this window handled before the next one starts.
      await waitFor(
        () =>
          runInDurableObject(world.stub, (instance, state) =>
            state
              .getWebSockets("bridge")
              .some((ws) => (instance.terminalMemory.bridgeMeters.get(ws)?.drops ?? 0) >= 70),
          ),
        "the window's frames",
      );
    };
    const nextWindow = () =>
      runInDurableObject(stubFor(world.sessionId), (instance, state) => {
        for (const ws of state.getWebSockets("bridge")) {
          const meter = instance.terminalMemory.bridgeMeters.get(ws);
          if (meter !== undefined) {
            meter.windowStart -= TERMINAL_LIMITS.objectWindowMs;
            // So the wait below sees the next window's drops, not this one's.
            meter.drops = 0;
          }
        }
      });
    const quiet = await rowsReadWhile(world.sessionId, async () => {
      await flood();
      await nextWindow();
      await flood();
    });
    report("flood, two windows", quiet, 140);
    expect(quiet.runs.size, JSON.stringify([...quiet.runs])).toBe(0);
    await nextWindow();
    const closing = await rowsReadWhile(world.sessionId, async () => {
      await flood();
      await waitFor(
        async () => (await eventsOfType(world.stub, "terminal.closed")).length === 1,
        "the flooded terminal's close",
      );
    });
    report("flood, the closing window", closing, 70);
    expect(closing.total, JSON.stringify(closing.heaviest)).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  it("typing writes the activity mark at most once an interval, and the rearm reads it once a wake", async () => {
    const { world, bridge, client } = await terminalWorld("ses_read_cost_terminal_typing");
    await seedLongLog(world.sessionId, 1);
    const terminalId = await openedTerminal(world, bridge, client);
    await client.raw(ATTACH(terminalId));
    const MARK = "UPDATE terminal SET last_input_at";
    const typing = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < 60; i += 1) {
        await client.raw(encodeTerminalFrame({ type: "terminal.input", terminalId, data: "y" }));
      }
    });
    report("typing, 60 keys", typing, 60);
    expect(runsOf(typing, MARK)).toBe(1);
    // As if the interval had passed: the next key writes once more.
    await runInDurableObject(stubFor(world.sessionId), (_instance, state) => {
      const ws = state.getWebSockets("client").at(-1) as WebSocket;
      const attachment = ws.deserializeAttachment() as {
        userId: string;
        terminal: Record<string, unknown>;
      };
      ws.serializeAttachment({
        ...attachment,
        terminal: {
          ...attachment.terminal,
          markAtMs: Date.now() - TERMINAL_LIMITS.activityWriteIntervalMs,
        },
      });
    });
    const again = await rowsReadWhile(world.sessionId, async () => {
      await client.raw(encodeTerminalFrame({ type: "terminal.input", terminalId, data: "z" }));
      await client.raw(encodeTerminalFrame({ type: "terminal.input", terminalId, data: "z" }));
    });
    expect(runsOf(again, MARK)).toBe(1);
    // A fresh wake reads the mark once, then holds it in memory.
    const wake = await rowsReadWhile(world.sessionId, async () => {
      await runInDurableObject(stubFor(world.sessionId), (instance) => {
        instance.terminalMemory.inputAt = null;
        const session = instance.readSession();
        if (session === null) {
          throw new Error("no session");
        }
        const first = instance.lifecycleView(session, Date.now());
        const second = instance.lifecycleView(session, Date.now());
        expect(first.lastActivityMs).toBe(second.lastActivityMs);
      });
    });
    report("two rearms after a wake", wake, 2);
    expect(runsOf(wake, "SELECT MAX(last_input_at)")).toBe(1);
  });

  it("an attach reads at most three rows", async () => {
    const { world, bridge, client } = await terminalWorld("ses_read_cost_terminal_attach");
    await seedLongLog(world.sessionId, 1);
    const terminalId = await openedTerminal(world, bridge, client);
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await client.raw(ATTACH(terminalId, "v7"));
    });
    report("attach", cost, 1);
    expect(cost.total, JSON.stringify(cost.heaviest)).toBeLessThanOrEqual(3);
  });
});

describe("rows read for GitHub's CI (records 07 and 14)", () => {
  const HEAD = "d".repeat(40);
  const LONG_AGO = "2026-01-01T00:00:00.000Z";

  it("a landed push schedules its read without reading a row, and a due-less alarm reads none for it", async () => {
    const { world } = await quietRepositoryWorld("ses_read_cost_ci_push");
    await seedLongLog(world.sessionId, 1);
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await runInDurableObject(world.stub, async (instance) => {
        instance.notePushedHead(instance.readSession() as never, HEAD);
        instance.feedbackDueAtMs = null;
        await instance.runDueFeedback();
      });
    });
    const figures = `push note: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    // `readSession` is the test's own lookup of the session row.
    expect(cost.total, figures).toBeLessThanOrEqual(1);
  });

  it("a poke reads its one row of state and what a rearm reads", async () => {
    const { world } = await quietRepositoryWorld("ses_read_cost_ci_poke");
    await seedLongLog(world.sessionId, 1);
    // A read just made, so the poke schedules the next one for later and no
    // alarm read runs inside the window; and whatever the setup left settling
    // finishes first. Under a full suite both were counted as the poke's.
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO feedback_state (id, last_read_at_ms, polls, phase, last_activity_ms) VALUES (1, ?, 0, 'ci', 0) ON CONFLICT (id) DO UPDATE SET last_read_at_ms = excluded.last_read_at_ms",
        Date.now(),
      );
    });
    await settle();
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await world.stub.fetch("https://session/internal/feedback/poke", { method: "POST" });
    });
    const figures = `poke: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total, figures).toBeLessThan(READ_BUDGET_PER_FRAME);
  });

  it("a read of a hundred checks stays within a wake's budget, and an unchanged one well within it", async () => {
    const { world } = await quietRepositoryWorld("ses_read_cost_ci_read");
    await seedLongLog(world.sessionId, 1);
    world.github.setRef(REPOSITORY.fullName, REPOSITORY.taskBranch as string, HEAD);
    world.github.setCheckRuns(
      REPOSITORY.fullName,
      HEAD,
      Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        name: `check ${index}`,
        status: "completed",
        conclusion: index === 0 ? "failure" : "success",
        completedAt: LONG_AGO,
      })),
    );
    const observed = await rowsReadWhile(world.sessionId, async () => {
      await world.stub.fetch("https://session/internal/feedback/reconcile", { method: "POST" });
    });
    const unchanged = await rowsReadWhile(world.sessionId, async () => {
      await world.stub.fetch("https://session/internal/feedback/reconcile", { method: "POST" });
    });
    expect(await eventsOfType(world.stub, "ci.observed")).toHaveLength(1);
    const figures = `ci read: ${observed.total} rows observed, ${unchanged.total} unchanged, ${JSON.stringify(observed.heaviest)}`;
    // A read that commits events, as other wakes that commit events, has twice a wake's budget.
    expect(observed.total, figures).toBeLessThan(2 * READ_BUDGET_PER_WAKE);
    expect(unchanged.total, figures).toBeLessThan(READ_BUDGET_PER_WAKE);
  });

  it("a read of a hundred comments, half from a reader, imports a read's fill within a committing wake's budget", async () => {
    const { world } = await quietRepositoryWorld("ses_read_cost_reviews", {
      repository: { ...REPOSITORY, baseBranch: "main", appOrigin: "https://oncue.example" },
    });
    await seedLongLog(world.sessionId, 1);
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE pull_request SET number = 12, state = 'draft'");
    });
    world.github.setRef(REPOSITORY.fullName, REPOSITORY.taskBranch as string, HEAD);
    world.github.setCheckRuns(REPOSITORY.fullName, HEAD, []);
    world.github.setCollaboratorPermission(REPOSITORY.fullName, "maintainer", "write");
    world.github.setCollaboratorPermission(REPOSITORY.fullName, "visitor", "read");
    const comment = (id: number, login: string, userId: number) => ({
      id,
      user: { login, id: userId, type: "User" },
      body: `comment ${id}`,
      author_association: "COLLABORATOR",
      created_at: "2026-11-21T10:00:00Z",
    });
    world.github.setFeedback(REPOSITORY.fullName, 12, {
      issueComments: [
        ...Array.from({ length: 50 }, (_, index) => comment(100 + index, "maintainer", 7)),
        ...Array.from({ length: 50 }, (_, index) => comment(200 + index, "visitor", 8)),
      ],
    });
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await world.stub.fetch("https://session/internal/feedback/reconcile", { method: "POST" });
    });
    expect(await eventsOfType(world.stub, "review.imported")).toHaveLength(MAX_ITEMS_PER_RECONCILE);
    const figures = `review read: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total, figures).toBeLessThan(2 * READ_BUDGET_PER_WAKE);
  });
});

describe("rows read for the network preset", () => {
  /**
   * Record 09: a provisioning writes its generation's policy with the
   * commit and reads it back once, by key, for `sandbox.attached`; a later
   * run start in a generation whose note was told reads nothing. Many
   * earlier generations' rows sit in the table, so a scan would show.
   */
  it("reads one row per provisioning, by key, and none for a later run start", async () => {
    const sessionId = "ses_read_cost_network";
    await seedLongLog(sessionId, 1);
    await runInDurableObject(stubFor(sessionId), (_instance, state) => {
      for (let generation = 100; generation < 1100; generation += 1) {
        state.storage.sql.exec(
          `INSERT INTO generation_network (generation, preset, extra_hosts_json, domains_json, note_state)
           VALUES (?, 'none', '[]', '["github.com"]', 'sent')`,
          generation,
        );
      }
    });
    const networkReads = (cost: ReadCost) =>
      [...cost.rows.entries()].filter(([query]) => query.includes("FROM generation_network"));

    let world: Awaited<ReturnType<typeof sessionOnRealDriver>> | null = null;
    const provisioning = await rowsReadWhile(sessionId, async () => {
      world = await sessionOnRealDriver(sessionId, { repository: REPOSITORY });
      await settle();
    });
    expect(networkReads(provisioning)).toEqual([
      [expect.stringContaining("WHERE generation = ?"), 1],
    ]);

    if (world === null) {
      throw new Error("the session was never created");
    }
    const bridge = await readyBridge(world);
    await finishRun(world, bridge);
    const client = await openClient(world);
    const later = await rowsReadWhile(sessionId, async () => {
      await client.send(runStartCommand("cmd_network_next", "msg_network_next", "Next"));
      await waitFor(() => bridge.commands("run.start").length === 2, "the second run.start");
    });
    expect(networkReads(later)).toEqual([]);
  });
});

// Record 01's preview rule: no preview byte reaches the object, the bridge's
// two preview frames read no row, and a ticket is a few keyed reads. Each case
// prints its figures under "[read-cost preview]".
describe("rows read for the preview", () => {
  function report(name: string, cost: ReadCost, frames: number): void {
    console.info(
      `[read-cost preview] ${name}: ${cost.total} rows read, ${[...cost.runs.values()].reduce((a, b) => a + b, 0)} queries over ${frames} frames`,
    );
  }

  it("the bridge's ticket answers and activity notes read no row, and activity writes once an interval", async () => {
    const { world, bridge } = await previewWorld("ses_read_cost_preview_frames");
    await seedLongLog(world.sessionId, 1);
    // A first ticket writes the generation's origin row and an activity note writes its mark.
    await ticketThrough(world, bridge);
    bridge.send({ type: "preview.activity" });
    await settle();
    const frames = 200;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < frames / 2; i += 1) {
        bridge.send({ type: "preview.activity" });
        bridge.send({ type: "preview.ticket", ticketHash: "c".repeat(64), outcome: "held" });
      }
      await waitFor(
        async () =>
          runInDurableObject(world.stub, (instance) => instance.previewMemory.traffic !== null),
        "the notes handled",
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    report("ticket answers and activity", cost, frames);
    expect(cost.total, JSON.stringify([...cost.runs])).toBe(0);
    // Within the interval of the first note's write, none of these wrote.
    expect([...cost.runs.keys()].some((query) => query.includes("UPDATE preview"))).toBe(false);
  });

  it("a ticket reads at most four rows, and writes none once the generation's origin is known", async () => {
    const { world, bridge } = await previewWorld("ses_read_cost_preview_ticket");
    await seedLongLog(world.sessionId, 1);
    await ticketThrough(world, bridge);
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await ticketThrough(world, bridge);
    });
    report("a ticket", cost, 1);
    expect(cost.total, JSON.stringify(cost.heaviest)).toBeLessThanOrEqual(4);
    expect([...cost.runs.keys()].some((query) => query.startsWith("INSERT"))).toBe(false);
  });
});

// Record 01's rule for outside connection calls: a bridge's request reads the
// session row, the session's few chosen connections, and its run's counter by
// key, however long the log. The vendor's rows are in D1, not here. Each case
// prints its figures under "[read-cost connections]".
describe("rows read for outside connection calls", () => {
  it("a request reads a few keyed rows, however long the log", async () => {
    const { world, bridge } = await previewWorld("ses_read_cost_connections");
    await seedLongLog(world.sessionId, 1);
    const frames = 20;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < frames; i += 1) {
        bridge.send({
          type: "connection.request",
          ref: `r${i}`,
          tool: "connection_tools",
          arguments: {},
        });
      }
      await waitFor(
        () => bridge.frames("bridge.connection").length >= frames,
        "every connection answer",
      );
    });
    console.info(
      `[read-cost connections] a request: ${cost.total} rows read over ${frames} frames`,
    );
    // The session row, the choices (one read even when none are chosen, at
    // most ten), and the run's counter read and upserted by key.
    expect(cost.total / frames, JSON.stringify(cost.heaviest)).toBeLessThanOrEqual(4);
    expect(bridge.frames("bridge.connection")).toHaveLength(frames);
  });
});

// Record 01's rule for the usage ledger: the broker reports once per model
// call, so a report is a few keyed rows however long the log or the ledger,
// and stating the ledger reads it once. Each case prints its figures under
// "[read-cost usage]".
describe("rows read for the usage ledger", () => {
  const usageReport = (modelId = "claude-sonnet-4-5") => ({
    provider: "anthropic",
    modelId,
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
  });

  async function sendReport(sessionId: string, body: unknown): Promise<unknown> {
    const response = await stubFor(sessionId).fetch("https://session/internal/usage", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return response.json();
  }

  /**
   * The ledger's own statements: its three tables by name, and the read of
   * every model's row, whose column list pushes its table past the recorded
   * length of a query.
   */
  const ofLedger = (query: string) =>
    !ofProjection(query) &&
    (query.includes("model_usage") ||
      query.includes("model_cost") ||
      query.includes("usage_mark") ||
      query.startsWith("SELECT provider, model_id, calls"));

  /**
   * The projection to D1's usage tables (record 03, "Usage"): its mark, its
   * baseline, each run's share, its reads aliased `t`, and the run's own row
   * and `run.queued` it reads once for the fact.
   */
  const ofProjection = (query: string) =>
    query.includes("usage_projection") ||
    query.includes("run_usage") ||
    query.startsWith("SELECT t.provider") ||
    query.startsWith("SELECT queued_at, started_at, ended_at FROM run") ||
    query.includes("INDEXED BY idx_event_type_generation");

  function projectionShare(cost: ReadCost): { readonly read: number; readonly written: number } {
    let read = 0;
    let written = 0;
    for (const [query, rows] of cost.rows) {
      if (ofProjection(query)) {
        read += rows;
        written += cost.written.get(query) ?? 0;
      }
    }
    return { read, written };
  }

  /** The rows a cost read and wrote through the ledger's own statements. */
  function ledgerShare(cost: ReadCost): { readonly read: number; readonly written: number } {
    let read = 0;
    let written = 0;
    for (const [query, rows] of cost.rows) {
      if (ofLedger(query)) {
        read += rows;
        written += cost.written.get(query) ?? 0;
      }
    }
    return { read, written };
  }

  function figures(name: string, cost: ReadCost, reports: number): string {
    const share = ledgerShare(cost);
    const projection = projectionShare(cost);
    const everyWrite = [...cost.written.values()].reduce((sum, rows) => sum + rows, 0);
    const line = `${name}: ${cost.total} rows read and ${everyWrite} written over ${reports} reports; the ledger's statements read ${share.read} and wrote ${share.written}; the projection's read ${projection.read} and wrote ${projection.written}; ${JSON.stringify(cost.heaviest)}`;
    console.info(`[read-cost usage] ${line}`);
    return line;
  }

  /**
   * A report that is only added to its row: the session, the run, the
   * usage row's key twice, once to find it and once to write it, and its cost
   * row's key once, to add the call's cost.
   */
  const READ_BUDGET_PER_HELD_REPORT = 5;

  it("a report held back while a run works reads a few keyed rows and writes two, whatever the log's length", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_usage_held");
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    await seedLongLog(world.sessionId, 1);
    // The wake's first report is stated; the ones measured are held.
    expect(await sendReport(world.sessionId, usageReport())).toEqual({
      kind: "recorded",
      emitted: true,
    });
    await settle();

    const reports = 50;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let index = 0; index < reports; index += 1) {
        expect(await sendReport(world.sessionId, usageReport())).toEqual({
          kind: "recorded",
          emitted: false,
        });
      }
    });

    const line = figures("held reports", cost, reports);
    expect(cost.total / reports, line).toBeLessThanOrEqual(READ_BUDGET_PER_HELD_REPORT);
    // The usage row and the cost row written a report, and nothing else: no
    // event, no projection.
    expect(ledgerShare(cost).written, line).toBe(2 * reports);
    expect(
      [...cost.written.values()].reduce((sum, rows) => sum + rows, 0),
      line,
    ).toBe(2 * reports);
    expect(await eventsOfType(world.stub, "usage.updated")).toHaveLength(1);
  });

  it("a report that is stated reads the ledger once, at most its fixed number of rows, and commits within a frame's budget", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_usage_stated");
    const bridge = await readyBridge(world);
    await finishRun(world, bridge);
    await seedLongLog(world.sessionId, 1);
    // A full ledger, so the read of it is as large as it can be.
    for (let index = 0; index < 16; index += 1) {
      await sendReport(world.sessionId, usageReport(`model-${index}`));
    }
    await settle();
    await runInDurableObject(world.stub, (instance) => {
      instance.usageMemory.reset();
    });

    const cost = await rowsReadWhile(world.sessionId, async () => {
      expect(await sendReport(world.sessionId, usageReport("model-0"))).toEqual({
        kind: "recorded",
        emitted: true,
      });
      await settle();
    });

    const line = figures("a stated report, 16 models", cost, 1);
    // The row's key twice, its cost row's once, and the mark's once to add
    // the call (a wake's first report), then the mark and the 16 rows, and the
    // mark's row again to write what was stated.
    expect(ledgerShare(cost).read, line).toBeLessThanOrEqual(4 + 17 + 1);
    expect(ledgerShare(cost).written, line).toBe(3);
    // The rest is one commit, as any event the object mints.
    expect(cost.total - ledgerShare(cost).read, line).toBeLessThan(READ_BUDGET_PER_FRAME);
    expect(await eventsOfType(world.stub, "usage.updated")).not.toHaveLength(0);
  });

  it("a new model past the bound is refused after counting at most the rows the ledger may hold", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_usage_full");
    const bridge = await readyBridge(world);
    await finishRun(world, bridge);
    for (let index = 0; index < 16; index += 1) {
      await sendReport(world.sessionId, usageReport(`model-${index}`));
    }
    await settle();

    const refusals = 20;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let index = 0; index < refusals; index += 1) {
        expect(await sendReport(world.sessionId, usageReport(`model-new-${index}`))).toEqual({
          kind: "refused",
          reason: "too_many_models",
        });
      }
    });

    const line = figures("refused new models", cost, refusals);
    // The session, the run, and the count of the 16 rows.
    expect(cost.total / refusals, line).toBeLessThanOrEqual(2 + 17);
  });

  it("a body that is not a report runs no query at all", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_usage_malformed");
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let index = 0; index < 20; index += 1) {
        expect(await sendReport(world.sessionId, { ...usageReport(), prompt: "text" })).toEqual({
          kind: "refused",
          reason: "malformed",
        });
      }
    });
    figures("malformed reports", cost, 20);
    expect([...cost.runs.keys()]).toEqual([]);
  });

  /**
   * A long session's earlier runs, each with its `run.queued` in the current
   * run's generation and before it in the log, where earlier runs are. The
   * sequences are below the session's first, which nothing here replays.
   */
  async function seedEarlierRuns(sessionId: string, count: number): Promise<void> {
    await runInDurableObject(stubFor(sessionId), (_instance, state) => {
      const generation = state.storage.sql
        .exec<{ g: number }>(
          "SELECT sandbox_generation AS g FROM event WHERE event_type = 'run.queued' AND run_id = 'run_1'",
        )
        .one().g;
      const at = new Date().toISOString();
      for (let i = 1; i <= count; i += 1) {
        state.storage.sql.exec(
          `INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json)
           VALUES (?,?,'run.queued',?,?,NULL,?,?,?)`,
          -i,
          `evt_earlier_run_${i}`,
          `run_earlier_${i}`,
          generation,
          at,
          at,
          JSON.stringify({ payload: { model: { modelConnectionId: "conn_old" } } }),
        );
      }
    });
  }

  it("a run's end reads one empty row for a session with no ledger, and the ledger once when it is behind", async () => {
    /** A run started on a long log after many earlier runs, and what its terminal frame then costs. */
    async function runEnd(sessionId: string, reports: number) {
      const world = await sessionOnRealDriver(sessionId);
      const bridge = await readyBridge(world);
      bridge.send(bridge.event("run.started", { runId: "run_1" }));
      await waitFor(
        async () => (await runRowOf(world.stub, "run_1")).state === "running",
        "running",
      );
      await seedLongLog(world.sessionId, 1);
      await seedEarlierRuns(world.sessionId, 300);
      for (let index = 0; index < reports; index += 1) {
        await sendReport(world.sessionId, usageReport(`model-${index}`));
      }
      await settle();
      const stated = (await eventsOfType(world.stub, "usage.updated")).length;
      const cost = await rowsReadWhile(world.sessionId, async () => {
        bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
        await waitFor(
          async () => (await runRowOf(world.stub, "run_1")).state === "completed_with_warnings",
          "the run to end",
        );
        await settle();
      });
      return { cost, stated: (await eventsOfType(world.stub, "usage.updated")).length - stated };
    }

    const without = await runEnd("ses_read_cost_usage_none", 0);
    figures("a run's end, no ledger", without.cost, 1);
    expect(without.stated).toBe(0);
    // A lookup that finds nothing is still counted as a row.
    expect(ledgerShare(without.cost)).toEqual({ read: 1, written: 0 });
    expect(
      [...without.cost.runs.entries()].filter(([query]) => query.includes("usage_mark")),
    ).toEqual([[expect.stringContaining("FROM usage_mark"), 1]]);

    // A session with no ledger has nothing to project: one empty read of the
    // ledger's mark, and no read of the projection's.
    expect(projectionShare(without.cost)).toEqual({ read: 0, written: 0 });

    const behind = await runEnd("ses_read_cost_usage_flush", 16);
    const line = figures("a run's end, 16 models behind", behind.cost, 1);
    expect(behind.stated).toBe(1);
    // Handing the run its share, at most once a run: the projection's mark,
    // the ledger and its baseline (16 rows each), each model's share written
    // and its baseline replaced (each a keyed lookup), the run's 16 totals,
    // its row, and its `run.queued`, found newest first however many runs came
    // before it. Writes: two a model.
    const projection = projectionShare(behind.cost);
    expect(projection.read, line).toBeLessThanOrEqual(1 + 16 + 16 + 2 * 16 + 16 + 1 + 1);
    expect(projection.written, line).toBeLessThanOrEqual(2 * 16);
    // The mark and the 16 rows, read once for the comparison and the event
    // both, and the mark's own row again to write what was stated.
    expect(ledgerShare(behind.cost).read, line).toBeLessThanOrEqual(17 + 1);
    expect(ledgerShare(behind.cost).written, line).toBe(1);
    // Stating the ledger is one more commit on top of the run's own end, and
    // handing the run its share one more drain of the outbox: besides the two
    // shares' rows, less than a frame's budget each.
    expect(
      behind.cost.total - without.cost.total - ledgerShare(behind.cost).read - projection.read,
      line,
    ).toBeLessThan(2 * READ_BUDGET_PER_FRAME);
  });

  it("reports made after the run has ended stay within a frame's budget each, and stop being stated", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_usage_quiet");
    const bridge = await readyBridge(world);
    await finishRun(world, bridge);
    await seedLongLog(world.sessionId, 1);
    await settle();

    const reports = 40;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let index = 0; index < reports; index += 1) {
        await sendReport(world.sessionId, usageReport());
        await settle();
      }
    });

    const stated = (await eventsOfType(world.stub, "usage.updated")).length;
    const line = figures(`quiet reports, ${stated} stated`, cost, reports);
    // One that was due and the interval's few more; the rest only add to the row.
    expect(stated).toBe(5);
    expect(cost.total / reports, line).toBeLessThan(READ_BUDGET_PER_FRAME);
  });
});

describe("rows read for the draft pull request's text (record 07)", () => {
  const WITH_PULL_REQUEST = {
    repository: { ...REPOSITORY, baseBranch: "main", appOrigin: "https://oncue.example" },
  };
  const HEAD = "c".repeat(40);
  const command = (type: string, commandId: string) => ({
    type,
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload: {},
  });

  /** Many commits the session reported, so a read that is not bounded shows. */
  async function seedCommits(sessionId: string, count: number): Promise<void> {
    await runInDurableObject(stubFor(sessionId), (_instance, state) => {
      const last = state.storage.sql
        .exec<{ m: number }>("SELECT COALESCE(MAX(session_sequence), 0) AS m FROM event")
        .one().m;
      const at = new Date().toISOString();
      for (let i = 1; i <= count; i += 1) {
        state.storage.sql.exec(
          `INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          last + i,
          `evt_seeded_commit_${i}`,
          "git.committed",
          "run_1",
          1,
          null,
          at,
          at,
          JSON.stringify({ type: "git.committed", payload: { message: `Seeded ${i}` } }),
        );
      }
    });
  }

  async function pushed(sessionId: string) {
    const { world, bridge } = await quietRepositoryWorld(sessionId, WITH_PULL_REQUEST);
    world.github.setRef("acme/widgets", "main", "sha-main");
    world.github.setRef("acme/widgets", TASK_BRANCH, HEAD);
    const client = await openClient(world);
    await client.send(command("git.push", "cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the publish's grant");
    const pushId = String((bridge.grants("push")[0] as { grantId: string }).grantId);
    bridge.send(
      bridge.event("git.push.completed", {
        runId: "run_1",
        payload: { pushId, branch: TASK_BRANCH, headSha: HEAD, remoteSha: HEAD },
      }),
    );
    bridge.send(
      bridge.event("repository.checkpointed", {
        runId: "run_1",
        payload: {
          checkpointId: "ckpt_text",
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
    return { world, bridge, client };
  }

  it("OnCue's own summary reads a bounded number of rows, however many commits the session has", async () => {
    const { world, client } = await pushed("ses_read_cost_fallback");
    await seedLongLog(world.sessionId, 1);
    await seedCommits(world.sessionId, 2_000);
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await client.send(command("pull_request.open", "cmd_open"));
      await waitFor(
        async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
        "the pull request",
      );
      await settle();
    });
    const figures = `Create PR with OnCue's summary: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    expect(world.github.pullRequests[0]?.body).toContain("- and at least 180 earlier commits");
    // The summary's own reads: the count stops at its cap of 200, the
    // subjects at 21 rows, the diffs at 10. The rest is what any Create PR reads.
    expect(cost.total, figures).toBeLessThan(READ_BUDGET_PER_WAKE + 200 + 21 + 10);
    expect(cost.heaviest[0]?.[1] ?? 0, figures).toBeLessThanOrEqual(200);
  });

  it("a description admitted while the pull request is open, and its write to GitHub, do not read the event log", async () => {
    const { world, bridge, client } = await pushed("ses_read_cost_rewrite");
    await client.send(command("pull_request.open", "cmd_open"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "pull_request.created")).length === 1,
      "the pull request",
    );
    await client.send(runStartCommand("cmd_run_2", "msg_run_2", "Rename it."));
    await waitFor(() => bridge.commands("run.start").length === 2, "the next run");
    const runId = String(bridge.commands("run.start")[1]?.runId);
    bridge.send(bridge.event("run.started", { runId }));
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "running", "running");
    await seedLongLog(world.sessionId, 1);
    const frames = 3;
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < frames; i += 1) {
        bridge.send(
          bridge.event("pull_request.described", {
            runId,
            payload: { title: `Renamed ${i}`, body: `Words ${i}.`, branchName: null },
          }),
        );
      }
      await waitFor(
        () => world.github.pullRequests[0]?.title === `Renamed ${frames - 1}`,
        "the last rename on GitHub",
      );
      await settle();
    });
    const figures = `rewrite: ${cost.total} rows over ${frames} frames, ${JSON.stringify(cost.heaviest)}`;
    expect(cost.total / frames, figures).toBeLessThan(READ_BUDGET_PER_WAKE);
    expect(cost.total, figures).toBeLessThan(LOG_ROWS);
  });
});

describe("rows read for the messages waiting for the next run", () => {
  const QUEUE_READ = "FROM queued_message WHERE released_at IS NULL";

  it("reads only the waiting rows, however many were released before", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_queue");
    const released = 2_000;
    const waiting = 3;
    await runInDurableObject(world.stub, (_instance, state) => {
      const at = new Date().toISOString();
      for (let i = 0; i < released + waiting; i += 1) {
        state.storage.sql.exec(
          `INSERT INTO queued_message (message_id, command_id, issued_by_user_id, text, attachments_json, held_at, released_at, released_run_id)
           VALUES (?,?,?,?,?,?,?,?)`,
          `msg_cost_${i}`,
          `cmd_cost_${i}`,
          OWNER_USER_ID,
          "later",
          "[]",
          at,
          i < released ? at : null,
          i < released ? "run_old" : null,
        );
      }
    });
    const cost = await rowsReadWhile(world.sessionId, async () => {
      await runInDurableObject(world.stub, (_instance, state) => {
        expect(countHeldMessages(state.storage.sql)).toBe(waiting);
        expect(JSON.parse(queueFrameFor(state.storage.sql)).messages).toHaveLength(waiting);
      });
    });
    const figures = `queue: ${cost.total} rows, ${JSON.stringify(cost.heaviest)}`;
    // Each read walks the partial index's waiting rows, never the released ones.
    expect(cost.total, figures).toBeLessThanOrEqual(2 * (waiting + 1));
  });

  it("reads nothing about the queue on a bridge frame", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_queue_frames");
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    await settle();
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < 10; i += 1) {
        bridge.send(bridge.event("message.delta", { runId: "run_1" }));
      }
      bridge.send(bridge.event("tool.started", { runId: "run_1" }));
      await waitFor(
        async () => (await eventsOfType(world.stub, "tool.started")).length === 1,
        "the tool",
      );
      await settle();
    });
    const queueRuns = [...cost.runs.entries()]
      .filter(([query]) => query.includes(QUEUE_READ))
      .reduce((sum, [, count]) => sum + count, 0);
    expect(queueRuns).toBe(0);
  });
});

describe("rows read by side chats", () => {
  const SIDE_READ = /\b(side_chat|side_message)\b/;
  /** Measured at 22 for a first question and 20 for a follow-up, with room for one more table. */
  const SIDE_ROWS_WRITTEN_BUDGET = 32;

  /** A session whose model key opens, answered at once by the provider double. */
  async function sideChatWorld(sessionId: string) {
    const world = await sessionOnRealDriver(sessionId);
    const derived = await deriveKeyring(REAL_KEYRING_VALUE, "credential");
    if (derived.kind !== "ok") {
      throw new Error("the test runner always configures a keyring");
    }
    const sealed = await sealCredential(
      derived.keyring,
      { connectionId: "conn_1", workspaceId: world.workspaceId, provider: "anthropic" },
      "sk-ant-cost-0000",
    );
    await env.DB.prepare(
      "UPDATE model_connection SET credential_reference = ?, status = 'active' WHERE connection_id = 'conn_1'",
    )
      .bind(sealed)
      .run();
    world.setController((operation, body) =>
      operation === "messages"
        ? createProviderDouble("anthropic").fetchImpl("https://api.anthropic.com/v1/messages", {
            method: "POST",
            body: JSON.stringify(body),
          })
        : undefined,
    );
    return world;
  }

  async function askAndSettle(
    world: Awaited<ReturnType<typeof sideChatWorld>>,
    chatId: number | null,
    messageId: string,
  ): Promise<SideChatResult> {
    const response = await world.stub.fetch("https://session/internal/side-chat", {
      method: "POST",
      body: JSON.stringify({ op: "ask", chatId, question: { messageId, text: "What now?" } }),
    });
    const result = (await response.json()) as SideChatResult;
    // Waits on memory, not a query, so the wait adds no rows of its own.
    await waitFor(
      () => runInDurableObject(world.stub, (instance) => instance.sideAnswers.jobs.size === 0),
      "the answer to settle",
    );
    return result;
  }

  it("reads at most the digest's events for a first question and the news's for a follow-up, however long the log", async () => {
    const world = await sideChatWorld("ses_read_cost_side");
    await seedLongLog(world.sessionId, 1);
    const first = await rowsReadWhile(world.sessionId, async () => {
      expect(await askAndSettle(world, null, "q_cost_1")).toMatchObject({ kind: "asked" });
    });
    const firstFigures = `first question: ${first.total} rows, ${JSON.stringify(first.heaviest)}`;
    // The digest walks back from the newest event and stops at its bound; the
    // rest is the session's facts, the chat's rows, and the ledger.
    expect(first.total, firstFigures).toBeLessThan(SIDE_LIMITS.digestEvents + READ_BUDGET_PER_WAKE);
    expect(first.total, firstFigures).toBeLessThan(LOG_ROWS);

    // A long stretch of work between the two questions.
    await runInDurableObject(world.stub, (_instance, state) => {
      const last = state.storage.sql
        .exec<{ m: number }>("SELECT MAX(session_sequence) AS m FROM event")
        .one().m;
      const at = new Date().toISOString();
      for (let i = 1; i <= LOG_ROWS; i += 1) {
        state.storage.sql.exec(
          `INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          last + i,
          `evt_since_${i}`,
          "tool.completed",
          null,
          1,
          null,
          at,
          at,
          "{}",
        );
      }
    });
    const followUp = await rowsReadWhile(world.sessionId, async () => {
      expect(await askAndSettle(world, 1, "q_cost_2")).toMatchObject({ kind: "asked" });
    });
    const followFigures = `follow-up: ${followUp.total} rows, ${JSON.stringify(followUp.heaviest)}`;
    expect(followUp.total, followFigures).toBeLessThan(
      SIDE_LIMITS.newsEvents + READ_BUDGET_PER_WAKE,
    );
    // Writes do not grow with the log either: the exchange's rows, their
    // indexes, and the usage ledger's report of the call.
    const writtenOf = (cost: ReadCost) => [...cost.written.values()].reduce((a, b) => a + b, 0);
    expect(writtenOf(first), firstFigures).toBeLessThan(SIDE_ROWS_WRITTEN_BUDGET);
    expect(writtenOf(followUp), followFigures).toBeLessThan(SIDE_ROWS_WRITTEN_BUDGET);
  });

  it("reads nothing about side chats on a bridge frame", async () => {
    const world = await sessionOnRealDriver("ses_read_cost_side_frames");
    const bridge = await readyBridge(world);
    bridge.send(bridge.event("run.started", { runId: "run_1" }));
    await waitFor(async () => (await runRowOf(world.stub, "run_1")).state === "running", "running");
    await settle();
    const cost = await rowsReadWhile(world.sessionId, async () => {
      for (let i = 0; i < 10; i += 1) {
        bridge.send(bridge.event("message.delta", { runId: "run_1" }));
      }
      bridge.send(bridge.event("tool.started", { runId: "run_1" }));
      await waitFor(
        async () => (await eventsOfType(world.stub, "tool.started")).length === 1,
        "the tool",
      );
      await settle();
    });
    const sideRuns = [...cost.runs.entries()]
      .filter(([query]) => SIDE_READ.test(query))
      .reduce((sum, [, count]) => sum + count, 0);
    expect(sideRuns).toBe(0);
  });
});
