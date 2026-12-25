/**
 * Which outside connections a session may use, and what a repository
 * preselects (record 06, "Tool connections"). A connection is off in every
 * session until its owner picks it; a repository's default only fills in the
 * composer's choice, and the choice the person sends is what the session gets.
 *
 * Every id a client sends is checked here against the owner's own workspace:
 * not disconnected, and from a provider this deployment offers. One that
 * needs reconnecting may be chosen; its calls are refused until it is.
 */

import type { SessionConnectionChoice } from "@oncue/protocol";
import { isProviderEnabled, providerById } from "./catalogue";

export type ChoiceCheck =
  | { readonly ok: true; readonly choices: readonly SessionConnectionChoice[] }
  | { readonly ok: false };

/** The choices when each names a usable connection of this workspace; otherwise refused whole. */
export async function checkChoices(
  db: D1Database,
  workspaceId: string,
  enabledSetting: string | undefined,
  choices: readonly SessionConnectionChoice[],
): Promise<ChoiceCheck> {
  if (choices.length === 0) {
    return { ok: true, choices };
  }
  const placeholders = choices.map(() => "?").join(", ");
  const rows = await db
    .prepare(
      `SELECT connection_id, provider FROM tool_connection
        WHERE workspace_id = ? AND status <> 'revoked' AND connection_id IN (${placeholders})`,
    )
    .bind(workspaceId, ...choices.map((choice) => choice.connectionId))
    .all<{ connection_id: string; provider: string }>();
  const usable = new Set(
    rows.results
      .filter(
        (row) =>
          providerById(row.provider) !== null && isProviderEnabled(enabledSetting, row.provider),
      )
      .map((row) => row.connection_id),
  );
  return choices.every((choice) => usable.has(choice.connectionId))
    ? { ok: true, choices }
    : { ok: false };
}

/** A repository's preselection, oldest choice first. Disconnected ones are gone with their rows. */
export async function readRepositoryDefaults(
  db: D1Database,
  workspaceId: string,
  repositoryConnectionId: string,
): Promise<readonly SessionConnectionChoice[]> {
  const rows = await db
    .prepare(
      `SELECT d.connection_id, d.access FROM repository_tool_default d
         JOIN tool_connection c ON c.connection_id = d.connection_id
        WHERE d.workspace_id = ? AND d.repository_connection_id = ? AND c.status <> 'revoked'
        ORDER BY d.updated_at, d.connection_id`,
    )
    .bind(workspaceId, repositoryConnectionId)
    .all<{ connection_id: string; access: "read" | "read_write" }>();
  return rows.results.map((row) => ({ connectionId: row.connection_id, access: row.access }));
}

/** Replaces a repository's preselection in one batch. The caller checked the repository and the choices. */
export async function writeRepositoryDefaults(
  db: D1Database,
  workspaceId: string,
  repositoryConnectionId: string,
  choices: readonly SessionConnectionChoice[],
  nowIso: string,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        "DELETE FROM repository_tool_default WHERE workspace_id = ? AND repository_connection_id = ?",
      )
      .bind(workspaceId, repositoryConnectionId),
    ...choices.map((choice) =>
      db
        .prepare(
          `INSERT INTO repository_tool_default
             (workspace_id, repository_connection_id, connection_id, access, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(workspaceId, repositoryConnectionId, choice.connectionId, choice.access, nowIso),
    ),
  ]);
}
