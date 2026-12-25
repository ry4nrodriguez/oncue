// Every read and write of migration 0028's table. Each statement names the
// caller's workspace, so a row is only ever its own workspace's.

import { atMostOne } from "../sql";
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  readStoredSidebarPreferences,
  type SidebarPreferences,
} from "./preferences";

/** A workspace that never saved any reads as the defaults. */
export async function readSidebarPreferences(
  db: D1Database,
  workspaceId: string,
): Promise<SidebarPreferences> {
  const found = await atMostOne<{ readonly preferences: unknown }>(
    db
      .prepare("SELECT preferences FROM sidebar_preferences WHERE workspace_id = ?")
      .bind(workspaceId),
  );
  return found.kind === "absent"
    ? DEFAULT_SIDEBAR_PREFERENCES
    : readStoredSidebarPreferences(found.row.preferences);
}

/** Replaces the workspace's row whole. `preferences` is already normalised. */
export async function writeSidebarPreferences(
  db: D1Database,
  workspaceId: string,
  preferences: SidebarPreferences,
  now: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sidebar_preferences (workspace_id, preferences, updated_at)
         VALUES (?,?,?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         preferences = excluded.preferences, updated_at = excluded.updated_at`,
    )
    .bind(workspaceId, JSON.stringify(preferences), now)
    .run();
}
