// Record 08's environment snapshots. A repository's tree, saved after a setup
// that succeeded and scanned clean, is restored for a later session on the
// same image beside its fresh clone, so setup finds the dependencies in place.
//
// The Git commit the grant names is always the tree: the bridge clones it
// fresh and copies only files the clone ignores from the restored tree, so a
// snapshot is a cache that can be wrong only by being slow. This module is
// the one caller of `snapshotWorkspace` outside the drivers (the
// actor-boundary check holds that), and asks only after the bridge reported
// `environment.snapshot_ready`, which it sends only after the scan was clean.

import { buildEnvironmentFrame } from "@oncue/bridge";
import { buildEvent, type PayloadOf, type ProtocolEvent } from "@oncue/protocol";
import type { DriverOutcome, SandboxDriver, SandboxReference } from "../../sandbox/driver";
import type { AttachmentFact } from "../lifecycle";
import type { SessionHost } from "./host";
import { readDurableHeadSha } from "./store-git";
import { readAttachment } from "./store-lifecycle";
import { readNextSessionSequence } from "./store-session";
import type { SessionRow } from "./types";

/** How long Modal keeps a repository snapshot (seven days). */
export const SNAPSHOT_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Past this age a snapshot is not restored: the session clones fresh and
 * saves a new one, so no snapshot is ever made from a restored tree and none
 * depends on another's expiry.
 */
export const SNAPSHOT_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

/** A snapshot this close to its expiry is not restored: the mount could miss it. */
export const SNAPSHOT_EXPIRY_MARGIN_MS = 60 * 60 * 1000;

/** The operator's kill switch: `off` restores and saves nothing. */
export function snapshotsEnabled(env: Env): boolean {
  return (
    (env as { readonly ONCUE_ENVIRONMENT_SNAPSHOTS?: string | undefined })
      .ONCUE_ENVIRONMENT_SNAPSHOTS !== "off"
  );
}

type RestoreState = "none" | "pending" | "restored" | "failed";

/**
 * The generation whose restore this object is running now, by object. Memory
 * only: an object that restarts mid-restore forgets it, and its git grant then
 * goes out as a plain clone rather than waiting for a restore nobody drives.
 */
const restoring = new WeakMap<DurableObjectState, number>();
type SaveState = "none" | "saving" | "saved" | "failed";

interface GenerationEnvironment {
  readonly repositoryId: number;
  readonly baseSha: string;
  readonly restoreState: RestoreState;
  readonly snapshotId: string | null;
  readonly workspaceImageId: string | null;
  readonly imageReference: string;
  readonly saveRequested: boolean;
  readonly saveState: SaveState;
}

function readGenerationEnvironment(
  sql: SqlStorage,
  generation: number,
): GenerationEnvironment | null {
  const row = sql
    .exec<{
      repository_id: number;
      base_sha: string;
      restore_state: string;
      snapshot_id: string | null;
      workspace_image_id: string | null;
      image_reference: string;
      save_requested: number;
      save_state: string;
    }>(
      "SELECT repository_id, base_sha, restore_state, snapshot_id, workspace_image_id, image_reference, save_requested, save_state FROM generation_environment WHERE generation = ?",
      generation,
    )
    .toArray()[0];
  if (row === undefined) {
    return null;
  }
  // The columns are CHECK-constrained to these values.
  return {
    repositoryId: row.repository_id,
    baseSha: row.base_sha,
    restoreState: row.restore_state as RestoreState,
    snapshotId: row.snapshot_id,
    workspaceImageId: row.workspace_image_id,
    imageReference: row.image_reference,
    saveRequested: row.save_requested === 1,
    saveState: row.save_state as SaveState,
  };
}

function readRepositoryId(sql: SqlStorage): { repositoryId: number; baseSha: string } | null {
  const row = sql
    .exec<{ repository_id: number; base_sha: string }>(
      "SELECT repository_id, base_sha FROM session_repository LIMIT 1",
    )
    .toArray()[0];
  return row === undefined ? null : { repositoryId: row.repository_id, baseSha: row.base_sha };
}

/** A D1 change carried by the session's outbox, so it lands even if D1 is down now. */
export type SnapshotFact =
  | {
      readonly op: "insert";
      readonly id: string;
      readonly workspaceId: string;
      readonly repositoryId: number;
      readonly sessionId: string;
      readonly generation: number;
      readonly imageReference: string;
      readonly headSha: string;
      readonly workspaceImageId: string;
      readonly createdAt: string;
      readonly expiresAt: string;
    }
  | {
      readonly op: "mark";
      readonly id: string;
      readonly state: "missing" | "used";
      readonly at: string;
    };

export const SNAPSHOT_FACT_TYPE = "environment_snapshot.fact";

function enqueueSnapshotFact(host: SessionHost, session: SessionRow, fact: SnapshotFact): void {
  host.objectCtx.storage.sql.exec(
    `INSERT INTO outbox (id, session_id, sequence, fact_type, schema_version, payload_json, created_at, attempts)
       VALUES (?,?,?,?,?,?,?,0)`,
    crypto.randomUUID(),
    session.id,
    readNextSessionSequence(host.objectCtx.storage.sql) - 1,
    SNAPSHOT_FACT_TYPE,
    1,
    JSON.stringify(fact),
    new Date().toISOString(),
  );
}

/**
 * Applies one outbox fact to D1. A new snapshot supersedes every other ready
 * one for the same repository and image, which the sweep then deletes; each
 * statement is idempotent, so a retried drain converges.
 */
export async function applySnapshotFact(db: D1Database, payloadJson: string): Promise<boolean> {
  const fact = JSON.parse(payloadJson) as SnapshotFact;
  if (fact.op === "mark") {
    await (fact.state === "missing"
      ? db
          .prepare(
            "UPDATE environment_snapshot SET state = 'missing' WHERE id = ? AND state = 'ready'",
          )
          .bind(fact.id)
      : db
          .prepare("UPDATE environment_snapshot SET last_used_at = ? WHERE id = ?")
          .bind(fact.at, fact.id)
    ).run();
    return true;
  }
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO environment_snapshot
           (id, workspace_id, repository_id, kind, session_id, generation, image_reference, head_sha, workspace_image_id, created_at, expires_at, state)
         VALUES (?, ?, ?, 'repository', ?, ?, ?, ?, ?, ?, ?, 'ready')`,
      )
      .bind(
        fact.id,
        fact.workspaceId,
        fact.repositoryId,
        fact.sessionId,
        fact.generation,
        fact.imageReference,
        fact.headSha,
        fact.workspaceImageId,
        fact.createdAt,
        fact.expiresAt,
      ),
    db
      .prepare(
        `UPDATE environment_snapshot SET state = 'delete_owed'
          WHERE workspace_id = ? AND repository_id = ? AND image_reference = ? AND state = 'ready' AND id != ?`,
      )
      .bind(fact.workspaceId, fact.repositoryId, fact.imageReference, fact.id),
  ]);
  return true;
}

/**
 * After the image is prepared and before the sandbox is created: one indexed
 * D1 read picks the newest ready snapshot of this repository on this image.
 * A recent one is restored; with none, or only an old one, this generation
 * saves a new one after setup. A grant that carries a recovery bundle never
 * restores, so the bundle applies to a plain clone.
 */
export async function planGenerationEnvironment(
  host: SessionHost,
  session: SessionRow,
  generation: number,
  imageReference: string,
  restoreBundle: boolean,
  nowMs: number,
): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const repository = readRepositoryId(sql);
  if (repository === null || !snapshotsEnabled(host.objectEnv) || restoreBundle) {
    return;
  }
  const found = await host.objectEnv.DB.prepare(
    `SELECT id, workspace_image_id, created_at FROM environment_snapshot
      WHERE workspace_id = ? AND repository_id = ? AND image_reference = ? AND state = 'ready'
        AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(
      session.workspaceId,
      repository.repositoryId,
      imageReference,
      new Date(nowMs + SNAPSHOT_EXPIRY_MARGIN_MS).toISOString(),
    )
    .first<{ id: string; workspace_image_id: string; created_at: string }>();
  const recent = found !== null && Date.parse(found.created_at) > nowMs - SNAPSHOT_REFRESH_AFTER_MS;
  sql.exec(
    `INSERT OR REPLACE INTO generation_environment
       (generation, repository_id, base_sha, restore_state, snapshot_id, workspace_image_id, image_reference, save_requested, save_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'none')`,
    generation,
    repository.repositoryId,
    repository.baseSha,
    recent ? "pending" : "none",
    recent ? found.id : null,
    recent ? found.workspace_image_id : null,
    imageReference,
    recent ? 0 : 1,
  );
}

function snapshotEvent(
  session: SessionRow,
  generation: number,
  payload: PayloadOf<"environment.snapshot">,
): ProtocolEvent {
  return buildEvent("environment.snapshot", {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    sandboxGeneration: generation,
    runtimeSequence: null,
    occurredAt: new Date().toISOString(),
    payload,
  });
}

/**
 * After create, before the clone: mounts the planned snapshot beside the
 * work tree. The git grant waits while this runs (`gitGrantEnvironment`); a
 * snapshot that is gone, or a provider that fails, leaves a fresh clone that
 * saves a new one. A generation stopped meanwhile only gains rows nothing
 * reads again.
 */
export async function restoreGenerationEnvironment(
  host: SessionHost,
  driver: SandboxDriver,
  session: SessionRow,
  reference: SandboxReference,
): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const planned = readGenerationEnvironment(sql, reference.generation);
  if (planned?.restoreState !== "pending") {
    return;
  }
  // A pending row always names its snapshot (`planGenerationEnvironment`).
  const snapshotId = planned.snapshotId as string;
  restoring.set(host.objectCtx, reference.generation);
  host.commitControlEvents(
    session,
    [
      snapshotEvent(session, reference.generation, {
        phase: "restoring",
        reason: null,
        durationMs: null,
      }),
    ],
    new Date().toISOString(),
    () => {},
  );
  const began = Date.now();
  let restored: DriverOutcome<SandboxReference>;
  try {
    restored = await driver.restoreWorkspace(reference, planned.workspaceImageId as string);
  } finally {
    restoring.delete(host.objectCtx);
  }
  const at = new Date().toISOString();
  const expired = restored.kind === "error" && restored.category === "not_found";
  host.commitControlEvents(
    session,
    restored.kind === "ok"
      ? []
      : [
          snapshotEvent(session, reference.generation, {
            phase: "restore_failed",
            reason: expired ? "expired" : "provider_failed",
            durationMs: Date.now() - began,
          }),
        ],
    at,
    () => {
      if (restored.kind === "ok") {
        sql.exec(
          "UPDATE generation_environment SET restore_state = 'restored' WHERE generation = ?",
          reference.generation,
        );
        enqueueSnapshotFact(host, session, { op: "mark", id: snapshotId, state: "used", at });
        return;
      }
      // This generation clones fresh, so it saves the next session's.
      sql.exec(
        "UPDATE generation_environment SET restore_state = 'failed', save_requested = 1 WHERE generation = ?",
        reference.generation,
      );
      if (expired) {
        enqueueSnapshotFact(host, session, { op: "mark", id: snapshotId, state: "missing", at });
      }
    },
  );
  // A bridge that connected during the restore is owed its held git grant.
  if (host.currentBridge(session) !== null) {
    await host.dispatch({
      kind: "bridge_connected",
      now: at,
      mintedGrantIds: [crypto.randomUUID(), crypto.randomUUID()],
      newEventId: crypto.randomUUID.bind(crypto),
    });
  }
}

/**
 * What the git grant says about snapshots for this generation, and whether
 * it waits: it is not sent while the restore runs, since the bridge must know
 * whether a tree is mounted before it clones. Indexed by generation.
 */
export function gitGrantEnvironment(
  host: SessionHost,
  generation: number,
): {
  readonly hold: boolean;
  readonly fields: { readonly restoredFrom?: "snapshot"; readonly saveSnapshot?: boolean };
} {
  const planned = readGenerationEnvironment(host.objectCtx.storage.sql, generation);
  return {
    hold: planned?.restoreState === "pending" && restoring.get(host.objectCtx) === generation,
    fields: {
      ...(planned?.restoreState === "restored" ? { restoredFrom: "snapshot" as const } : {}),
      ...(planned?.saveRequested === true ? { saveSnapshot: true } : {}),
    },
  };
}

/**
 * `environment.snapshot_ready`: setup succeeded and scanned clean, and the
 * bridge holds the agent. Saves the work tree, records it through the outbox,
 * and lets the bridge go on whatever happened. A report this generation was
 * not asked for, or a second one, saves nothing.
 */
export async function saveGenerationEnvironment(
  host: SessionHost,
  session: SessionRow,
  generation: number,
): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const planned = readGenerationEnvironment(sql, generation);
  const saved =
    planned?.saveRequested === true && planned.saveState === "none"
      ? await saveTree(host, session, generation, planned)
      : false;
  // Asked again after the save's awaits: the bridge may have gone meanwhile.
  host
    .currentBridge(session)
    ?.ws.send(
      JSON.stringify(
        buildEnvironmentFrame({ sessionId: session.id, generation }, saved ? "saved" : "not_saved"),
      ),
    );
}

async function saveTree(
  host: SessionHost,
  session: SessionRow,
  generation: number,
  planned: GenerationEnvironment,
): Promise<boolean> {
  const sql = host.objectCtx.storage.sql;
  const markSave = (state: SaveState) => () => {
    sql.exec(
      "UPDATE generation_environment SET save_state = ? WHERE generation = ?",
      state,
      generation,
    );
  };
  host.commitControlEvents(
    session,
    [snapshotEvent(session, generation, { phase: "saving", reason: null, durationMs: null })],
    new Date().toISOString(),
    markSave("saving"),
  );
  const driver = host.driverForGeneration(
    readAttachment(sql, generation) as AttachmentFact,
    await host.openCredential(session),
  );
  const began = Date.now();
  const saved =
    driver === null
      ? null
      : await driver.snapshotWorkspace({ sessionId: session.id, generation }, SNAPSHOT_TTL_SECONDS);
  const at = new Date().toISOString();
  const durationMs = Date.now() - began;
  if (saved?.kind !== "ok") {
    host.commitControlEvents(
      session,
      [
        snapshotEvent(session, generation, {
          phase: "save_failed",
          reason: "provider_failed",
          durationMs,
        }),
      ],
      at,
      markSave("failed"),
    );
    return false;
  }
  const workspaceImageId = saved.value.workspaceImageId;
  host.commitControlEvents(
    session,
    [snapshotEvent(session, generation, { phase: "saved", reason: null, durationMs })],
    at,
    () => {
      markSave("saved")();
      enqueueSnapshotFact(host, session, {
        op: "insert",
        id: `es_${crypto.randomUUID()}`,
        workspaceId: session.workspaceId,
        repositoryId: planned.repositoryId,
        sessionId: session.id,
        generation,
        imageReference: planned.imageReference,
        headSha: readDurableHeadSha(sql, planned.baseSha),
        workspaceImageId,
        createdAt: at,
        // Made from a fresh clone, never a restored tree, so its own lifetime is its whole one.
        expiresAt: new Date(began + SNAPSHOT_TTL_SECONDS * 1000).toISOString(),
      });
    },
  );
  return true;
}
