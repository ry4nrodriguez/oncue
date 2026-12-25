// Deleting environment snapshots (records 08 and 19). A snapshot is an image
// of a repository's work tree after setup, held in the workspace's own Modal
// account, with an `environment_snapshot` row naming it. Three things end one:
//
//   superseded or its session deleted   the row is `delete_owed`; the
//                                       scheduled run deletes the image with
//                                       the workspace's own credential, then
//                                       the row
//   expired or found missing            Modal has already dropped the image,
//                                       so the row goes without a call
//   the workspace disconnects Modal     every image is deleted with the
//                                       credential being withdrawn, before it
//                                       goes, and every row with it
//
// Each step is safe to repeat: a delete of an image already gone counts as
// done, and a row is removed only after its image's delete answered.

import type { ModalCredential } from "../modal/client";
import { openModalCredential } from "../modal/connections";
import { cachedCredentialKeyring } from "../routes/credential-keyring";
import { selectSandboxDriver } from "../sandbox/select";

/** As many images as the controller deletes in one request (`MAX_SNAPSHOT_DELETES`). */
export const SNAPSHOT_DELETES_PER_RUN = 20;

/** How many requests a disconnect makes, so it is bounded; Modal drops the rest at expiry. */
export const DISCONNECT_DELETE_BATCHES = 5;

/** What became of one workspace's deletes. */
export type DeleteAnswer = "deleted" | "failed" | "no_credential";

/** Deletes images in a workspace's Modal account; the scheduled run's seam. */
export type SnapshotDeleter = (
  workspaceId: string,
  imageIds: readonly string[],
) => Promise<DeleteAnswer>;

/** A delete opens no bridge; the fake driver's sink is never called from here. */
export const NO_BRIDGE_SINK = { openBridgeSocket(): void {} };

/** Deletes with a credential already in hand, through the workspace's controller. */
export async function deleteWithCredential(
  env: Env,
  credential: ModalCredential,
  imageIds: readonly string[],
): Promise<boolean> {
  const { driver } = selectSandboxDriver(
    env,
    env.ONCUE_ENV,
    { failures: {}, sink: NO_BRIDGE_SINK },
    fetch.bind(globalThis),
    credential,
  );
  return (await driver.deleteSnapshots(imageIds)).kind === "ok";
}

/** The real deleter: opens the workspace's credential for this one call and keeps nothing. */
export function realSnapshotDeleter(env: Env): SnapshotDeleter {
  return async (workspaceId, imageIds) => {
    const keyring = await cachedCredentialKeyring(env.ONCUE_BROKER_KEYRING);
    if (keyring.kind !== "ok") {
      return "failed";
    }
    const opened = await openModalCredential(env.DB, keyring.keyring, workspaceId);
    if (opened.kind === "absent") {
      return "no_credential";
    }
    if (opened.kind !== "opened") {
      return "failed";
    }
    return (await deleteWithCredential(env, opened.credential, imageIds)) ? "deleted" : "failed";
  };
}

export interface SnapshotSweep {
  /** Rows removed without a call: expired, or found missing. */
  readonly dropped: number;
  /** Images deleted, and their rows with them. */
  readonly deleted: number;
  /** Images whose delete failed; their rows wait for the next run. */
  readonly failed: number;
}

/**
 * The scheduled run's share: drops the rows Modal no longer holds, then
 * deletes at most `SNAPSHOT_DELETES_PER_RUN` owed images, oldest first, one
 * request per workspace. A workspace with no credential left cannot be asked,
 * and its images expire in its own account, so its rows go too.
 */
export async function sweepEnvironmentSnapshots(
  db: D1Database,
  deleter: SnapshotDeleter,
  now: Date,
): Promise<SnapshotSweep> {
  const dropped = await db
    .prepare(
      `DELETE FROM environment_snapshot
        WHERE state = 'missing' OR state = 'deleted' OR expires_at <= ?`,
    )
    .bind(now.toISOString())
    .run();
  const owed = await db
    .prepare(
      `SELECT id, workspace_id, workspace_image_id FROM environment_snapshot
        WHERE state = 'delete_owed' ORDER BY expires_at LIMIT ?`,
    )
    .bind(SNAPSHOT_DELETES_PER_RUN)
    .all<{ id: string; workspace_id: string; workspace_image_id: string }>();
  const byWorkspace = new Map<string, Array<{ id: string; image: string }>>();
  for (const row of owed.results) {
    const rows = byWorkspace.get(row.workspace_id) ?? [];
    rows.push({ id: row.id, image: row.workspace_image_id });
    byWorkspace.set(row.workspace_id, rows);
  }
  let deleted = 0;
  let failed = 0;
  for (const [workspaceId, rows] of byWorkspace) {
    const answer = await deleter(
      workspaceId,
      rows.map((row) => row.image),
    );
    if (answer === "failed") {
      failed += rows.length;
      continue;
    }
    await db.batch(
      rows.map((row) => db.prepare("DELETE FROM environment_snapshot WHERE id = ?").bind(row.id)),
    );
    deleted += answer === "deleted" ? rows.length : 0;
  }
  return { dropped: dropped.meta.changes, deleted, failed };
}

/**
 * Session deletion's share (record 19, the D1 step): the session's snapshots
 * are owed a delete, and one Modal no longer holds goes now. The images go on
 * the next scheduled run, which this job's own run is.
 */
export function sessionSnapshotStatements(
  db: D1Database,
  sessionId: string,
  workspaceId: string,
): readonly D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE environment_snapshot SET state = 'delete_owed'
          WHERE session_id = ? AND workspace_id = ? AND state = 'ready'`,
      )
      .bind(sessionId, workspaceId),
    db
      .prepare(
        "DELETE FROM environment_snapshot WHERE session_id = ? AND workspace_id = ? AND state = 'missing'",
      )
      .bind(sessionId, workspaceId),
  ];
}

/**
 * Before a workspace's Modal credential is withdrawn: deletes every image its
 * rows name with that credential, at most `DISCONNECT_DELETE_BATCHES`
 * requests, and then every row, whatever the answers. An image whose delete
 * failed stays in the user's own account until Modal drops it at expiry,
 * which the answer counts so the caller can say so.
 */
export async function deleteWorkspaceSnapshots(
  db: D1Database,
  workspaceId: string,
  remove: (imageIds: readonly string[]) => Promise<boolean>,
): Promise<{ readonly deleted: number; readonly left: number }> {
  const live = "workspace_id = ? AND state IN ('ready', 'delete_owed')";
  const total = (await db
    .prepare(`SELECT COUNT(*) AS n FROM environment_snapshot WHERE ${live}`)
    .bind(workspaceId)
    .first<{ n: number }>()) as { n: number };
  const rows = await db
    .prepare(`SELECT workspace_image_id FROM environment_snapshot WHERE ${live} LIMIT ?`)
    .bind(workspaceId, SNAPSHOT_DELETES_PER_RUN * DISCONNECT_DELETE_BATCHES)
    .all<{ workspace_image_id: string }>();
  const images = rows.results.map((row) => row.workspace_image_id);
  let deleted = 0;
  for (let start = 0; start < images.length; start += SNAPSHOT_DELETES_PER_RUN) {
    const batch = images.slice(start, start + SNAPSHOT_DELETES_PER_RUN);
    if (await remove(batch)) {
      deleted += batch.length;
    }
  }
  await db
    .prepare("DELETE FROM environment_snapshot WHERE workspace_id = ?")
    .bind(workspaceId)
    .run();
  return { deleted, left: total.n - deleted };
}
