// Deleting environment snapshots (records 08 and 19) against the real D1:
// the scheduled sweep, a session deletion's share, and a Modal disconnect.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REAL_KEYRING_VALUE, seedModalConnection } from "../test/session-world";
import {
  type DeleteAnswer,
  DISCONNECT_DELETE_BATCHES,
  deleteWorkspaceSnapshots,
  NO_BRIDGE_SINK,
  realSnapshotDeleter,
  SNAPSHOT_DELETES_PER_RUN,
  sessionSnapshotStatements,
  sweepEnvironmentSnapshots,
} from "./snapshots";

const NOW = new Date("2026-11-21T12:00:00.000Z");
const LATER = "2026-11-28T12:00:00.000Z";
const EARLIER = "2026-11-20T12:00:00.000Z";

async function workspace(id: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(`usr_${id}`, EARLIER, EARLIER),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(id, `usr_${id}`, EARLIER, EARLIER),
  ]);
}

async function snapshot(
  id: string,
  workspaceId: string,
  state: string,
  options: { readonly expiresAt?: string; readonly sessionId?: string } = {},
): Promise<void> {
  await workspace(workspaceId);
  await env.DB.prepare(
    `INSERT INTO environment_snapshot (id, workspace_id, repository_id, kind, session_id, generation, image_reference, head_sha, workspace_image_id, created_at, expires_at, state)
     VALUES (?, ?, 7, 'repository', ?, 1, 'im-base', 'abc', ?, ?, ?, ?)`,
  )
    .bind(
      id,
      workspaceId,
      options.sessionId ?? "sess_1",
      `im-${id}`,
      EARLIER,
      options.expiresAt ?? LATER,
      state,
    )
    .run();
}

async function ids(workspaceId: string): Promise<string[]> {
  return (
    await env.DB.prepare(
      "SELECT id, state FROM environment_snapshot WHERE workspace_id = ? ORDER BY id",
    )
      .bind(workspaceId)
      .all<{ id: string; state: string }>()
  ).results.map((row) => `${row.id}:${row.state}`);
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM environment_snapshot").run();
});

describe("the scheduled sweep", () => {
  it("drops the rows Modal no longer holds without a call, and deletes the owed images with their rows", async () => {
    await snapshot("es_ready", "ws_sweep", "ready");
    await snapshot("es_expired", "ws_sweep", "ready", { expiresAt: EARLIER });
    await snapshot("es_missing", "ws_sweep", "missing");
    await snapshot("es_deleted", "ws_sweep", "deleted");
    await snapshot("es_owed", "ws_sweep", "delete_owed");
    await snapshot("es_owed_other", "ws_sweep_other", "delete_owed");
    const asked: Array<[string, readonly string[]]> = [];

    const swept = await sweepEnvironmentSnapshots(
      env.DB,
      async (workspaceId, imageIds) => {
        asked.push([workspaceId, imageIds]);
        return "deleted";
      },
      NOW,
    );

    expect(swept).toEqual({ dropped: 3, deleted: 2, failed: 0 });
    expect(asked.sort()).toEqual([
      ["ws_sweep", ["im-es_owed"]],
      ["ws_sweep_other", ["im-es_owed_other"]],
    ]);
    expect(await ids("ws_sweep")).toEqual(["es_ready:ready"]);
    expect(await ids("ws_sweep_other")).toEqual([]);
  });

  it("keeps the rows whose delete failed for the next run, and drops those of a workspace with no credential", async () => {
    await snapshot("es_fails", "ws_fails", "delete_owed");
    await snapshot("es_orphan", "ws_orphan", "delete_owed");
    const answers: Record<string, DeleteAnswer> = {
      ws_fails: "failed",
      ws_orphan: "no_credential",
    };

    const swept = await sweepEnvironmentSnapshots(
      env.DB,
      async (workspaceId) => answers[workspaceId] as DeleteAnswer,
      NOW,
    );

    expect(swept).toEqual({ dropped: 0, deleted: 0, failed: 1 });
    expect(await ids("ws_fails")).toEqual(["es_fails:delete_owed"]);
    expect(await ids("ws_orphan")).toEqual([]);
  });

  it("deletes at most one request's worth a run, so each run is bounded", async () => {
    for (let n = 0; n < SNAPSHOT_DELETES_PER_RUN + 3; n += 1) {
      await snapshot(`es_${String(n).padStart(2, "0")}`, "ws_many", "delete_owed");
    }
    const asked: number[] = [];

    await sweepEnvironmentSnapshots(
      env.DB,
      async (_workspaceId, imageIds) => {
        asked.push(imageIds.length);
        return "deleted";
      },
      NOW,
    );

    expect(asked).toEqual([SNAPSHOT_DELETES_PER_RUN]);
    expect(await ids("ws_many")).toHaveLength(3);
  });
});

describe("a session deletion's share", () => {
  it("owes a delete for the session's ready snapshots, drops its missing ones, and leaves others alone", async () => {
    await snapshot("es_mine", "ws_session", "ready", { sessionId: "sess_gone" });
    await snapshot("es_mine_missing", "ws_session", "missing", { sessionId: "sess_gone" });
    await snapshot("es_theirs", "ws_session", "ready", { sessionId: "sess_kept" });
    await snapshot("es_other_workspace", "ws_session_other", "ready", { sessionId: "sess_gone" });

    await env.DB.batch([...sessionSnapshotStatements(env.DB, "sess_gone", "ws_session")]);

    expect(await ids("ws_session")).toEqual(["es_mine:delete_owed", "es_theirs:ready"]);
    expect(await ids("ws_session_other")).toEqual(["es_other_workspace:ready"]);
  });
});

describe("a Modal disconnect", () => {
  it("deletes every image in bounded batches, then every row, and counts what it could not delete", async () => {
    const total = SNAPSHOT_DELETES_PER_RUN + 2;
    for (let n = 0; n < total; n += 1) {
      await snapshot(`es_d${String(n).padStart(2, "0")}`, "ws_disconnect", "ready");
    }
    await snapshot("es_dmissing", "ws_disconnect", "missing");
    let calls = 0;

    const result = await deleteWorkspaceSnapshots(env.DB, "ws_disconnect", async (imageIds) => {
      calls += 1;
      // The second batch fails: those images stay in the user's account.
      return imageIds.length === SNAPSHOT_DELETES_PER_RUN;
    });

    expect(calls).toBe(2);
    expect(result).toEqual({ deleted: SNAPSHOT_DELETES_PER_RUN, left: 2 });
    expect(await ids("ws_disconnect")).toEqual([]);
  });

  it("asks at most its batches, and counts the rest as left", async () => {
    const total = SNAPSHOT_DELETES_PER_RUN * DISCONNECT_DELETE_BATCHES + 1;
    await workspace("ws_huge");
    await env.DB.batch(
      Array.from({ length: total }, (_, n) =>
        env.DB.prepare(
          `INSERT INTO environment_snapshot (id, workspace_id, repository_id, kind, session_id, generation, image_reference, head_sha, workspace_image_id, created_at, expires_at, state)
           VALUES (?, 'ws_huge', 7, 'repository', 'sess_1', 1, 'im-base', 'abc', ?, ?, ?, 'ready')`,
        ).bind(`es_h${n}`, `im-h${n}`, EARLIER, LATER),
      ),
    );
    const remove = vi.fn(async () => true);

    const result = await deleteWorkspaceSnapshots(env.DB, "ws_huge", remove);

    expect(remove).toHaveBeenCalledTimes(DISCONNECT_DELETE_BATCHES);
    expect(result).toEqual({ deleted: total - 1, left: 1 });
  });
});

describe("the real deleter", () => {
  const withKeyring = { ...env, ONCUE_BROKER_KEYRING: REAL_KEYRING_VALUE } as Env;

  it("deletes through the workspace's controller with its own credential", async () => {
    await seedModalConnection("ws_real_deleter");
    // No controller is configured in tests, so the driver is the fake, which deletes.
    expect(await realSnapshotDeleter(withKeyring)("ws_real_deleter", ["im-1"])).toBe("deleted");
  });

  it("answers failed when the controller refuses the delete", async () => {
    await seedModalConnection("ws_real_refused");
    const controlled = {
      ...withKeyring,
      ONCUE_SANDBOX_CONTROLLER_ORIGIN: "https://oncue--controller.modal.run",
      ONCUE_SANDBOX_CONTROLLER_TOKEN: "controller-token",
    } as Env;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json(
        { kind: "error", category: "unknown", message: "no", retryable: true },
        { status: 500 },
      )) as unknown as typeof fetch;
    try {
      expect(await realSnapshotDeleter(controlled)("ws_real_refused", ["im-1"])).toBe("failed");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("answers no_credential for a workspace that disconnected, and failed when the credential cannot be opened", async () => {
    await workspace("ws_real_none");
    expect(await realSnapshotDeleter(withKeyring)("ws_real_none", ["im-1"])).toBe("no_credential");

    await seedModalConnection("ws_real_unusable");
    await env.DB.prepare(
      "UPDATE modal_connection SET token_id_reference = 'not-a-sealed-value' WHERE workspace_id = 'ws_real_unusable'",
    ).run();
    expect(await realSnapshotDeleter(withKeyring)("ws_real_unusable", ["im-1"])).toBe("failed");
  });

  it("opens no bridge", () => {
    expect(NO_BRIDGE_SINK.openBridgeSocket()).toBeUndefined();
  });

  it("answers failed when the deployment has no keyring", async () => {
    const noKeyring = { ...env, ONCUE_BROKER_KEYRING: "" } as Env;
    expect(await realSnapshotDeleter(noKeyring)("ws_any", ["im-1"])).toBe("failed");
  });
});
