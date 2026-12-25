/**
 * Record 08's environment snapshots through the session object on the real
 * driver: a first session saves its tree after setup, a later one restores it
 * before its clone, and an expired or old snapshot, a failed save, and the
 * operator's switch all leave a plain clone.
 */

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SandboxDriver } from "../sandbox/driver";
import {
  eventsOfType,
  REPOSITORY,
  REPOSITORY_ID,
  readyBridge,
  registerSessionWorlds,
  type SessionWorld,
  seedModalConnection,
  sessionOnRealDriver,
  WORLD_TIME,
  type WorldOptions,
  waitFor,
} from "../test/session-world";
import {
  gitGrantEnvironment,
  planGenerationEnvironment,
  restoreGenerationEnvironment,
  SNAPSHOT_FACT_TYPE,
  SNAPSHOT_REFRESH_AFTER_MS,
  SNAPSHOT_TTL_SECONDS,
} from "./object/environment-snapshots";
import type { SessionHost } from "./object/host";
import type { SessionRow } from "./object/types";

registerSessionWorlds();

async function drain(world: SessionWorld): Promise<void> {
  await runInDurableObject(world.stub, async (instance) => {
    await (instance as unknown as SessionHost).drainOutboxNow();
  });
}

async function snapshotRows(workspaceId: string) {
  return (
    await env.DB.prepare(
      "SELECT id, session_id, image_reference, workspace_image_id, state, expires_at, created_at, last_used_at FROM environment_snapshot WHERE workspace_id = ? ORDER BY created_at",
    )
      .bind(workspaceId)
      .all<Record<string, string | null>>()
  ).results;
}

async function seedSnapshot(
  workspaceId: string,
  id: string,
  createdAtMs: number,
  imageId = "im-saved-before",
): Promise<void> {
  await seedModalConnection(workspaceId);
  await env.DB.prepare(
    `INSERT INTO environment_snapshot (id, workspace_id, repository_id, kind, session_id, generation, image_reference, head_sha, workspace_image_id, created_at, expires_at, state)
     VALUES (?, ?, ?, 'repository', 'sess_before', 1, 'im-test', 'abc', ?, ?, ?, 'ready')`,
  )
    .bind(
      id,
      workspaceId,
      REPOSITORY_ID,
      imageId,
      new Date(createdAtMs).toISOString(),
      new Date(createdAtMs + SNAPSHOT_TTL_SECONDS * 1000).toISOString(),
    )
    .run();
}

async function world(sessionId: string, options: WorldOptions = {}): Promise<SessionWorld> {
  const workspaceId = `ws_${sessionId}`;
  return sessionOnRealDriver(sessionId, { repository: REPOSITORY, workspaceId, ...options });
}

describe("a first session saves its tree after setup", () => {
  it("asks the bridge to save, snapshots on its word, records the row, and lets the bridge go on", async () => {
    const saved = await world("sess_snap_first", {
      controller: (operation) =>
        operation === "snapshotWorkspace"
          ? Response.json({ kind: "ok", value: { workspaceImageId: "im-ws-first" } })
          : undefined,
    });
    const bridge = await readyBridge(saved);
    await waitFor(() => bridge.grants("git").length === 1, "the git grant");
    expect(bridge.grants("git")[0]).toMatchObject({ saveSnapshot: true });
    expect(bridge.grants("git")[0]).not.toHaveProperty("restoredFrom");
    expect(saved.controllerCalls.map((call) => call.operation)).not.toContain("restoreWorkspace");

    bridge.send(bridge.event("environment.snapshot_ready", { runId: null, payload: {} }));
    await waitFor(() => bridge.frames("bridge.environment").length === 1, "the go-ahead");
    expect(bridge.frames("bridge.environment")[0]).toMatchObject({ snapshot: "saved" });
    const asked = saved.controllerCalls.find((call) => call.operation === "snapshotWorkspace");
    expect(asked?.body).toEqual({
      reference: { sessionId: "sess_snap_first", generation: 1 },
      ttlSeconds: SNAPSHOT_TTL_SECONDS,
    });
    const phases = (await eventsOfType(saved.stub, "environment.snapshot")).map(
      (event) => (event.payload as { phase: string }).phase,
    );
    expect(phases).toEqual(["saving", "saved"]);

    await drain(saved);
    const rows = await snapshotRows(saved.workspaceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session_id: "sess_snap_first",
      image_reference: "im-test",
      workspace_image_id: "im-ws-first",
      state: "ready",
    });
    expect(Date.parse(rows[0]?.expires_at ?? "")).toBeGreaterThan(Date.now() + 6 * 86_400_000);

    // A second report saves nothing more.
    bridge.send(bridge.event("environment.snapshot_ready", { runId: null, payload: {} }));
    await waitFor(() => bridge.frames("bridge.environment").length === 2, "the second answer");
    expect(bridge.frames("bridge.environment")[1]).toMatchObject({ snapshot: "not_saved" });
    expect(
      saved.controllerCalls.filter((call) => call.operation === "snapshotWorkspace"),
    ).toHaveLength(1);
  });

  it("a newer snapshot supersedes the one before it, which the sweep owes a delete", async () => {
    const sessionId = "sess_snap_supersede";
    const workspaceId = `ws_${sessionId}`;
    // Older than a day, so this session clones fresh and saves anew.
    await seedSnapshot(workspaceId, "es_old", Date.now() - SNAPSHOT_REFRESH_AFTER_MS - 60_000);
    const saved = await world(sessionId, {
      controller: (operation) =>
        operation === "snapshotWorkspace"
          ? Response.json({ kind: "ok", value: { workspaceImageId: "im-ws-new" } })
          : undefined,
    });
    const bridge = await readyBridge(saved);
    await waitFor(() => bridge.grants("git").length === 1, "the git grant");
    expect(bridge.grants("git")[0]).toMatchObject({ saveSnapshot: true });
    expect(saved.controllerCalls.map((call) => call.operation)).not.toContain("restoreWorkspace");
    bridge.send(bridge.event("environment.snapshot_ready", { runId: null, payload: {} }));
    await waitFor(() => bridge.frames("bridge.environment").length === 1, "the go-ahead");
    await drain(saved);
    const rows = await snapshotRows(workspaceId);
    expect(rows.map((row) => [row.id === "es_old" ? "old" : "new", row.state])).toEqual([
      ["old", "delete_owed"],
      ["new", "ready"],
    ]);
  });

  it("lets the bridge go on when the provider cannot save", async () => {
    const failed = await world("sess_snap_save_fails", {
      controller: (operation) =>
        operation === "snapshotWorkspace"
          ? Response.json(
              { kind: "error", category: "unknown", message: "no", retryable: true },
              { status: 500 },
            )
          : undefined,
    });
    const bridge = await readyBridge(failed);
    bridge.send(bridge.event("environment.snapshot_ready", { runId: null, payload: {} }));
    await waitFor(() => bridge.frames("bridge.environment").length === 1, "the go-ahead");
    expect(bridge.frames("bridge.environment")[0]).toMatchObject({ snapshot: "not_saved" });
    const [, last] = await eventsOfType(failed.stub, "environment.snapshot");
    expect(last?.payload).toMatchObject({ phase: "save_failed", reason: "provider_failed" });
    await drain(failed);
    expect(await snapshotRows(failed.workspaceId)).toEqual([]);
  });
});

describe("a later session restores the saved tree before its clone", () => {
  it("mounts the newest recent snapshot and tells the bridge, without asking to save again", async () => {
    const sessionId = "sess_snap_restore";
    const workspaceId = `ws_${sessionId}`;
    await seedSnapshot(workspaceId, "es_recent", Date.now() - 60_000, "im-ws-recent");
    const restored = await world(sessionId);
    const bridge = await readyBridge(restored);
    await waitFor(() => bridge.grants("git").length === 1, "the git grant");
    expect(bridge.grants("git")[0]).toMatchObject({ restoredFrom: "snapshot" });
    expect(bridge.grants("git")[0]).not.toHaveProperty("saveSnapshot");
    const restore = restored.controllerCalls.find((call) => call.operation === "restoreWorkspace");
    expect(restore?.body).toEqual({
      reference: { sessionId, generation: 1 },
      workspaceImageId: "im-ws-recent",
    });
    // The mount comes before the clone is granted.
    const create = restored.controllerCalls.findIndex((call) => call.operation === "create");
    expect(restored.controllerCalls.indexOf(restore as never)).toBeGreaterThan(create);
    const [restoring] = await eventsOfType(restored.stub, "environment.snapshot");
    expect(restoring?.payload).toMatchObject({ phase: "restoring" });

    await drain(restored);
    const [row] = await snapshotRows(workspaceId);
    expect(row?.last_used_at).not.toBeNull();
  });

  it("clones fresh and saves anew when the snapshot is gone, and marks it missing", async () => {
    const sessionId = "sess_snap_expired";
    const workspaceId = `ws_${sessionId}`;
    await seedSnapshot(workspaceId, "es_gone", Date.now() - 60_000);
    const fallback = await world(sessionId, {
      controller: (operation) =>
        operation === "restoreWorkspace"
          ? Response.json(
              { kind: "error", category: "not_found", message: "gone", retryable: false },
              { status: 404 },
            )
          : undefined,
    });
    const bridge = await readyBridge(fallback);
    await waitFor(() => bridge.grants("git").length === 1, "the git grant");
    expect(bridge.grants("git")[0]).toMatchObject({ saveSnapshot: true });
    expect(bridge.grants("git")[0]).not.toHaveProperty("restoredFrom");
    const phases = (await eventsOfType(fallback.stub, "environment.snapshot")).map(
      (event) => event.payload,
    );
    expect(phases).toEqual([
      { phase: "restoring", reason: null, durationMs: null },
      expect.objectContaining({ phase: "restore_failed", reason: "expired" }),
    ]);
    await drain(fallback);
    const [row] = await snapshotRows(workspaceId);
    expect(row?.state).toBe("missing");
  });

  it("calls a provider failure that and leaves the row ready", async () => {
    const sessionId = "sess_snap_restore_fails";
    const workspaceId = `ws_${sessionId}`;
    await seedSnapshot(workspaceId, "es_kept", Date.now() - 60_000);
    const fallback = await world(sessionId, {
      controller: (operation) =>
        operation === "restoreWorkspace"
          ? Response.json(
              { kind: "error", category: "unknown", message: "down", retryable: true },
              { status: 500 },
            )
          : undefined,
    });
    const bridge = await readyBridge(fallback);
    await waitFor(() => bridge.grants("git").length === 1, "the git grant");
    const [, failed] = await eventsOfType(fallback.stub, "environment.snapshot");
    expect(failed?.payload).toMatchObject({ phase: "restore_failed", reason: "provider_failed" });
    await drain(fallback);
    const [row] = await snapshotRows(workspaceId);
    expect(row?.state).toBe("ready");
  });
});

describe("what keeps snapshots out", () => {
  it("the operator's switch restores and saves nothing", async () => {
    const sessionId = "sess_snap_off";
    await seedSnapshot(`ws_${sessionId}`, "es_off", Date.now() - 60_000);
    const off = await world(sessionId, { envOverrides: { ONCUE_ENVIRONMENT_SNAPSHOTS: "off" } });
    const bridge = await readyBridge(off);
    await waitFor(() => bridge.grants("git").length === 1, "the git grant");
    expect(bridge.grants("git")[0]).not.toHaveProperty("restoredFrom");
    expect(bridge.grants("git")[0]).not.toHaveProperty("saveSnapshot");
    expect(off.controllerCalls.map((call) => call.operation)).not.toContain("restoreWorkspace");

    bridge.send(bridge.event("environment.snapshot_ready", { runId: null, payload: {} }));
    await waitFor(() => bridge.frames("bridge.environment").length === 1, "the answer");
    expect(bridge.frames("bridge.environment")[0]).toMatchObject({ snapshot: "not_saved" });
    expect(off.controllerCalls.map((call) => call.operation)).not.toContain("snapshotWorkspace");
  });

  it("a session with no repository plans nothing", async () => {
    const plain = await sessionOnRealDriver("sess_snap_no_repo");
    const bridge = await readyBridge(plain);
    bridge.send(bridge.event("environment.snapshot_ready", { runId: null, payload: {} }));
    await waitFor(() => bridge.frames("bridge.environment").length === 1, "the answer");
    expect(bridge.frames("bridge.environment")[0]).toMatchObject({ snapshot: "not_saved" });
    expect(plain.controllerCalls.map((call) => call.operation)).not.toContain("snapshotWorkspace");
  });
});

describe("the git grant and a restore in flight", () => {
  it("holds the grant while this object runs the restore, and resends what a connected bridge is owed", async () => {
    const held = await world("sess_snap_slow_restore");
    const bridge = await readyBridge(held);
    await waitFor(() => bridge.grants("git").length === 1, "the first git grant");
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const driver = {
      restoreWorkspace: async (reference: { sessionId: string; generation: number }) => {
        await released;
        return { kind: "ok" as const, value: reference };
      },
    } as unknown as SandboxDriver;
    await runInDurableObject(held.stub, async (instance, state) => {
      const host = instance as unknown as SessionHost;
      const session = host.readSession() as SessionRow;
      state.storage.sql.exec(
        "UPDATE generation_environment SET restore_state = 'pending', snapshot_id = 'es_h', workspace_image_id = 'im-h' WHERE generation = 1",
      );
      const restore = restoreGenerationEnvironment(host, driver, session, {
        sessionId: session.id,
        generation: 1,
      });
      expect(gitGrantEnvironment(host, 1).hold).toBe(true);
      // A redelivery meanwhile sends the open git grant again, and the hold keeps it back.
      await host.dispatch({
        kind: "bridge_connected",
        now: new Date().toISOString(),
        mintedGrantIds: [crypto.randomUUID(), crypto.randomUUID()],
        newEventId: () => crypto.randomUUID(),
      });
      expect(bridge.grants("git")).toHaveLength(1);
      release();
      await restore;
      expect(gitGrantEnvironment(host, 1)).toEqual({
        hold: false,
        fields: { restoredFrom: "snapshot", saveSnapshot: true },
      });
    });
    // The restore's own redelivery sends it, now saying a tree is mounted.
    await waitFor(() => bridge.grants("git").length === 2, "the held git grant");
    expect(bridge.grants("git")[1]).toMatchObject({ restoredFrom: "snapshot" });
  });

  it("does not wait on a restore this object is not running, as after a restart", async () => {
    const plain = await sessionOnRealDriver("sess_snap_orphan");
    await runInDurableObject(plain.stub, (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO generation_environment (generation, repository_id, base_sha, restore_state, snapshot_id, workspace_image_id, image_reference, save_requested, save_state)
         VALUES (7, 1, 'abc', 'pending', 'es_x', 'im-x', 'im-test', 0, 'none')`,
      );
      expect(gitGrantEnvironment(instance as unknown as SessionHost, 7)).toEqual({
        hold: false,
        fields: {},
      });
    });
  });

  it("plans nothing when the grant carries a recovery bundle", async () => {
    const bundled = await world("sess_snap_bundle");
    await runInDurableObject(bundled.stub, async (instance, state) => {
      const host = instance as unknown as SessionHost;
      await planGenerationEnvironment(
        host,
        host.readSession() as SessionRow,
        5,
        "im-test",
        true,
        Date.now(),
      );
      expect(
        state.storage.sql
          .exec("SELECT COUNT(*) AS n FROM generation_environment WHERE generation = 5")
          .one().n,
      ).toBe(0);
    });
  });
});

describe("a save the object cannot finish", () => {
  it("fails when the workspace's Modal credential cannot be opened", async () => {
    const saved = await world("sess_snap_no_credential");
    const bridge = await readyBridge(saved);
    await env.DB.prepare("DELETE FROM modal_connection WHERE workspace_id = ?")
      .bind(saved.workspaceId)
      .run();
    bridge.send(bridge.event("environment.snapshot_ready", { runId: null, payload: {} }));
    await waitFor(() => bridge.frames("bridge.environment").length === 1, "the answer");
    expect(bridge.frames("bridge.environment")[0]).toMatchObject({ snapshot: "not_saved" });
    expect(saved.controllerCalls.map((call) => call.operation)).not.toContain("snapshotWorkspace");
    await waitFor(
      async () => (await eventsOfType(saved.stub, "environment.snapshot")).length === 2,
      "the failed save",
    );
    const [, failed] = await eventsOfType(saved.stub, "environment.snapshot");
    expect(failed?.payload).toMatchObject({ phase: "save_failed" });
  });

  it("records the snapshot even when the bridge left during the save", async () => {
    const sessionId = "sess_snap_bridge_left";
    let answer: () => void = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const saved = await world(sessionId, {
      controller: (operation) =>
        operation === "snapshotWorkspace"
          ? answered.then(() =>
              Response.json({ kind: "ok", value: { workspaceImageId: "im-ws-left" } }),
            )
          : undefined,
    });
    const bridge = await readyBridge(saved);
    bridge.send(bridge.event("environment.snapshot_ready", { runId: null, payload: {} }));
    await waitFor(
      () => saved.controllerCalls.some((call) => call.operation === "snapshotWorkspace"),
      "the save",
    );
    bridge.close();
    await waitFor(
      async () =>
        await runInDurableObject(
          saved.stub,
          (instance) =>
            (instance as unknown as SessionHost).currentBridge(
              (instance as unknown as SessionHost).readSession() as SessionRow,
            ) === null,
        ),
      "the bridge gone",
    );
    answer();
    await waitFor(
      async () =>
        (await eventsOfType(saved.stub, "environment.snapshot")).some(
          (event) => (event.payload as { phase: string }).phase === "saved",
        ),
      "the saved snapshot",
    );
    expect(bridge.frames("bridge.environment")).toEqual([]);
    await drain(saved);
    expect((await snapshotRows(saved.workspaceId))[0]?.workspace_image_id).toBe("im-ws-left");
  });
});

describe("the outbox carries snapshot facts to D1", () => {
  it("keeps a fact D1 refused, to try again", async () => {
    const kept = await sessionOnRealDriver("sess_snap_fact_refused");
    await runInDurableObject(kept.stub, async (instance, state) => {
      state.storage.sql.exec("DELETE FROM outbox");
      state.storage.sql.exec(
        `INSERT INTO outbox (id, session_id, sequence, fact_type, schema_version, payload_json, created_at, attempts)
         VALUES ('ob_fact', 'sess_snap_fact_refused', 0, ?, 1, ?, ?, 0)`,
        SNAPSHOT_FACT_TYPE,
        JSON.stringify({
          op: "insert",
          id: "es_orphan",
          workspaceId: "ws_that_does_not_exist",
          repositoryId: 1,
          sessionId: "sess_snap_fact_refused",
          generation: 1,
          imageReference: "im-test",
          headSha: "abc",
          workspaceImageId: "im-ws",
          createdAt: WORLD_TIME,
          expiresAt: WORLD_TIME,
        }),
        WORLD_TIME,
      );
      await (instance as unknown as SessionHost).drainOutboxNow();
      expect(
        state.storage.sql.exec("SELECT attempts FROM outbox WHERE id = 'ob_fact'").one().attempts,
      ).toBe(1);
    });
  });
});
