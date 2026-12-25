/**
 * The `tool_connection` rows: what Settings shows, and every write of a
 * grant. A row's tokens are sealed under its own id and workspace, and every
 * write that replaces or blanks them matches the `grant_version` it read, so
 * a late writer cannot overwrite a newer grant or wipe a good one. Summaries
 * carry no token, reference, or vendor text beyond the account's name.
 */

import type { Keyring } from "../broker/envelope";
import { openCredential, sealCredential } from "../broker/envelope";
import { atMostOne } from "../sql";
import { providerById } from "./catalogue";
import { grantContext } from "./envelope-context";
import type { FetchLike } from "./http";
import type { OutsideAccount, TokenSet } from "./oauth";

export interface ConnectionDeps {
  readonly db: D1Database;
  readonly keyring: Keyring<"credential">;
  readonly fetch: FetchLike;
  readonly now: () => Date;
  readonly newId: () => string;
  /** `ONCUE_ENV`, and the double's origin, which only a local stack honours. */
  readonly envName: string;
  /** `ONCUE_RELEASE`, for log lines. */
  readonly release: string;
  readonly doubleOrigin: string | undefined;
  readonly sleep: (ms: number) => Promise<void>;
}

export type ConnectionStatus = "active" | "reauth_required" | "revoked";

export interface ConnectionRow {
  readonly connection_id: string;
  readonly workspace_id: string;
  readonly provider: string;
  readonly status: ConnectionStatus;
  readonly grant_version: number;
  readonly refresh_lease: string | null;
  readonly refresh_lease_until: string | null;
  readonly issuer: string | null;
  readonly client_id: string | null;
  readonly access_token_reference: string | null;
  readonly refresh_token_reference: string | null;
  readonly access_expires_at: string | null;
  readonly authorized_at: string | null;
  readonly grant_expires_at: string | null;
  readonly outside_workspace_id: string | null;
  readonly outside_workspace_name: string | null;
  readonly outside_user_id: string | null;
  readonly created_at: string;
}

const COLUMNS = `connection_id, workspace_id, provider, status, grant_version, refresh_lease,
  refresh_lease_until, issuer, client_id, access_token_reference, refresh_token_reference,
  access_expires_at, authorized_at, grant_expires_at, outside_workspace_id,
  outside_workspace_name, outside_user_id, created_at`;

export async function readConnection(
  db: D1Database,
  workspaceId: string,
  connectionId: string,
): Promise<ConnectionRow | null> {
  const found = await atMostOne<ConnectionRow>(
    db
      .prepare(
        `SELECT ${COLUMNS} FROM tool_connection WHERE connection_id = ? AND workspace_id = ?`,
      )
      .bind(connectionId, workspaceId),
  );
  return found.kind === "found" ? found.row : null;
}

/** What Settings shows for one connection. No token or reference. */
export interface ConnectionSummary {
  readonly connectionId: string;
  readonly provider: string;
  readonly status: "active" | "reauth_required";
  /** False when the deployment has turned this provider off since. */
  readonly available: boolean;
  readonly outsideWorkspaceName: string | null;
  readonly connectedAt: string | null;
  /** The latest the vendor keeps the grant, when the vendor has such a limit. */
  readonly reconnectBy: string | null;
}

function summaryOf(row: ConnectionRow, enabled: (id: string) => boolean): ConnectionSummary {
  return {
    connectionId: row.connection_id,
    provider: row.provider,
    status: row.status === "active" ? "active" : "reauth_required",
    available: enabled(row.provider) && providerById(row.provider) !== null,
    outsideWorkspaceName: row.outside_workspace_name,
    connectedAt: row.authorized_at,
    reconnectBy: row.grant_expires_at,
  };
}

/** The workspace's connections that are not disconnected, oldest first. */
export async function listConnections(
  db: D1Database,
  workspaceId: string,
  enabled: (id: string) => boolean,
): Promise<readonly ConnectionSummary[]> {
  const result = await db
    .prepare(
      `SELECT ${COLUMNS} FROM tool_connection
        WHERE workspace_id = ? AND status IN ('active', 'reauth_required')
        ORDER BY created_at, connection_id`,
    )
    .bind(workspaceId)
    .all<ConnectionRow>();
  return result.results.map((row) => summaryOf(row, enabled));
}

export async function connectionSummary(
  db: D1Database,
  workspaceId: string,
  connectionId: string,
  enabled: (id: string) => boolean,
): Promise<ConnectionSummary | null> {
  const row = await readConnection(db, workspaceId, connectionId);
  return row === null || row.status === "revoked" ? null : summaryOf(row, enabled);
}

export interface OpenedTokens {
  readonly accessToken: string | null;
  readonly refreshToken: string | null;
}

/**
 * Both tokens in memory for one operation, or null when a sealed value is
 * present and will not open (a lost keyring version or a moved row).
 */
export async function openTokens(
  keyring: Keyring<"credential">,
  row: ConnectionRow,
): Promise<OpenedTokens | null> {
  const open = async (
    reference: string | null,
    kind: "access_token" | "refresh_token",
  ): Promise<string | null | "failed"> => {
    if (reference === null) {
      return null;
    }
    const opened = await openCredential(
      keyring,
      grantContext(row.connection_id, row.workspace_id, kind),
      reference,
    );
    return opened.kind === "ok" ? opened.plaintext : "failed";
  };
  const accessToken = await open(row.access_token_reference, "access_token");
  const refreshToken = await open(row.refresh_token_reference, "refresh_token");
  if (accessToken === "failed" || refreshToken === "failed") {
    return null;
  }
  return { accessToken, refreshToken };
}

export interface SealedTokens {
  readonly access: string;
  readonly refresh: string | null;
  readonly accessExpiresAt: string | null;
}

export async function sealTokens(
  deps: Pick<ConnectionDeps, "keyring">,
  connectionId: string,
  workspaceId: string,
  tokens: TokenSet,
  now: Date,
): Promise<SealedTokens> {
  return {
    access: await sealCredential(
      deps.keyring,
      grantContext(connectionId, workspaceId, "access_token"),
      tokens.accessToken,
    ),
    refresh:
      tokens.refreshToken === null
        ? null
        : await sealCredential(
            deps.keyring,
            grantContext(connectionId, workspaceId, "refresh_token"),
            tokens.refreshToken,
          ),
    accessExpiresAt:
      tokens.expiresIn === null
        ? null
        : new Date(now.getTime() + tokens.expiresIn * 1000).toISOString(),
  };
}

export interface NewConnection {
  readonly connectionId: string;
  readonly workspaceId: string;
  readonly provider: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly sealed: SealedTokens;
  readonly account: OutsideAccount;
  readonly authorizedAt: string;
  readonly grantExpiresAt: string | null;
}

/**
 * A new row. False when the partial unique index refused it: the same
 * outside account was connected by another sign-in a moment ago.
 */
export async function insertConnection(db: D1Database, row: NewConnection): Promise<boolean> {
  try {
    await db
      .prepare(
        `INSERT INTO tool_connection (
           connection_id, workspace_id, provider, auth_kind, status, grant_version,
           issuer, client_id, access_token_reference, refresh_token_reference,
           access_expires_at, authorized_at, grant_expires_at, outside_workspace_id,
           outside_workspace_name, outside_user_id, created_at, updated_at)
         VALUES (?, ?, ?, 'oauth', 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.connectionId,
        row.workspaceId,
        row.provider,
        row.issuer,
        row.clientId,
        row.sealed.access,
        row.sealed.refresh,
        row.sealed.accessExpiresAt,
        row.authorizedAt,
        row.grantExpiresAt,
        row.account.workspaceId,
        row.account.workspaceName,
        row.account.userId,
        row.authorizedAt,
        row.authorizedAt,
      )
      .run();
    return true;
  } catch (error) {
    if (String(error).includes("UNIQUE")) {
      return false;
    }
    throw error;
  }
}

/** A reconnect to the same account: new tokens in the old row, if no one changed it since. */
export async function replaceGrant(
  db: D1Database,
  row: ConnectionRow,
  replacement: Omit<NewConnection, "connectionId" | "workspaceId" | "provider">,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE tool_connection
          SET status = 'active', grant_version = grant_version + 1,
              refresh_lease = NULL, refresh_lease_until = NULL,
              issuer = ?, client_id = ?, access_token_reference = ?, refresh_token_reference = ?,
              access_expires_at = ?, authorized_at = ?, grant_expires_at = ?,
              outside_workspace_name = COALESCE(?, outside_workspace_name), updated_at = ?
        WHERE connection_id = ? AND workspace_id = ? AND grant_version = ? AND status <> 'revoked'`,
    )
    .bind(
      replacement.issuer,
      replacement.clientId,
      replacement.sealed.access,
      replacement.sealed.refresh,
      replacement.sealed.accessExpiresAt,
      replacement.authorizedAt,
      replacement.grantExpiresAt,
      replacement.account.workspaceName,
      replacement.authorizedAt,
      row.connection_id,
      row.workspace_id,
      row.grant_version,
    )
    .run();
  return result.meta.changes === 1;
}

/**
 * The live row for the same outside account, when the vendor named both the
 * workspace and the user. Without both, OnCue cannot tell two accounts apart,
 * so every sign-in is a new connection.
 */
export async function findSameAccount(
  db: D1Database,
  workspaceId: string,
  provider: string,
  account: OutsideAccount,
): Promise<ConnectionRow | null> {
  if (account.workspaceId === null || account.userId === null) {
    return null;
  }
  const found = await atMostOne<ConnectionRow>(
    db
      .prepare(
        `SELECT ${COLUMNS} FROM tool_connection
          WHERE workspace_id = ? AND provider = ? AND outside_workspace_id = ?
            AND outside_user_id = ? AND status <> 'revoked'`,
      )
      .bind(workspaceId, provider, account.workspaceId, account.userId),
  );
  return found.kind === "found" ? found.row : null;
}

/**
 * Blanks the tokens and ends the row, in one write that matches the version
 * read. `reauth_required` keeps the row in Settings; `revoked` removes it.
 */
export async function endGrant(
  db: D1Database,
  row: Pick<ConnectionRow, "connection_id" | "workspace_id" | "grant_version">,
  status: "reauth_required" | "revoked",
  now: Date,
  lease: string | null = null,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE tool_connection
          SET status = ?, grant_version = grant_version + 1, refresh_lease = NULL,
              refresh_lease_until = NULL, access_token_reference = NULL,
              refresh_token_reference = NULL, access_expires_at = NULL, updated_at = ?
        WHERE connection_id = ? AND workspace_id = ? AND grant_version = ?
          AND status <> 'revoked' AND (? IS NULL OR refresh_lease = ?)`,
    )
    .bind(
      status,
      now.toISOString(),
      row.connection_id,
      row.workspace_id,
      row.grant_version,
      lease,
      lease,
    )
    .run();
  return result.meta.changes === 1;
}

/** A repository's preselection of a connection goes with the connection. */
export async function clearDefaults(db: D1Database, connectionId: string): Promise<void> {
  await db
    .prepare("DELETE FROM repository_tool_default WHERE connection_id = ?")
    .bind(connectionId)
    .run();
}

export async function writeAudit(
  db: D1Database,
  entry: {
    readonly id: string;
    readonly workspaceId: string;
    readonly actorUserId: string;
    readonly action: string;
    readonly connectionId: string;
    readonly provider: string;
    readonly at: Date;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_entry (id, workspace_id, session_id, actor_type, actor_id, action, detail, occurred_at)
       VALUES (?, ?, NULL, 'user', ?, ?, ?, ?)`,
    )
    .bind(
      entry.id,
      entry.workspaceId,
      entry.actorUserId,
      entry.action,
      JSON.stringify({ connectionId: entry.connectionId, provider: entry.provider }),
      entry.at.toISOString(),
    )
    .run();
}
