// Checks on demand at the object's boundary (record 14): a prompted run ends
// Done, a checks-only run is `checks_requested`, and a publish of code no
// checks run describes goes as it is unless the user asked for checks first.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  eventsOfType,
  openClient,
  quietRepositoryWorld,
  REPOSITORY,
  registerSessionWorlds,
  runRowOf,
  runStartCommand,
  type SessionWorld,
  type TestBridge,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import { checksCoverage, readPublishEvidence } from "./object/checks";
import { readRunsForCover } from "./object/store-git";
import type { SessionRow } from "./object/types";
import { CHECKS_BEFORE_PUBLISH_TEXT, MAX_COVER_RUNS } from "./publish-cover";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

/** The Push button (record 07). */
function allowPush(commandId: string) {
  return {
    type: "git.push",
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}

/** The user's "Run checks before pushing" (`checks.set`). */
function checksFirst(commandId: string, beforePublish = true) {
  return {
    type: "checks.set",
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload: { beforePublish },
  };
}

async function resultFacts(world: SessionWorld): Promise<Record<string, string | null>> {
  return runInDurableObject(world.stub, (_instance, state) =>
    Object.fromEntries(
      [
        ...state.storage.sql.exec<{ run_id: string; changes: string | null }>(
          "SELECT run_id, changes FROM run_result_fact",
        ),
      ].map((row) => [row.run_id, row.changes]),
    ),
  );
}

async function publishRuns(world: SessionWorld): Promise<string[]> {
  return runInDurableObject(world.stub, (_instance, state) =>
    [
      ...state.storage.sql.exec<{ run_id: string }>(
        "SELECT run_id FROM git_push ORDER BY requested_at",
      ),
    ].map((row) => row.run_id),
  );
}

/** A change the user cancelled mid-run, so no run's checks cover the code. */
async function cancelledChange(world: SessionWorld, bridge: TestBridge): Promise<string> {
  const runId = await nextRun(world, bridge, "Rename the helper.");
  bridge.send(bridge.event("run.started", { runId }));
  await waitFor(async () => (await runRowOf(world.stub, runId)).state === "running", "the start");
  const client = await openClient(world);
  await client.send({
    type: "run.cancel",
    commandId: "cmd_cancel",
    runId,
    issuedAt: WORLD_TIME,
    expected: { scope: "run", state: "running" },
    payload: { reason: null, checkpointFirst: false },
  });
  await waitFor(
    async () => (await runRowOf(world.stub, runId)).state === "cancelled",
    "the cancel",
  );
  return runId;
}

/** Starts the next run after `run_1` and returns the id the object minted for it. */
async function nextRun(
  world: SessionWorld,
  bridge: TestBridge,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const before = bridge.commands("run.start").length;
  const client = await openClient(world);
  const command = runStartCommand(`cmd_${before}`, `msg_${before}`, text);
  await client.send({
    ...command,
    payload: { ...command.payload, continuesRunId: "run_1", ...extra },
  });
  await waitFor(() => bridge.commands("run.start").length === before + 1, "the next run's start");
  return String((bridge.commands("run.start")[before] as { runId: string }).runId);
}

describe("a run that changed no files (record 14, Done)", () => {
  it("ends completed, and its row reads Done", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_done_row");
    const runId = await nextRun(world, bridge, "What does this repository do?");
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(bridge.event("run.completed", { runId }));
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
    expect(await runRowOf(world.stub, runId)).toMatchObject({ outcome: "completed" });
    expect(await eventsOfType(world.stub, "run.completed")).toHaveLength(1);
  });
});

describe("checks on request", () => {
  it("queues a checks-only run as checks_requested and hands the bridge the flag", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_checks_button");
    const runId = await nextRun(world, bridge, "Run the repository's checks.", {
      checksOnly: true,
    });
    const queued = (await eventsOfType(world.stub, "run.queued")).find(
      (event) => event.runId === runId,
    );
    expect(queued).toMatchObject({ payload: { trigger: "checks_requested" } });
    expect(bridge.commands("run.start").at(-1)).toMatchObject({
      runId,
      command: { payload: { checksOnly: true } },
    });
  });
});

describe("checks before publishing", () => {
  it("publishes after a Done run on the checks of the run before it, with no checks run again", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_after_done");
    const runId = await nextRun(world, bridge, "Push this and open a draft PR");
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(bridge.event("run.completed", { runId }));
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");

    const client = await openClient(world);
    await client.send(allowPush("cmd_allow"));
    await waitFor(() => bridge.commands("checkpoint.create").length === 1, "the publish");

    expect(await publishRuns(world)).toEqual([runId]);
    expect(bridge.commands("run.start")).toHaveLength(2);
  });

  it("runs the checks first when the newest change was cancelled, then publishes on them", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_unchecked");
    const cancelledRun = await nextRun(world, bridge, "Rename the helper.");
    bridge.send(bridge.event("run.started", { runId: cancelledRun }));
    await waitFor(
      async () => (await runRowOf(world.stub, cancelledRun)).state === "running",
      "the run to start",
    );
    const client = await openClient(world);
    await client.send({
      type: "run.cancel",
      commandId: "cmd_cancel",
      runId: cancelledRun,
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "running" },
      payload: { reason: null, checkpointFirst: false },
    });
    await waitFor(
      async () => (await runRowOf(world.stub, cancelledRun)).state === "cancelled",
      "the cancel",
    );

    await client.send(checksFirst("cmd_checks_first"));
    await client.send(allowPush("cmd_allow"));
    await waitFor(() => bridge.commands("run.start").length === 3, "the checks before the push");
    const checks = bridge.commands("run.start")[2] as { runId: string };
    expect(checks).toMatchObject({
      command: {
        payload: {
          checksOnly: true,
          continuesRunId: cancelledRun,
          instruction: { text: CHECKS_BEFORE_PUBLISH_TEXT },
        },
      },
    });
    expect(bridge.commands("checkpoint.create")).toEqual([]);

    bridge.send(bridge.event("run.started", { runId: checks.runId }));
    bridge.send(bridge.event("run.completed_with_warnings", { runId: checks.runId }));
    await waitFor(() => bridge.commands("checkpoint.create").length === 1, "the publish");
    expect(await publishRuns(world)).toEqual([checks.runId]);
  });

  it("does not believe a checks run that a sandbox ends Done: the push holds and no second checks run starts", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_forged_done");
    await cancelledChange(world, bridge);
    const client = await openClient(world);
    await client.send(checksFirst("cmd_checks_first"));
    await client.send(allowPush("cmd_allow"));
    await waitFor(() => bridge.commands("run.start").length === 3, "the checks before the push");
    const checks = bridge.commands("run.start")[2] as { runId: string };

    bridge.send(bridge.event("run.started", { runId: checks.runId }));
    bridge.send(bridge.event("run.completed", { runId: checks.runId }));
    await waitFor(
      async () => (await runRowOf(world.stub, checks.runId)).state === "completed",
      "the claimed Done",
    );
    // A second client command settles after the object's reaction to the
    // run's end, so a checks run it wrongly started would already be here.
    await client.send(allowPush("cmd_allow_again"));
    expect(bridge.commands("run.start")).toHaveLength(3);
    expect(bridge.commands("checkpoint.create")).toEqual([]);
  });

  it("names the branch for the session, not for the checks run that covered it", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_checks_branch", {
      repository: { ...REPOSITORY, taskBranch: null },
    });
    await cancelledChange(world, bridge);
    const client = await openClient(world);
    await client.send(checksFirst("cmd_checks_first"));
    await client.send(allowPush("cmd_allow"));
    await waitFor(() => bridge.commands("run.start").length === 3, "the checks before the push");
    const checks = bridge.commands("run.start")[2] as { runId: string };
    bridge.send(bridge.event("run.started", { runId: checks.runId }));
    bridge.send(
      bridge.event("run.completed_with_warnings", {
        runId: checks.runId,
        payload: {
          summary: {
            whatChanged: "Ran the repository's checks on the current code.",
            why: `Requested: ${CHECKS_BEFORE_PUBLISH_TEXT}`,
            verificationPerformed: "pnpm test passed.",
            limitations: [],
            nextStep: null,
          },
        },
      } as never),
    );
    await waitFor(() => bridge.commands("checkpoint.create").length === 1, "the publish");
    const [requested] = await eventsOfType(world.stub, "git.push.requested");
    const branch = (requested as { payload: { branch: string } }).payload.branch;
    // One rule names an older session's branch: its title, never a run's summary (record 07).
    expect(branch).toMatch(/^oncue\/fix-the-failing-test-[0-9a-f]{4}$/);
    expect(branch).not.toContain("ran-the-repository");
  });

  it("holds the push behind a failed run, and starts no checks", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_after_failed");
    const runId = await nextRun(world, bridge, "Rename the helper.");
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(bridge.event("run.failed", { runId }));
    await waitFor(
      async () => (await runRowOf(world.stub, runId)).state === "failed",
      "the failure",
    );

    const client = await openClient(world);
    await client.send(allowPush("cmd_allow"));
    // Record 07: the object says why it did not push, and Push anyway is the user's to choose.
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.action.refused")).length === 1,
      "the refusal",
    );
    expect((await eventsOfType(world.stub, "git.action.refused"))[0]).toMatchObject({
      payload: { action: "push", source: "user", reason: "checks_held" },
    });
    expect(bridge.commands("checkpoint.create")).toEqual([]);
    expect(bridge.commands("run.start")).toHaveLength(2);
  });

  it("starts no checks while the operator has stopped new runs (record 22)", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_admission_stopped");
    const cancelled = await nextRun(world, bridge, "Rename the helper.");
    bridge.send(bridge.event("run.started", { runId: cancelled }));
    await waitFor(
      async () => (await runRowOf(world.stub, cancelled)).state === "running",
      "the run to start",
    );
    const client = await openClient(world);
    await client.send({
      type: "run.cancel",
      commandId: "cmd_cancel",
      runId: cancelled,
      issuedAt: WORLD_TIME,
      expected: { scope: "run", state: "running" },
      payload: { reason: null, checkpointFirst: false },
    });
    await env.DB.prepare(
      "UPDATE platform_control SET run_admission = 'stopped' WHERE id = 1",
    ).run();
    try {
      await client.send(checksFirst("cmd_checks_first"));
      await client.send(allowPush("cmd_allow"));
      await waitFor(
        async () => (await eventsOfType(world.stub, "command.rejected")).length >= 1,
        "the refused checks run",
      );
      expect(bridge.commands("run.start")).toHaveLength(2);
      expect(bridge.commands("checkpoint.create")).toEqual([]);
    } finally {
      await env.DB.prepare("UPDATE platform_control SET run_admission = 'open' WHERE id = 1").run();
    }
  });
});

describe("a prompted run that changed files (record 14)", () => {
  it("ends Done with its changes and runs no checks, from an older bridge that reports the agent's own checks too", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_done_with_changes");
    const runId = await nextRun(world, bridge, "Rename the helper.");
    const agentChecks = {
      calls: 1,
      commands: [
        { category: "test", command: "pnpm test", runs: 1, last: "passed", lastExitCode: 0 },
      ],
      notRun: ["typecheck"],
      harness: "OpenCode",
      exitReport: "code",
    };
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(
      bridge.event("run.completed", {
        runId,
        payload: {
          changes: "files",
          summary: {
            whatChanged: "Renamed the helper.",
            why: "Requested: Rename the helper.",
            verificationPerformed: "None.",
            limitations: [],
            nextStep: null,
            agentChecks,
          },
        },
      } as never),
    );
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
    expect(await resultFacts(world)).toEqual({ [runId]: "files" });
    // The event is stored as sent, so a session from such a bridge replays whole.
    expect((await eventsOfType(world.stub, "run.completed")).at(-1)).toMatchObject({
      payload: { summary: { agentChecks } },
    });
    expect(bridge.commands("run.start")).toHaveLength(2);
  });

  it("is pushed as it is when the user did not ask for checks first", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_unchecked_off");
    const runId = await nextRun(world, bridge, "Rename the helper.");
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(
      bridge.event("run.completed", { runId, payload: { changes: "unmeasured" } } as never),
    );
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
    const client = await openClient(world);
    await client.send(allowPush("cmd_allow"));
    await waitFor(() => bridge.commands("checkpoint.create").length === 1, "the publish");
    expect(await publishRuns(world)).toEqual([runId]);
    expect(bridge.commands("run.start")).toHaveLength(2);
  });

  it("gets OnCue's checks first when the user asked for them, then publishes on them", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_unchecked_on");
    const client = await openClient(world);
    await client.send(checksFirst("cmd_checks_first"));
    const runId = await nextRun(world, bridge, "Rename the helper.");
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(bridge.event("run.completed", { runId, payload: { changes: "files" } } as never));
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
    await client.send(allowPush("cmd_allow"));
    await waitFor(() => bridge.commands("run.start").length === 3, "the checks before the push");
    const checks = bridge.commands("run.start")[2] as { runId: string };
    expect(checks).toMatchObject({ command: { payload: { checksOnly: true } } });
    expect(bridge.commands("checkpoint.create")).toEqual([]);
    bridge.send(bridge.event("run.started", { runId: checks.runId }));
    bridge.send(bridge.event("run.completed_with_warnings", { runId: checks.runId }));
    await waitFor(() => bridge.commands("checkpoint.create").length === 1, "the publish");
    expect(await publishRuns(world)).toEqual([checks.runId]);
  });

  it("holds the push when the checks found a new failure, and starts no second checks run", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_publish_checks_failed");
    const client = await openClient(world);
    await client.send(checksFirst("cmd_checks_first"));
    const runId = await nextRun(world, bridge, "Rename the helper.");
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(bridge.event("run.completed", { runId, payload: { changes: "files" } } as never));
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
    await client.send(allowPush("cmd_allow"));
    await waitFor(() => bridge.commands("run.start").length === 3, "the checks before the push");
    const checks = bridge.commands("run.start")[2] as { runId: string };
    bridge.send(bridge.event("run.started", { runId: checks.runId }));
    bridge.send(bridge.event("run.failed", { runId: checks.runId }));
    await waitFor(
      async () => (await runRowOf(world.stub, checks.runId)).state === "failed",
      "the failed checks",
    );
    await client.send(allowPush("cmd_allow_again"));
    expect(bridge.commands("run.start")).toHaveLength(3);
    expect(bridge.commands("checkpoint.create")).toEqual([]);
  });
});

describe("checks.set (record 14)", () => {
  it("commits the user's choice with the user the socket verified, and keeps it by key", async () => {
    const { world } = await quietRepositoryWorld("sess_checks_set");
    const client = await openClient(world);
    await client.send(checksFirst("cmd_on"));
    await client.send(checksFirst("cmd_off", false));
    const events = await eventsOfType(world.stub, "verification.settings_updated");
    expect(events.map((event) => (event as { payload: unknown }).payload)).toEqual([
      expect.objectContaining({ beforePublish: true, commandId: "cmd_on" }),
      expect.objectContaining({ beforePublish: false, commandId: "cmd_off" }),
    ]);
    const stored = await runInDurableObject(world.stub, (_instance, state) => [
      ...state.storage.sql.exec<{ before_publish: number }>(
        "SELECT before_publish FROM check_preference",
      ),
    ]);
    expect(stored).toEqual([{ before_publish: 0 }]);
  });
});

describe("the reads behind a publish (record 14)", () => {
  it("names the branch for the session, while the change summary names a Done run that changed files", async () => {
    const { world, bridge } = await quietRepositoryWorld("sess_branch_from_done", {
      repository: { ...REPOSITORY, taskBranch: null },
    });
    const runId = await nextRun(world, bridge, "Rename the helper.");
    bridge.send(bridge.event("run.started", { runId }));
    bridge.send(
      bridge.event("run.completed", {
        runId,
        payload: {
          changes: "files",
          summary: {
            whatChanged: "Renamed the helper in utils.",
            why: "Requested: Rename the helper.",
            verificationPerformed: "None.",
            limitations: [],
            nextStep: null,
          },
        },
      } as never),
    );
    await waitFor(async () => (await runRowOf(world.stub, runId)).state === "completed", "Done");
    const client = await openClient(world);
    await client.send(allowPush("cmd_allow"));
    await waitFor(() => bridge.commands("checkpoint.create").length === 1, "the publish");
    const [requested] = await eventsOfType(world.stub, "git.push.requested");
    // One rule names an older session's branch: its title, never a run's summary (record 07).
    expect((requested as { payload: { branch: string } }).payload.branch).toMatch(
      /^oncue\/fix-the-failing-test-[0-9a-f]{4}$/,
    );
  });

  it("walks at most MAX_COVER_RUNS runs back", async () => {
    const { world } = await quietRepositoryWorld("sess_cover_limit");
    const read = await runInDurableObject(world.stub, (_instance, state) => {
      const sql = state.storage.sql;
      for (let index = 0; index < MAX_COVER_RUNS + 10; index += 1) {
        sql.exec(
          `INSERT INTO run (id, session_id, state, outcome, trigger, sandbox_generation, created_by_command_id, queued_at)
             VALUES (?, 'sess_cover_limit', 'completed', 'completed', 'follow_up', 1, ?, ?)`,
          `run_seed_${index}`,
          `cmd_seed_${index}`,
          new Date(Date.UTC(2026, 10, 1, 0, 0, index)).toISOString(),
        );
      }
      return readRunsForCover(sql, `run_seed_${MAX_COVER_RUNS + 9}`);
    });
    expect(read).toHaveLength(MAX_COVER_RUNS);
    expect(read[0]).toMatchObject({ id: `run_seed_${MAX_COVER_RUNS + 9}`, changes: null });
  });

  it("gives the pull request the cited checks run's revision and checks", async () => {
    const { world } = await quietRepositoryWorld("sess_publish_evidence");
    const evidence = await runInDurableObject(world.stub, (_instance, state) => {
      const sql = state.storage.sql;
      const insertRun = (id: string, outcome: string, trigger: string, at: number) =>
        sql.exec(
          `INSERT INTO run (id, session_id, state, outcome, trigger, sandbox_generation, created_by_command_id, queued_at)
             VALUES (?, 'sess_publish_evidence', ?, ?, ?, 1, ?, ?)`,
          id,
          outcome,
          outcome,
          trigger,
          `cmd_${id}`,
          new Date(Date.UTC(2026, 11, 1, 0, 0, at)).toISOString(),
        );
      insertRun("run_change", "completed", "follow_up", 1);
      sql.exec("INSERT INTO run_result_fact (run_id, changes) VALUES ('run_change', 'files')");
      const none = readPublishEvidence(sql, { sandboxGeneration: 1 } as SessionRow, "run_change");
      insertRun("run_checks", "verified", "checks_requested", 2);
      sql.exec(
        `INSERT INTO verification_check (run_id, check_id, attempt, sandbox_generation, classification, revision, result, evidence_artifact_id)
           VALUES ('run_checks', 'chk_test', 1, 1, 'required', 'abcdef1234567', 'passed', NULL)`,
      );
      sql.exec(
        "INSERT INTO verification_check_name (run_id, check_id, name) VALUES ('run_checks', 'chk_test', 'test')",
      );
      const current = readPublishEvidence(
        sql,
        { sandboxGeneration: 1 } as SessionRow,
        "run_checks",
      );
      sql.exec(
        `INSERT INTO run (id, session_id, state, outcome, trigger, sandbox_generation, created_by_command_id, queued_at)
           VALUES ('run_open', 'sess_publish_evidence', 'running', NULL, 'follow_up', 1, 'cmd_open', ?)`,
        new Date(Date.UTC(2026, 11, 1, 0, 0, 3)).toISOString(),
      );
      const held = readPublishEvidence(sql, { sandboxGeneration: 1 } as SessionRow, "run_open");
      return { none, current, held, coverage: checksCoverage(sql, "run_checks") };
    });
    expect(evidence.coverage).toEqual(evidence.current.coverage);
    expect(evidence.held).toEqual({
      coverage: { kind: "held" },
      checkedRevision: null,
      checks: [],
      warnings: [],
    });
    // The world's first run ended with warnings, so a later change makes its checks stale.
    expect(evidence.none).toMatchObject({
      coverage: { kind: "stale", runId: "run_1" },
      checkedRevision: null,
      checks: [],
      warnings: ["Browser verification was skipped."],
    });
    expect(evidence.current).toMatchObject({
      coverage: { kind: "current", runId: "run_checks", outcome: "verified" },
      checkedRevision: "abcdef1234567",
      checks: [{ name: "test", classification: "required", result: "passed", attempts: 1 }],
    });
  });
});
