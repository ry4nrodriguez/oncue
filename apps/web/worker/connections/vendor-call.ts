/**
 * Calls to a connected vendor, and the two Settings actions that reach it:
 * Test and Disconnect. Every call reads the row's status first, so a
 * disconnect takes effect on the next call, and a 401 is retried once after
 * a forced refresh, never more.
 */

import { asRecord } from "./args";
import { providerById } from "./catalogue";
import { resolveVendorTarget } from "./http";
import { type McpOutcome, mcpRequest } from "./mcp-client";
import { discover, revokeToken } from "./oauth";
import { currentAccess } from "./refresh";
import {
  type ConnectionDeps,
  clearDefaults,
  endGrant,
  openTokens,
  readConnection,
  writeAudit,
} from "./store";

/** A read is abandoned after this, inside the harness's own 60-second wait. */
export const READ_TIMEOUT_MS = 40_000;
/** Test runs in an ordinary request, so it gives up sooner. */
const TEST_TIMEOUT_MS = 15_000;
const MAX_TOOL_PAGES = 3;

export type CallOutcome =
  | McpOutcome
  | { readonly kind: "not_found" }
  | { readonly kind: "reauth_required" };

async function withAccess(
  deps: ConnectionDeps,
  workspaceId: string,
  connectionId: string,
  request: (accessToken: string, target: Parameters<typeof mcpRequest>[1]) => Promise<McpOutcome>,
): Promise<CallOutcome> {
  const first = await currentAccess(deps, workspaceId, connectionId);
  if (first.kind !== "ok") {
    return first.kind === "unavailable" ? { kind: "unavailable" } : first;
  }
  const answer = await request(first.accessToken, first.target);
  if (answer.kind !== "unauthorized") {
    return answer;
  }
  const retry = await currentAccess(deps, workspaceId, connectionId, true);
  if (retry.kind !== "ok") {
    return retry.kind === "unavailable" ? { kind: "unavailable" } : retry;
  }
  const second = await request(retry.accessToken, retry.target);
  if (second.kind === "unauthorized") {
    // A fresh token refused too: the person has removed OnCue on the vendor's side.
    await endGrant(deps.db, retry.row, "reauth_required", deps.now());
    return { kind: "reauth_required" };
  }
  return second;
}

/** One vendor tool, with arguments the catalogue has already checked and mapped. */
export function callVendorTool(
  deps: ConnectionDeps,
  workspaceId: string,
  connectionId: string,
  vendorTool: string,
  vendorArguments: Readonly<Record<string, unknown>>,
): Promise<CallOutcome> {
  return withAccess(deps, workspaceId, connectionId, (accessToken, target) =>
    mcpRequest(
      deps.fetch,
      target,
      accessToken,
      {
        method: "tools/call",
        name: vendorTool,
        params: { name: vendorTool, arguments: vendorArguments },
      },
      READ_TIMEOUT_MS,
    ),
  );
}

export type TestOutcome =
  /** `missing` names OnCue's tools whose vendor tool the vendor no longer lists. */
  | { readonly kind: "ok"; readonly missing: readonly string[] }
  | { readonly kind: "not_found" }
  | { readonly kind: "reauth_required" }
  | { readonly kind: "unavailable" };

/**
 * Settings' Test: asks the vendor for its tool list and reports which of
 * OnCue's tools it no longer has. Only names are read, never descriptions.
 */
export async function testConnection(
  deps: ConnectionDeps,
  workspaceId: string,
  connectionId: string,
): Promise<TestOutcome> {
  const row = await readConnection(deps.db, workspaceId, connectionId);
  const provider = row === null ? null : providerById(row.provider);
  if (row === null || row.status === "revoked" || provider === null) {
    return { kind: "not_found" };
  }
  const listed = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const pageCursor: string | null = cursor;
    const answer = await withAccess(deps, workspaceId, connectionId, (accessToken, target) =>
      mcpRequest(
        deps.fetch,
        target,
        accessToken,
        { method: "tools/list", params: pageCursor === null ? {} : { cursor: pageCursor } },
        TEST_TIMEOUT_MS,
      ),
    );
    if (answer.kind === "not_found" || answer.kind === "reauth_required") {
      return answer;
    }
    if (answer.kind !== "result") {
      return { kind: "unavailable" };
    }
    const tools = Array.isArray(answer.result.tools) ? answer.result.tools : [];
    for (const tool of tools) {
      const name = asRecord(tool)?.name;
      if (typeof name === "string") {
        listed.add(name);
      }
    }
    const next = answer.result.nextCursor;
    if (typeof next !== "string" || next === "") {
      break;
    }
    cursor = next;
  }
  const missing = provider.tools
    .filter((tool) => !listed.has(tool.vendorTool))
    .map((tool) => tool.name);
  return { kind: "ok", missing };
}

export type DisconnectOutcome =
  | {
      readonly kind: "disconnected";
      /** `unconfirmed`: the vendor could not be asked, so access may remain on its side. */
      readonly vendor: "revoked" | "unconfirmed" | "not_needed";
    }
  | { readonly kind: "not_found" };

/**
 * Ends the row first, so no call uses it from this moment, then asks the
 * vendor to revoke the grant. A refresh racing the disconnect loses its
 * conditional write and revokes what it received.
 */
export async function disconnectConnection(
  deps: ConnectionDeps,
  workspaceId: string,
  userId: string,
  connectionId: string,
): Promise<DisconnectOutcome> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await readConnection(deps.db, workspaceId, connectionId);
    if (row === null || row.status === "revoked") {
      return { kind: "not_found" };
    }
    const tokens = await openTokens(deps.keyring, row);
    if (!(await endGrant(deps.db, row, "revoked", deps.now()))) {
      // The grant changed under us (a refresh landed); read it again.
      continue;
    }
    await clearDefaults(deps.db, connectionId);
    await writeAudit(deps.db, {
      id: deps.newId(),
      workspaceId,
      actorUserId: userId,
      action: "connection.disconnected",
      connectionId,
      provider: row.provider,
      at: deps.now(),
    });
    const token = tokens?.refreshToken ?? tokens?.accessToken ?? null;
    const provider = providerById(row.provider);
    if (token === null || row.client_id === null) {
      return { kind: "disconnected", vendor: "not_needed" };
    }
    if (provider === null) {
      return { kind: "disconnected", vendor: "unconfirmed" };
    }
    const target = resolveVendorTarget(provider, deps.envName, deps.doubleOrigin);
    const discovered = await discover(deps.fetch, target);
    const revoked =
      discovered.kind === "ok" &&
      (await revokeToken(deps.fetch, target, discovered.metadata, {
        token,
        hint: tokens?.refreshToken ? "refresh_token" : "access_token",
        clientId: row.client_id,
      }));
    return { kind: "disconnected", vendor: revoked ? "revoked" : "unconfirmed" };
  }
  return { kind: "not_found" };
}
