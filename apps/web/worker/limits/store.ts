// A workspace's limits in D1 (records 06 and 09, migration 0034). Every
// statement names the workspace from a verified actor or the session's own
// row, so another workspace's row reads as absent. A workspace with no row
// has the defaults in code.

import { DEFAULT_SPEND_LIMITS, isValidSpendLimits, type SpendLimits } from "../session/spend";

export interface WorkspaceLimits {
  readonly spend: SpendLimits;
}

export const DEFAULT_WORKSPACE_LIMITS: WorkspaceLimits = { spend: DEFAULT_SPEND_LIMITS };

/** One row by primary key. A row the CHECKs should have refused reads as the defaults. */
export async function readWorkspaceLimits(
  db: D1Database,
  workspaceId: string,
): Promise<WorkspaceLimits> {
  const row = await db
    .prepare(
      "SELECT spend_warn_cents, spend_pause_cents FROM workspace_limits WHERE workspace_id = ?",
    )
    .bind(workspaceId)
    .first<{ spend_warn_cents: unknown; spend_pause_cents: unknown }>();
  if (row === null) {
    return DEFAULT_WORKSPACE_LIMITS;
  }
  const spend = { warnCents: row.spend_warn_cents, pauseCents: row.spend_pause_cents };
  return typeof spend.warnCents === "number" &&
    typeof spend.pauseCents === "number" &&
    isValidSpendLimits(spend as SpendLimits)
    ? { spend: spend as SpendLimits }
    : DEFAULT_WORKSPACE_LIMITS;
}

/**
 * Replaces the workspace's amounts. The caller has checked them with
 * `isValidSpendLimits`. Of two writes that land out of order, the later stamp wins.
 */
export async function writeWorkspaceSpendLimits(
  db: D1Database,
  workspaceId: string,
  spend: SpendLimits,
  now: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO workspace_limits (workspace_id, spend_warn_cents, spend_pause_cents, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET
         spend_warn_cents = excluded.spend_warn_cents,
         spend_pause_cents = excluded.spend_pause_cents,
         updated_at = excluded.updated_at
       WHERE workspace_limits.updated_at <= excluded.updated_at`,
    )
    .bind(workspaceId, spend.warnCents, spend.pauseCents, now)
    .run();
}
