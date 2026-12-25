/**
 * A usable access token for one call, refreshing it when it is close to
 * expiring. One caller refreshes at a time: it takes a 60-second lease on
 * the row with a conditional UPDATE, and every other caller re-reads the row
 * for a few seconds and uses what the refresher stored. Refresh tokens rotate
 * and replaying an old one can end the whole grant, so two refreshers must
 * never run at once.
 *
 * `invalid_grant` is final: the row becomes `reauth_required` with its tokens
 * blanked, and nothing retries. A network error or a 5xx leaves the row active.
 */

import { log } from "../log";
import { providerById } from "./catalogue";
import { resolveVendorTarget, type VendorTarget } from "./http";
import { discover, refreshGrant, revokeToken, type VendorMetadata } from "./oauth";
import {
  type ConnectionDeps,
  type ConnectionRow,
  endGrant,
  openTokens,
  readConnection,
  sealTokens,
} from "./store";

/** Refresh when less than this is left, so a call never starts on a token about to die. */
export const REFRESH_MARGIN_MS = 10 * 60 * 1000;
export const LEASE_MS = 60 * 1000;
/** How long a caller waits for another's refresh: eight reads, half a second apart. */
const WAIT_READS = 8;
const WAIT_STEP_MS = 500;

export type AccessOutcome =
  | {
      readonly kind: "ok";
      readonly accessToken: string;
      readonly target: VendorTarget;
      readonly row: ConnectionRow;
    }
  | { readonly kind: "not_found" }
  /** The grant has ended; the person reconnects. */
  | { readonly kind: "reauth_required" }
  /** The vendor could not be asked; the grant may still be good. */
  | { readonly kind: "unavailable" };

function expiresWithin(row: ConnectionRow, now: Date, ms: number): boolean {
  if (row.access_expires_at === null) {
    return false;
  }
  return Date.parse(row.access_expires_at) - now.getTime() < ms;
}

function warn(deps: ConnectionDeps, operation: string, result: string): void {
  log({
    timestamp: deps.now().toISOString(),
    severity: "warn",
    service: "web-worker",
    release: deps.release,
    environment: deps.envName,
    operation,
    result,
  });
}

async function usable(deps: ConnectionDeps, row: ConnectionRow): Promise<AccessOutcome> {
  const provider = providerById(row.provider);
  if (provider === null || row.status !== "active") {
    return row.status === "revoked" ? { kind: "not_found" } : { kind: "reauth_required" };
  }
  const tokens = await openTokens(deps.keyring, row);
  if (tokens === null || tokens.accessToken === null) {
    // A row the keyring cannot open is as good as ended; the operator sees why.
    warn(deps, "connections.open", "unopenable");
    await endGrant(deps.db, row, "reauth_required", deps.now());
    return { kind: "reauth_required" };
  }
  return {
    kind: "ok",
    accessToken: tokens.accessToken,
    target: resolveVendorTarget(provider, deps.envName, deps.doubleOrigin),
    row,
  };
}

async function takeLease(
  deps: ConnectionDeps,
  row: ConnectionRow,
  lease: string,
): Promise<boolean> {
  const now = deps.now();
  const result = await deps.db
    .prepare(
      `UPDATE tool_connection
          SET refresh_lease = ?, refresh_lease_until = ?
        WHERE connection_id = ? AND workspace_id = ? AND status = 'active' AND grant_version = ?
          AND (refresh_lease IS NULL OR refresh_lease_until <= ?)`,
    )
    .bind(
      lease,
      new Date(now.getTime() + LEASE_MS).toISOString(),
      row.connection_id,
      row.workspace_id,
      row.grant_version,
      now.toISOString(),
    )
    .run();
  return result.meta.changes === 1;
}

async function releaseLease(
  deps: ConnectionDeps,
  row: ConnectionRow,
  lease: string,
): Promise<void> {
  await deps.db
    .prepare(
      `UPDATE tool_connection SET refresh_lease = NULL, refresh_lease_until = NULL
        WHERE connection_id = ? AND refresh_lease = ?`,
    )
    .bind(row.connection_id, lease)
    .run();
}

type RefreshResult = "stored" | "ended" | "lost" | "unavailable";

async function refreshUnderLease(
  deps: ConnectionDeps,
  row: ConnectionRow,
  lease: string,
): Promise<RefreshResult> {
  // `usable` checked the provider before a lease was taken.
  const provider = providerById(row.provider) as NonNullable<ReturnType<typeof providerById>>;
  const target = resolveVendorTarget(provider, deps.envName, deps.doubleOrigin);
  const tokens = await openTokens(deps.keyring, row);
  if (tokens === null || tokens.refreshToken === null || row.client_id === null) {
    // Nothing to refresh with: the access token simply runs out.
    await endGrant(deps.db, row, "reauth_required", deps.now(), lease);
    return "ended";
  }
  const discovered = await discover(deps.fetch, target);
  if (discovered.kind !== "ok") {
    await releaseLease(deps, row, lease);
    return "unavailable";
  }
  const answer = await refreshGrant(deps.fetch, target, discovered.metadata, {
    refreshToken: tokens.refreshToken,
    clientId: row.client_id,
  });
  if (answer.kind === "unavailable") {
    await releaseLease(deps, row, lease);
    return "unavailable";
  }
  if (answer.kind !== "ok") {
    // A stale caller's `invalid_grant` matches nothing here, so it cannot wipe a newer grant.
    return (await endGrant(deps.db, row, "reauth_required", deps.now(), lease)) ? "ended" : "lost";
  }
  const now = deps.now();
  const sealed = await sealTokens(deps, row.connection_id, row.workspace_id, answer.tokens, now);
  const stored = await deps.db
    .prepare(
      `UPDATE tool_connection
          SET access_token_reference = ?, refresh_token_reference = COALESCE(?, refresh_token_reference),
              access_expires_at = ?, grant_version = grant_version + 1,
              refresh_lease = NULL, refresh_lease_until = NULL, updated_at = ?
        WHERE connection_id = ? AND workspace_id = ? AND grant_version = ?
          AND refresh_lease = ? AND status = 'active'`,
    )
    .bind(
      sealed.access,
      sealed.refresh,
      sealed.accessExpiresAt,
      now.toISOString(),
      row.connection_id,
      row.workspace_id,
      row.grant_version,
      lease,
    )
    .run();
  if (stored.meta.changes === 1) {
    return "stored";
  }
  // A disconnect or reconnect happened meanwhile; the pair just received belongs to no row.
  await revokeAll(deps, target, discovered.metadata, row.client_id, answer.tokens);
  return "lost";
}

export async function revokeAll(
  deps: ConnectionDeps,
  target: VendorTarget,
  metadata: VendorMetadata,
  clientId: string,
  tokens: { readonly accessToken: string; readonly refreshToken: string | null },
): Promise<void> {
  if (tokens.refreshToken !== null) {
    await revokeToken(deps.fetch, target, metadata, {
      token: tokens.refreshToken,
      hint: "refresh_token",
      clientId,
    });
  }
  await revokeToken(deps.fetch, target, metadata, {
    token: tokens.accessToken,
    hint: "access_token",
    clientId,
  });
}

/** Waits for another caller's refresh to land, or for its lease to lapse. */
async function awaitOtherRefresh(
  deps: ConnectionDeps,
  row: ConnectionRow,
): Promise<ConnectionRow | null> {
  for (let read = 0; read < WAIT_READS; read += 1) {
    await deps.sleep(WAIT_STEP_MS);
    const latest = await readConnection(deps.db, row.workspace_id, row.connection_id);
    if (latest === null || latest.grant_version !== row.grant_version) {
      return latest;
    }
  }
  return row;
}

/**
 * The connection's access token for one call. `force` refreshes even a token
 * that has time left, for the one retry after the vendor answered 401.
 */
export async function currentAccess(
  deps: ConnectionDeps,
  workspaceId: string,
  connectionId: string,
  force = false,
): Promise<AccessOutcome> {
  const row = await readConnection(deps.db, workspaceId, connectionId);
  if (row === null) {
    return { kind: "not_found" };
  }
  const now = deps.now();
  if (row.status !== "active" || !(force || expiresWithin(row, now, REFRESH_MARGIN_MS))) {
    return usable(deps, row);
  }
  const lease = deps.newId();
  if (await takeLease(deps, row, lease)) {
    const result = await refreshUnderLease(deps, row, lease);
    if (result === "unavailable") {
      // A token with time left still works, unless the vendor has just refused it.
      return force || expiresWithin(row, deps.now(), 0)
        ? { kind: "unavailable" }
        : usable(deps, row);
    }
    return afterChange(deps, await readConnection(deps.db, workspaceId, connectionId));
  }
  if (!force && !expiresWithin(row, now, 0)) {
    return usable(deps, row);
  }
  const latest = await awaitOtherRefresh(deps, row);
  if (latest !== null && latest.grant_version === row.grant_version) {
    return { kind: "unavailable" };
  }
  return afterChange(deps, latest);
}

function afterChange(deps: ConnectionDeps, row: ConnectionRow | null): Promise<AccessOutcome> {
  return row === null ? Promise.resolve({ kind: "not_found" }) : usable(deps, row);
}
