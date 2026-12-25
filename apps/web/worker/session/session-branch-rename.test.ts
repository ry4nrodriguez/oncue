// Record 07: the agent's `branch_rename`, asked on the person's word and
// decided by the object when the run ends. Before the first push it names the
// branch; after one, GitHub renames it (a fake here: no test calls GitHub) and
// every holder of the name moves together.

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  eventsOfType,
  GITHUB_ORIGIN,
  openClient,
  quietRepositoryWorld,
  REPOSITORY,
  REPOSITORY_ID,
  readyBridge,
  registerSessionWorlds,
  type SessionWorld,
  sessionOnRealDriver,
  settle,
  TASK_BRANCH,
  type TestBridge,
  WORLD_TIME,
  type WorldOptions,
  waitFor,
} from "../test/session-world";
import { BRANCH_NAME_ATTEMPTS, taskBranchName } from "./branch-naming";
import { MAX_BRANCH_RENAMES, MAX_RENAME_ASKS_PER_RUN, renameBranch } from "./object/branch-rename";
import type { SessionHost } from "./object/host";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const WORKSPACE = "ws_1";
const UNNAMED = { ...REPOSITORY, taskBranch: null };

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

/** A repository session whose first run is working, the git and model grants taken. */
async function liveRun(
  sessionId: string,
  options: WorldOptions = {},
): Promise<{ world: SessionWorld; bridge: TestBridge }> {
  const world = await sessionOnRealDriver(sessionId, { repository: REPOSITORY, ...options });
  const bridge = await readyBridge(world, 1, { closeOnShutdown: true });
  bridge.ack({ grantId: String((bridge.grants("git")[0] as Record<string, unknown>).grantId) });
  bridge.ack({ grantId: String((bridge.grants("model")[0] as Record<string, unknown>).grantId) });
  bridge.send(bridge.event("repository.status", { runId: "run_1" }));
  bridge.send(bridge.event("run.started", { runId: "run_1" }));
  await waitFor(
    () => world.github.calls.some((call) => call.tokenRevoked === true),
    "the clone token's revocation",
  );
  return { world, bridge };
}

function renameAsk(bridge: TestBridge, words: string, runId = "run_1", userAsked = true) {
  return bridge.event("git.branch.rename_asked", { runId, payload: { words, userAsked } });
}

/** The object's own decision, as a run's end makes it. */
async function rename(world: SessionWorld, words: string): Promise<void> {
  await runInDurableObject(world.stub, (instance) =>
    renameBranch(instance as unknown as SessionHost, words),
  );
}

async function refusalsOf(world: SessionWorld): Promise<Array<{ action: string; reason: string }>> {
  return (await eventsOfType(world.stub, "git.action.refused")).map((event) => {
    const { action, reason } = (event as { payload: { action: string; reason: string } }).payload;
    return { action, reason };
  });
}

async function renamedEvents(world: SessionWorld) {
  return (await eventsOfType(world.stub, "git.branch.renamed")).map(
    (event) =>
      (event as { payload: { from: string | null; to: string; onGitHub: boolean } }).payload,
  );
}

async function objectBranch(world: SessionWorld): Promise<string | null> {
  return runInDurableObject(
    world.stub,
    (_instance, state) =>
      state.storage.sql
        .exec<{ task_branch: string | null }>("SELECT task_branch FROM session_repository")
        .one().task_branch,
  );
}

async function indexRow(sessionId: string) {
  return env.DB.prepare(
    "SELECT task_branch, previous_task_branch FROM session_index WHERE session_id = ?",
  )
    .bind(sessionId)
    .first<{ task_branch: string | null; previous_task_branch: string | null }>();
}

interface RenameCall {
  readonly url: string;
  readonly body: unknown;
}

/**
 * Answers GitHub's rename endpoint with `answer` and passes everything else to
 * the world's double. `gate`, when given, holds the answer until it settles.
 */
function answerRenames(answer: number | "unreachable", gate?: Promise<void>): RenameCall[] {
  const calls: RenameCall[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(GITHUB_ORIGIN) && url.endsWith("/rename") && init?.method === "POST") {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      await gate;
      if (answer === "unreachable") {
        throw new TypeError("fetch failed");
      }
      return Response.json({}, { status: answer });
    }
    return inner(input as string, init);
  }) as typeof fetch;
  return calls;
}

/** The fixture's session has pushed `TASK_BRANCH`; the index holds it as GitHub's webhook would see it. */
async function pushedWorld(sessionId: string, options: WorldOptions = {}) {
  const quiet = await quietRepositoryWorld(sessionId, options);
  await env.DB.prepare("UPDATE session_index SET task_branch = ? WHERE session_id = ?")
    .bind(TASK_BRANCH, sessionId)
    .run();
  return quiet;
}

/** Ties the session's index row to a connection of the fixture's GitHub repository, so other sessions of it can hold names. */
async function connectRepository(sessionId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO github_installation (
         installation_row_id, workspace_id, github_installation_id, github_user_id,
         account_login, account_type, status, user_token_reference, refresh_token_reference,
         user_token_expires_at, refresh_token_expires_at, last_verified_at, created_at, updated_at
       ) VALUES ('ins_rename', ?, 4003, 42, 'acme', 'Organization', 'active', 'oncue1.1.n.c', 'oncue1.1.n.r', ?, ?, ?, ?, ?)`,
    ).bind(WORKSPACE, WORLD_TIME, WORLD_TIME, WORLD_TIME, WORLD_TIME, WORLD_TIME),
    env.DB.prepare(
      `INSERT OR IGNORE INTO repository_connection (
         repository_connection_id, workspace_id, installation_row_id, github_repository_id,
         full_name, default_branch, status, created_at, updated_at
       ) VALUES ('rc_rename', ?, 'ins_rename', ?, 'acme/widgets', 'main', 'verified', ?, ?)`,
    ).bind(WORKSPACE, REPOSITORY_ID, WORLD_TIME, WORLD_TIME),
    env.DB.prepare(
      "UPDATE session_index SET repository_connection_id = 'rc_rename' WHERE session_id = ?",
    ).bind(sessionId),
  ]);
}

/** Another session of the same repository holding each of `names`. */
async function holdNames(holder: string, names: readonly (string | null)[]): Promise<void> {
  await env.DB.batch(
    names.map((name, index) =>
      env.DB.prepare(
        `INSERT INTO session_index (session_id, workspace_id, task_id, state, repository_connection_id, task_branch, created_at, updated_at)
         VALUES (?, ?, NULL, 'active', 'rc_rename', ?, ?, ?)`,
      ).bind(`${holder}_${index}`, WORKSPACE, name, WORLD_TIME, WORLD_TIME),
    ),
  );
}

/** What D1 does with one statement the object prepares: fail it, or hold it until a gate opens. */
type IndexFault = "fail" | Promise<void>;

/**
 * The object's D1 with `faultFor` deciding, per statement text, whether D1
 * fails it or holds it. Everything else reaches the real database. The env
 * object is shared by the run's objects, so the real binding goes back after.
 */
async function withFaultyIndex<T>(
  world: SessionWorld,
  faultFor: (statement: string) => IndexFault | null,
  work: () => Promise<T>,
): Promise<T> {
  let real: D1Database | null = null;
  await runInDurableObject(world.stub, (instance) => {
    const objectEnv = (instance as unknown as { env: Env }).env;
    const database = objectEnv.DB;
    real = database;
    const faulty = {
      prepare(statement: string) {
        const fault = faultFor(statement);
        if (fault === null) {
          return database.prepare(statement);
        }
        const bound = (values: unknown[]) => ({
          bind: (...next: unknown[]) => bound(next),
          run: async () => {
            if (fault === "fail") {
              throw new Error("D1_ERROR: the database is unavailable");
            }
            await fault;
            return database
              .prepare(statement)
              .bind(...values)
              .run();
          },
          first: async () => {
            if (fault === "fail") {
              throw new Error("D1_ERROR: the database is unavailable");
            }
            await fault;
            return database
              .prepare(statement)
              .bind(...values)
              .first();
          },
        });
        return bound([]);
      },
      batch: (statements: D1PreparedStatement[]) => database.batch(statements),
      exec: (query: string) => database.exec(query),
    };
    objectEnv.DB = faulty as unknown as D1Database;
  });
  try {
    return await work();
  } finally {
    await runInDurableObject(world.stub, (instance) => {
      (instance as unknown as { env: Env }).env.DB = real as unknown as D1Database;
    });
  }
}

const MOVE_INDEX = "previous_task_branch = ?3";
const RESTORE_INDEX = "previous_task_branch = ?4";
const READ_PREVIOUS = "SELECT previous_task_branch FROM session_index";
/** The first-push naming's and the unpushed rename's claim of a name in `session_index`. */
const CLAIM_NAME = "UPDATE session_index SET task_branch = ?1\n";

function loggedResults(logged: { mock: { calls: unknown[][] } }, operation: string): string[] {
  return logged.mock.calls.flatMap((args) => {
    const text = String(args[0]);
    if (!text.startsWith("{")) {
      return [];
    }
    const line = JSON.parse(text) as { operation?: string; result?: string };
    return line.operation === operation ? [String(line.result)] : [];
  });
}

describe("a rename before the first push", () => {
  it("names the branch from the person's words when the run ends, and the first push uses that name", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e01";
    const { world, bridge } = await liveRun(sessionId, { repository: UNNAMED });
    const calls = answerRenames(201);
    bridge.send(renameAsk(bridge, "Login redirect fix"));
    await waitFor(
      async () => (await eventsOfType(world.stub, "git.branch.rename_asked")).length === 1,
      "the ask",
    );
    // Nothing is named while the run works.
    expect(await renamedEvents(world)).toEqual([]);
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(async () => (await renamedEvents(world)).length === 1, "the rename");

    const name = taskBranchName("Login redirect fix", sessionId, 0);
    expect(name).toBe("oncue/login-redirect-fix-5e01");
    expect(await renamedEvents(world)).toEqual([{ from: null, to: name, onGitHub: false }]);
    expect(await objectBranch(world)).toBe(name);
    expect(await indexRow(sessionId)).toEqual({ task_branch: name, previous_task_branch: null });
    // Nothing existed on GitHub to rename.
    expect(calls).toEqual([]);

    const client = await openClient(world);
    await client.send(allowPush("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push grant");
    const grant = bridge.grants("push")[0] as Record<string, unknown>;
    expect(grant.ref).toBe(`refs/heads/${name}`);
    // The bridge never held a name before this one.
    expect(grant).not.toHaveProperty("formerBranches");
    const [requested] = await eventsOfType(world.stub, "git.push.requested");
    expect((requested as { payload: { branch: string } }).payload.branch).toBe(name);
  });

  it("stores only an ask the person made, for the live run, within the run's bound, and acts on the newest", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e02";
    const { world, bridge } = await liveRun(sessionId, { repository: UNNAMED });
    bridge.send(renameAsk(bridge, "not asked", "run_1", false));
    bridge.send(renameAsk(bridge, "another run", "run_forged"));
    for (let ask = 1; ask <= MAX_RENAME_ASKS_PER_RUN + 1; ask += 1) {
      bridge.send(renameAsk(bridge, `name ${ask}`));
    }
    await waitFor(
      async () =>
        (await eventsOfType(world.stub, "git.branch.rename_asked")).length ===
        MAX_RENAME_ASKS_PER_RUN,
      "the asks within the bound",
    );
    await settle();
    expect(await eventsOfType(world.stub, "git.branch.rename_asked")).toHaveLength(
      MAX_RENAME_ASKS_PER_RUN,
    );
    bridge.send(bridge.event("run.completed_with_warnings", { runId: "run_1" }));
    await waitFor(async () => (await renamedEvents(world)).length === 1, "the rename");
    expect((await renamedEvents(world))[0]?.to).toBe(
      taskBranchName(`name ${MAX_RENAME_ASKS_PER_RUN}`, sessionId, 0),
    );
  });

  it("moves past a name another session of the repository holds, and refuses when every ending is held", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e03";
    const { world } = await quietRepositoryWorld(sessionId, { repository: UNNAMED });
    await connectRepository(sessionId);
    await holdNames("sess_rename_holder", [taskBranchName("Login fix", sessionId, 0)]);
    await rename(world, "Login fix");
    expect((await renamedEvents(world))[0]?.to).toBe(taskBranchName("Login fix", sessionId, 1));

    // Every ending of another name held: the branch keeps the name it has.
    await holdNames(
      "sess_rename_retry_holder",
      [0, 1, 2, 3].map((attempt) => taskBranchName("Retry fix", sessionId, attempt)),
    );
    await rename(world, "Retry fix");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "name_taken" }]);
    expect(await objectBranch(world)).toBe(taskBranchName("Login fix", sessionId, 1));
  });

  it("names nothing, and says it could not record the name, when the index cannot take it", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e31";
    const { world } = await quietRepositoryWorld(sessionId, { repository: UNNAMED });
    await withFaultyIndex(
      world,
      (statement) => (statement.startsWith(CLAIM_NAME) ? "fail" : null),
      () => rename(world, "Login redirect"),
    );
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "rename_failed" }]);
    expect(await renamedEvents(world)).toEqual([]);
    expect(await objectBranch(world)).toBeNull();
    expect(await indexRow(sessionId)).toEqual({ task_branch: null, previous_task_branch: null });
  });

  it("is refused while the first push is naming the branch, and the push keeps the name it gives", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e32";
    const { world, bridge } = await quietRepositoryWorld(sessionId, { repository: UNNAMED });
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let claimed = false;
    await withFaultyIndex(
      world,
      (statement) => {
        if (!statement.startsWith(CLAIM_NAME)) {
          return null;
        }
        claimed = true;
        return gate;
      },
      async () => {
        const client = await openClient(world);
        const pushed = client.send(allowPush("cmd_push"));
        await waitFor(() => claimed, "the first push's claim of a name");
        await rename(world, "Login redirect");
        release();
        await pushed;
        await waitFor(() => bridge.grants("push").length === 1, "the push grant");
      },
    );
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "rename_in_progress" }]);
    expect(await renamedEvents(world)).toEqual([]);
    // The push named the branch from the session's title, not the refused words.
    const name = taskBranchName("Fix the failing test", sessionId, 0);
    expect(await objectBranch(world)).toBe(name);
    expect((bridge.grants("push")[0] as { ref: string }).ref).toBe(`refs/heads/${name}`);
  });
});

describe("a rename after a push", () => {
  it("renames the branch on GitHub, then moves the index, the object's rows, and the bridge's next grant", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e04";
    const { world, bridge } = await pushedWorld(sessionId);
    const calls = answerRenames(201);
    await rename(world, "Login redirect");
    const name = taskBranchName("Login redirect", sessionId, 0) as string;

    expect(calls).toEqual([
      {
        url: `${GITHUB_ORIGIN}/repos/acme/widgets/branches/oncue/fix-it-1a2b/rename`,
        body: { new_name: name },
      },
    ]);
    expect(await renamedEvents(world)).toEqual([{ from: TASK_BRANCH, to: name, onGitHub: true }]);
    expect(await objectBranch(world)).toBe(name);
    // The old name stays one of the session's refs for the rename's own webhook.
    expect(await indexRow(sessionId)).toEqual({
      task_branch: name,
      previous_task_branch: TASK_BRANCH,
    });
    const narrowings = world.github.calls.flatMap((call) =>
      call.tokenNarrowing === undefined ? [] : [call.tokenNarrowing],
    );
    expect(narrowings.at(-1)).toEqual({
      repositoryIds: [REPOSITORY_ID],
      permissions: { contents: "write" },
    });
    expect(world.github.calls.at(-1)?.tokenRevoked).toBe(true);

    // The running bridge still holds the old name; the publish grant tells it.
    const client = await openClient(world);
    await client.send(allowPush("cmd_push"));
    await waitFor(() => bridge.grants("push").length === 1, "the push grant");
    const grant = bridge.grants("push")[0] as Record<string, unknown>;
    expect(grant.ref).toBe(`refs/heads/${name}`);
    expect(grant.formerBranches).toEqual([TASK_BRANCH]);
  });

  it.each([403, 404, 422])(
    "reads GitHub's %s as a refusal and puts the index back",
    async (status) => {
      const sessionId = `0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d${status}0`;
      const { world } = await pushedWorld(sessionId);
      answerRenames(status);
      await rename(world, "Login redirect");
      expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "github_refused" }]);
      expect(await renamedEvents(world)).toEqual([]);
      expect(await objectBranch(world)).toBe(TASK_BRANCH);
      expect(await indexRow(sessionId)).toEqual({
        task_branch: TASK_BRANCH,
        previous_task_branch: null,
      });
      expect(world.github.calls.at(-1)?.tokenRevoked).toBe(true);
    },
  );

  it.each([
    ["an undocumented answer", 502 as const],
    ["no answer", "unreachable" as const],
  ])("reads %s as GitHub failing, and puts the index back", async (_name, answer) => {
    const sessionId = `0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e${answer === 502 ? "05" : "06"}`;
    const { world } = await pushedWorld(sessionId);
    answerRenames(answer);
    await rename(world, "Login redirect");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "github_failed" }]);
    expect(await objectBranch(world)).toBe(TASK_BRANCH);
    expect(await indexRow(sessionId)).toEqual({
      task_branch: TASK_BRANCH,
      previous_task_branch: null,
    });
  });

  it("renames one at a time: a second is refused, and a Push waits and goes to the new name", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e07";
    const { world, bridge } = await pushedWorld(sessionId);
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = answerRenames(201, gate);
    const first = rename(world, "Login redirect");
    await waitFor(() => calls.length === 1, "GitHub asked");
    await rename(world, "Something else");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "rename_in_progress" }]);
    const client = await openClient(world);
    const pushed = client.send(allowPush("cmd_push"));
    await settle();
    expect(bridge.grants("push")).toEqual([]);
    release();
    await first;
    await pushed;
    await waitFor(() => bridge.grants("push").length === 1, "the push grant");
    expect((bridge.grants("push")[0] as { ref: string }).ref).toBe(
      `refs/heads/${taskBranchName("Login redirect", sessionId, 0)}`,
    );
  });

  it("moves past a name another session of the repository holds, and asks GitHub nothing when every ending is held", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e33";
    const { world } = await pushedWorld(sessionId);
    await connectRepository(sessionId);
    await holdNames("sess_rename_pushed_holder", [taskBranchName("Pushed fix", sessionId, 0)]);
    const calls = answerRenames(201);
    await rename(world, "Pushed fix");
    const name = taskBranchName("Pushed fix", sessionId, 1) as string;
    expect(calls.map((call) => call.body)).toEqual([{ new_name: name }]);
    expect(await renamedEvents(world)).toEqual([{ from: TASK_BRANCH, to: name, onGitHub: true }]);
    expect(await indexRow(sessionId)).toEqual({
      task_branch: name,
      previous_task_branch: TASK_BRANCH,
    });

    await holdNames(
      "sess_rename_pushed_retry_holder",
      Array.from({ length: BRANCH_NAME_ATTEMPTS }, (_, attempt) =>
        taskBranchName("Pushed retry", sessionId, attempt),
      ),
    );
    await rename(world, "Pushed retry");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "name_taken" }]);
    expect(calls).toHaveLength(1);
    expect(await objectBranch(world)).toBe(name);
    expect(await indexRow(sessionId)).toEqual({
      task_branch: name,
      previous_task_branch: TASK_BRANCH,
    });
  });

  it("refuses the name the pushed branch already has, asking GitHub nothing", async () => {
    // The fixture's branch ends in this id's last four digits, so the same words give the same name.
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d1a2b";
    expect(taskBranchName("Fix it", sessionId, 0)).toBe(TASK_BRANCH);
    const { world } = await pushedWorld(sessionId);
    const calls = answerRenames(201);
    await rename(world, "fix  IT!");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "name_unchanged" }]);
    expect(calls).toEqual([]);
    expect(await renamedEvents(world)).toEqual([]);
    expect(await indexRow(sessionId)).toEqual({
      task_branch: TASK_BRANCH,
      previous_task_branch: null,
    });
  });

  it.each([
    [
      "holds another name than the one the object pushed",
      "5e34",
      (sessionId: string) =>
        env.DB.prepare(
          "UPDATE session_index SET task_branch = 'oncue/elsewhere-0000' WHERE session_id = ?",
        )
          .bind(sessionId)
          .run(),
    ],
    [
      "has no row for the session",
      "5e35",
      (sessionId: string) =>
        env.DB.prepare("DELETE FROM session_index WHERE session_id = ?").bind(sessionId).run(),
    ],
  ])("refuses, asking GitHub nothing, when the index %s", async (_name, suffix, change) => {
    const sessionId = `0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d${suffix}`;
    const { world } = await pushedWorld(sessionId);
    await change(sessionId);
    const before = await indexRow(sessionId);
    const calls = answerRenames(201);
    await rename(world, "Login redirect");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "rename_failed" }]);
    expect(calls).toEqual([]);
    expect(await renamedEvents(world)).toEqual([]);
    expect(await objectBranch(world)).toBe(TASK_BRANCH);
    // The index is left as it was found.
    expect(await indexRow(sessionId)).toEqual(before);
  });

  it("refuses, asking GitHub nothing, when D1 fails the index's move", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e36";
    const { world } = await pushedWorld(sessionId);
    const calls = answerRenames(201);
    await withFaultyIndex(
      world,
      (statement) => (statement.includes(MOVE_INDEX) ? "fail" : null),
      () => rename(world, "Login redirect"),
    );
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "rename_failed" }]);
    expect(calls).toEqual([]);
    expect(await objectBranch(world)).toBe(TASK_BRANCH);
    expect(await indexRow(sessionId)).toEqual({
      task_branch: TASK_BRANCH,
      previous_task_branch: null,
    });
  });

  it("still renames when the name before the last rename cannot be read", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e37";
    const { world } = await pushedWorld(sessionId);
    const calls = answerRenames(201);
    await withFaultyIndex(
      world,
      (statement) => (statement.startsWith(READ_PREVIOUS) ? "fail" : null),
      () => rename(world, "Login redirect"),
    );
    const name = taskBranchName("Login redirect", sessionId, 0) as string;
    expect(calls).toHaveLength(1);
    expect(await refusalsOf(world)).toEqual([]);
    expect(await renamedEvents(world)).toEqual([{ from: TASK_BRANCH, to: name, onGitHub: true }]);
    expect(await indexRow(sessionId)).toEqual({
      task_branch: name,
      previous_task_branch: TASK_BRANCH,
    });
  });

  it("logs an index it could not put back after GitHub refused, and keeps the old name a session ref", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e38";
    const { world } = await pushedWorld(sessionId);
    answerRenames(403);
    const logged = vi.spyOn(console, "log");
    try {
      await withFaultyIndex(
        world,
        (statement) => (statement.includes(RESTORE_INDEX) ? "fail" : null),
        () => rename(world, "Login redirect"),
      );
      expect(loggedResults(logged, "session.branch_renamed")).toEqual([
        "index_restore_failed",
        "github_403",
      ]);
    } finally {
      logged.mockRestore();
    }
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "github_refused" }]);
    expect(await renamedEvents(world)).toEqual([]);
    expect(await objectBranch(world)).toBe(TASK_BRANCH);
    // The index keeps the new name, with the branch's real one as its previous,
    // so a push to the old name still reads as this session's.
    expect(await indexRow(sessionId)).toEqual({
      task_branch: taskBranchName("Login redirect", sessionId, 0),
      previous_task_branch: TASK_BRANCH,
    });
  });

  it("names a session whose id is not a UUID with four random hex digits", async () => {
    const sessionId = "sess_rename_not_uuid";
    expect(taskBranchName("Login redirect", sessionId, 0)).toBeNull();
    const { world } = await pushedWorld(sessionId);
    const calls = answerRenames(201);
    await rename(world, "Login redirect");
    const [renamed] = await renamedEvents(world);
    expect(renamed?.to).toMatch(/^oncue\/login-redirect-[0-9a-f]{4}$/);
    expect(renamed).toMatchObject({ from: TASK_BRANCH, onGitHub: true });
    expect(calls.map((call) => call.body)).toEqual([{ new_name: renamed?.to }]);
    expect(await objectBranch(world)).toBe(renamed?.to);
  });
});

describe("what the object refuses to rename", () => {
  it("anything in a session with no repository", async () => {
    const world = await sessionOnRealDriver("sess_rename_no_repository");
    const calls = answerRenames(201);
    await rename(world, "Login redirect");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "no_repository" }]);
    expect(calls).toEqual([]);
    expect(await renamedEvents(world)).toEqual([]);
    expect(await indexRow("sess_rename_no_repository")).toEqual({
      task_branch: null,
      previous_task_branch: null,
    });
  });

  it("a branch that existed before the session", async () => {
    const { world } = await quietRepositoryWorld("sess_rename_existing", {
      repository: { ...REPOSITORY, taskBranch: "feature/login", existingBranch: true as const },
    });
    const calls = answerRenames(201);
    await rename(world, "Login redirect");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "existing_branch" }]);
    expect(calls).toEqual([]);
  });

  it("on an archived session, past the session's bound, or while a push is under way", async () => {
    const archived = await quietRepositoryWorld("sess_rename_archived");
    await runInDurableObject(archived.world.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE session SET state = 'archived'");
    });
    await rename(archived.world, "Login redirect");
    expect(await refusalsOf(archived.world)).toEqual([{ action: "rename", reason: "archived" }]);

    const churned = await quietRepositoryWorld("sess_rename_churned", { repository: UNNAMED });
    await runInDurableObject(churned.world.stub, (_instance, state) => {
      for (let renamed = 0; renamed < MAX_BRANCH_RENAMES; renamed += 1) {
        state.storage.sql.exec(
          "INSERT INTO branch_rename (from_branch, to_branch, on_github, renamed_at) VALUES (NULL, ?, 0, ?)",
          `oncue/name-${renamed}-0000`,
          WORLD_TIME,
        );
      }
    });
    await rename(churned.world, "One more");
    expect(await refusalsOf(churned.world)).toEqual([
      { action: "rename", reason: "too_many_renames" },
    ]);

    const pushing = await quietRepositoryWorld("sess_rename_pushing", { repository: UNNAMED });
    await runInDurableObject(pushing.world.stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO git_push (push_id, run_id, source, open_pull_request, state, head_sha, requested_at)
         VALUES ('push_open', 'run_1', 'user', 0, 'requested', NULL, ?)`,
        new Date().toISOString(),
      );
    });
    await rename(pushing.world, "Login redirect");
    expect(await refusalsOf(pushing.world)).toEqual([
      { action: "rename", reason: "push_in_progress" },
    ]);
  });

  it.each(["draft", "open"])(
    "a pushed branch whose pull request is %s, touching nothing on GitHub",
    async (state) => {
      const sessionId = `0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e${state === "draft" ? "21" : "22"}`;
      const { world } = await pushedWorld(sessionId);
      await runInDurableObject(world.stub, (_instance, storage) => {
        storage.storage.sql.exec(
          `INSERT INTO pull_request (id, base_branch, app_origin, number, state)
           VALUES (1, 'main', 'https://oncue.example', 7, ?1)
           ON CONFLICT(id) DO UPDATE SET number = 7, state = ?1`,
          state,
        );
      });
      const calls = answerRenames(201);
      await rename(world, "Login redirect");
      expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "pull_request_open" }]);
      // GitHub would leave the pull request on the old head, so it is never asked.
      expect(calls).toEqual([]);
      expect(await renamedEvents(world)).toEqual([]);
      expect(await objectBranch(world)).toBe(TASK_BRANCH);
      expect(await indexRow(sessionId)).toMatchObject({ task_branch: TASK_BRANCH });
    },
  );

  it.each(["closed", "merged"])(
    "nothing about a pushed branch whose pull request is %s",
    async (state) => {
      const sessionId = `0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e${state === "closed" ? "23" : "24"}`;
      const { world } = await pushedWorld(sessionId);
      await runInDurableObject(world.stub, (_instance, storage) => {
        storage.storage.sql.exec(
          `INSERT INTO pull_request (id, base_branch, app_origin, number, state)
           VALUES (1, 'main', 'https://oncue.example', 7, ?1)
           ON CONFLICT(id) DO UPDATE SET number = 7, state = ?1`,
          state,
        );
      });
      const calls = answerRenames(201);
      await rename(world, "Login redirect");
      expect(await refusalsOf(world)).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(await renamedEvents(world)).toHaveLength(1);
    },
  );

  it("to the name it already has, or to words with no letters or digits", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e08";
    const { world } = await quietRepositoryWorld(sessionId, { repository: UNNAMED });
    await rename(world, "Login redirect");
    await rename(world, "login  REDIRECT!");
    await rename(world, "✨ — !");
    expect(await refusalsOf(world)).toEqual([
      { action: "rename", reason: "name_unchanged" },
      { action: "rename", reason: "name_unusable" },
    ]);
    expect(await renamedEvents(world)).toHaveLength(1);
  });

  it("a pushed branch when the GitHub App is not configured, touching nothing", async () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e09";
    const { world } = await pushedWorld(sessionId);
    await runInDurableObject(world.stub, (instance) => {
      Object.assign((instance as unknown as { env: Env }).env, { ONCUE_GITHUB_APP_ID: "" });
    });
    await rename(world, "Login redirect");
    expect(await refusalsOf(world)).toEqual([{ action: "rename", reason: "github_unconfigured" }]);
    expect(await indexRow(sessionId)).toEqual({
      task_branch: TASK_BRANCH,
      previous_task_branch: null,
    });
  });
});
