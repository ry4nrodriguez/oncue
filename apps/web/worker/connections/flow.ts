/**
 * Signing in to a vendor, in two steps (record 06, "Tool connections").
 *
 * 1. `startSignIn`: the person asks; OnCue checks the vendor's metadata
 *    against its catalogue, stores a ten-minute flow row holding a sealed PKCE
 *    verifier and the hash of a single-use `state`, and answers with the
 *    vendor's address.
 * 2. `receiveCallback`: the vendor returns to a callback of its own. OnCue
 *    consumes `state`, checks the vendor and `iss`, seals the code, and sends
 *    the browser on with a one-time finish value. It exchanges nothing, so the
 *    callback needs no OnCue sign-in and completes nothing by itself.
 * 3. `finishSignIn`: the signed-in client sends the finish value. One DELETE
 *    claims the flow only for the user who started it, before the expiry;
 *    only that claimant exchanges the code, so a code is used at most once.
 */

import { openCredential, sealCredential } from "../broker/envelope";
import { atMostOne, exactlyOne } from "../sql";
import { grantExpiry, isProviderEnabled, type ProviderEntry, providerById } from "./catalogue";
import { flowContext } from "./envelope-context";
import { resolveVendorTarget, type VendorTarget } from "./http";
import {
  authorizeUrl,
  discover,
  exchangeCode,
  registerClient,
  revokeToken,
  type VendorMetadata,
} from "./oauth";
import { pkceChallenge, randomToken, sha256Hex } from "./random";
import { revokeAll } from "./refresh";
import { resolveReturnAddress, withOutcome } from "./return-address";
import {
  type ConnectionDeps,
  type ConnectionRow,
  type ConnectionSummary,
  clearDefaults,
  connectionSummary,
  endGrant,
  findSameAccount,
  insertConnection,
  openTokens,
  readConnection,
  replaceGrant,
  sealTokens,
  writeAudit,
} from "./store";

export const FLOW_LIFETIME_MS = 10 * 60 * 1000;

export function callbackPath(providerId: string): string {
  return `/api/connections/callback/${providerId}`;
}

export function clientDocumentUrl(origin: string): string {
  return `${origin}/api/connections/client.json`;
}

/**
 * The client document a vendor fetches to learn who OnCue is: a public
 * client with PKCE, listing a callback per enabled vendor.
 */
export function clientDocument(origin: string, providers: readonly ProviderEntry[]): object {
  return {
    client_id: clientDocumentUrl(origin),
    client_name: "OnCue",
    client_uri: origin,
    redirect_uris: providers.map((provider) => `${origin}${callbackPath(provider.id)}`),
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export type StartOutcome =
  | { readonly kind: "started"; readonly authorizeUrl: string; readonly flowId: string }
  | { readonly kind: "unknown_provider" }
  | { readonly kind: "not_found" }
  | { readonly kind: "bad_return" }
  | { readonly kind: "vendor_unreachable" }
  | { readonly kind: "vendor_mismatch" }
  | { readonly kind: "client_refused" };

/**
 * The client id for this vendor and callback: OnCue's document where the
 * vendor can fetch it, else an id registered once and kept.
 */
async function clientIdFor(
  deps: ConnectionDeps,
  target: VendorTarget,
  metadata: VendorMetadata,
  origin: string,
  redirectUri: string,
): Promise<
  { readonly kind: "ok"; readonly clientId: string } | { readonly kind: "refused" | "unreachable" }
> {
  if (origin.startsWith("https://") && metadata.clientDocumentsSupported) {
    return { kind: "ok", clientId: clientDocumentUrl(origin) };
  }
  const known = await atMostOne<{ client_id: string }>(
    deps.db
      .prepare("SELECT client_id FROM tool_oauth_client WHERE issuer = ? AND redirect_uri = ?")
      .bind(target.issuer, redirectUri),
  );
  if (known.kind === "found") {
    return { kind: "ok", clientId: known.row.client_id };
  }
  const registered = await registerClient(deps.fetch, target, metadata, redirectUri);
  if (registered.kind !== "registered") {
    return registered;
  }
  // Two sign-ins may register at once; the first stored id wins and the other is unused.
  await deps.db
    .prepare(
      `INSERT INTO tool_oauth_client (issuer, redirect_uri, client_id, created_at)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .bind(target.issuer, redirectUri, registered.clientId, deps.now().toISOString())
    .run();
  const stored = await exactlyOne<{ client_id: string }>(
    deps.db
      .prepare("SELECT client_id FROM tool_oauth_client WHERE issuer = ? AND redirect_uri = ?")
      .bind(target.issuer, redirectUri),
    "the registered client was not stored",
  );
  return { kind: "ok", clientId: stored.client_id };
}

export async function startSignIn(
  deps: ConnectionDeps,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly providerId: string;
    readonly enabledSetting: string | undefined;
    readonly origin: string;
    readonly returnTo: unknown;
    readonly returnAddress: unknown;
    readonly reconnects: string | null;
  },
): Promise<StartOutcome> {
  const provider = providerById(input.providerId);
  if (provider === null || !isProviderEnabled(input.enabledSetting, provider.id)) {
    return { kind: "unknown_provider" };
  }
  if (input.reconnects !== null) {
    const old = await readConnection(deps.db, input.workspaceId, input.reconnects);
    if (old === null || old.status === "revoked" || old.provider !== provider.id) {
      return { kind: "not_found" };
    }
  }
  const returnAddress = resolveReturnAddress({
    returnTo: input.returnTo,
    returnAddress: input.returnAddress,
    origin: input.origin,
    envName: deps.envName,
  });
  if (!returnAddress.ok) {
    return { kind: "bad_return" };
  }
  const target = resolveVendorTarget(provider, deps.envName, deps.doubleOrigin);
  const discovered = await discover(deps.fetch, target);
  if (discovered.kind !== "ok") {
    return { kind: discovered.kind === "mismatch" ? "vendor_mismatch" : "vendor_unreachable" };
  }
  const redirectUri = `${input.origin}${callbackPath(provider.id)}`;
  const client = await clientIdFor(deps, target, discovered.metadata, input.origin, redirectUri);
  if (client.kind !== "ok") {
    return { kind: client.kind === "refused" ? "client_refused" : "vendor_unreachable" };
  }
  const flowId = deps.newId();
  const state = randomToken();
  const verifier = randomToken();
  const now = deps.now();
  await deps.db
    .prepare(
      `INSERT INTO tool_connection_flow (
         flow_id, workspace_id, user_id, provider, reconnects, state_hash, verifier_reference,
         client_id, issuer, iss_required, redirect_uri, return_address, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      flowId,
      input.workspaceId,
      input.userId,
      provider.id,
      input.reconnects,
      await sha256Hex(state),
      await sealCredential(
        deps.keyring,
        flowContext(flowId, input.workspaceId, "flow_verifier"),
        verifier,
      ),
      client.clientId,
      target.issuer,
      discovered.metadata.issOnAnswer ? 1 : 0,
      redirectUri,
      returnAddress.address,
      new Date(now.getTime() + FLOW_LIFETIME_MS).toISOString(),
      now.toISOString(),
    )
    .run();
  return {
    kind: "started",
    flowId,
    authorizeUrl: authorizeUrl(discovered.metadata, {
      clientId: client.clientId,
      redirectUri,
      challenge: await pkceChallenge(verifier),
      state,
      resource: target.resource,
    }),
  };
}

interface FlowRow {
  readonly flow_id: string;
  readonly workspace_id: string;
  readonly user_id: string;
  readonly provider: string;
  readonly reconnects: string | null;
  readonly verifier_reference: string;
  readonly client_id: string;
  readonly issuer: string;
  readonly iss_required: number;
  readonly redirect_uri: string;
  readonly return_address: string;
  readonly code_reference: string | null;
}

/** Where the callback sends the browser. Never carries the code or anything from the vendor. */
export interface CallbackOutcome {
  readonly location: string;
  readonly result: "finish" | "declined" | "ended";
}

/**
 * The vendor's return. A `state` that is unknown, expired, already used, or
 * from another vendor's sign-in ends with "ended" and stores nothing.
 */
export async function receiveCallback(
  deps: ConnectionDeps,
  input: {
    readonly providerId: string;
    readonly origin: string;
    readonly params: URLSearchParams;
  },
): Promise<CallbackOutcome> {
  const ended: CallbackOutcome = {
    location: withOutcome(`${input.origin}/settings/connections`, { result: "ended" }),
    result: "ended",
  };
  const state = input.params.get("state");
  if (state === null || state === "" || state.length > 200) {
    return ended;
  }
  const now = deps.now();
  const found = await atMostOne<FlowRow>(
    deps.db
      .prepare(
        `SELECT flow_id, workspace_id, user_id, provider, reconnects, verifier_reference, client_id,
                issuer, iss_required, redirect_uri, return_address, code_reference
           FROM tool_connection_flow
          WHERE state_hash = ? AND finish_hash IS NULL AND expires_at > ?`,
      )
      .bind(await sha256Hex(state), now.toISOString()),
  );
  if (found.kind === "absent") {
    return ended;
  }
  const flow = found.row;
  const endedHere: CallbackOutcome = {
    location: withOutcome(flow.return_address, { result: "ended" }),
    result: "ended",
  };
  const iss = input.params.get("iss");
  const code = input.params.get("code");
  const wrongVendor =
    flow.provider !== input.providerId ||
    (iss !== null && iss !== flow.issuer) ||
    (iss === null && flow.iss_required === 1);
  if (wrongVendor || code === null || code === "" || code.length > 2000) {
    // A code from the wrong vendor, or a refusal, ends the flow so the code cannot be replayed.
    await deps.db
      .prepare("DELETE FROM tool_connection_flow WHERE flow_id = ?")
      .bind(flow.flow_id)
      .run();
    return wrongVendor || input.params.get("error") === null
      ? endedHere
      : { location: withOutcome(flow.return_address, { result: "declined" }), result: "declined" };
  }
  const finish = randomToken();
  const sealedCode = await sealCredential(
    deps.keyring,
    flowContext(flow.flow_id, flow.workspace_id, "flow_code"),
    code,
  );
  const consumed = await deps.db
    .prepare(
      `UPDATE tool_connection_flow SET code_reference = ?, finish_hash = ?
        WHERE flow_id = ? AND finish_hash IS NULL AND expires_at > ?`,
    )
    .bind(sealedCode, await sha256Hex(finish), flow.flow_id, now.toISOString())
    .run();
  if (consumed.meta.changes !== 1) {
    return endedHere;
  }
  return {
    location: withOutcome(flow.return_address, { flow: flow.flow_id, finish }),
    result: "finish",
  };
}

export type FinishOutcome =
  | { readonly kind: "connected"; readonly connection: ConnectionSummary }
  /** Unknown, expired, already claimed, or started by someone else: start again. */
  | { readonly kind: "ended" }
  /** The vendor refused the code. */
  | { readonly kind: "refused" }
  | { readonly kind: "vendor_unreachable" }
  /** Another sign-in for the same account landed first. */
  | { readonly kind: "conflict" };

async function openFlowValue(
  deps: ConnectionDeps,
  flow: FlowRow,
  kind: "flow_verifier" | "flow_code",
  sealed: string,
): Promise<string | null> {
  const opened = await openCredential(
    deps.keyring,
    flowContext(flow.flow_id, flow.workspace_id, kind),
    sealed,
  );
  return opened.kind === "ok" ? opened.plaintext : null;
}

/** Ends the grant a reconnect replaced, then asks the vendor to revoke it. */
async function retireOld(
  deps: ConnectionDeps,
  target: VendorTarget,
  metadata: VendorMetadata,
  old: ConnectionRow,
): Promise<void> {
  const tokens = await openTokens(deps.keyring, old);
  if (!(await endGrant(deps.db, old, "revoked", deps.now()))) {
    return;
  }
  await clearDefaults(deps.db, old.connection_id);
  const token = tokens?.refreshToken ?? tokens?.accessToken ?? null;
  if (token !== null && old.client_id !== null) {
    await revokeToken(deps.fetch, target, metadata, {
      token,
      hint: tokens?.refreshToken ? "refresh_token" : "access_token",
      clientId: old.client_id,
    });
  }
}

export async function finishSignIn(
  deps: ConnectionDeps,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly flowId: string;
    readonly finish: string;
    readonly enabledSetting: string | undefined;
  },
): Promise<FinishOutcome> {
  const now = deps.now();
  const claimed = await atMostOne<FlowRow>(
    deps.db
      .prepare(
        `DELETE FROM tool_connection_flow
          WHERE flow_id = ? AND workspace_id = ? AND user_id = ? AND finish_hash = ?
            AND expires_at > ? AND code_reference IS NOT NULL
         RETURNING flow_id, workspace_id, user_id, provider, reconnects, verifier_reference,
                   client_id, issuer, iss_required, redirect_uri, return_address, code_reference`,
      )
      .bind(
        input.flowId,
        input.workspaceId,
        input.userId,
        await sha256Hex(input.finish),
        now.toISOString(),
      ),
  );
  if (claimed.kind === "absent") {
    return { kind: "ended" };
  }
  const flow = claimed.row;
  const provider = providerById(flow.provider);
  if (provider === null || !isProviderEnabled(input.enabledSetting, provider.id)) {
    return { kind: "ended" };
  }
  const target = resolveVendorTarget(provider, deps.envName, deps.doubleOrigin);
  const verifier = await openFlowValue(deps, flow, "flow_verifier", flow.verifier_reference);
  const code = await openFlowValue(deps, flow, "flow_code", flow.code_reference as string);
  if (verifier === null || code === null || target.issuer !== flow.issuer) {
    return { kind: "ended" };
  }
  const discovered = await discover(deps.fetch, target);
  if (discovered.kind !== "ok") {
    return { kind: "vendor_unreachable" };
  }
  const exchanged = await exchangeCode(deps.fetch, target, discovered.metadata, {
    code,
    verifier,
    redirectUri: flow.redirect_uri,
    clientId: flow.client_id,
  });
  if (exchanged.kind !== "ok") {
    return { kind: exchanged.kind === "unavailable" ? "vendor_unreachable" : "refused" };
  }
  const tokens = exchanged.tokens;
  const authorizedAt = deps.now();
  const grantExpiresAt = grantExpiry(provider, authorizedAt);
  const same = await findSameAccount(deps.db, flow.workspace_id, provider.id, tokens.account);
  const connectionId = same?.connection_id ?? deps.newId();
  const sealed = await sealTokens(deps, connectionId, flow.workspace_id, tokens, authorizedAt);
  const grant = {
    issuer: flow.issuer,
    clientId: flow.client_id,
    sealed,
    account: tokens.account,
    authorizedAt: authorizedAt.toISOString(),
    grantExpiresAt,
  };
  const oldTokens = same === null ? null : await openTokens(deps.keyring, same);
  const stored =
    same === null
      ? await insertConnection(deps.db, {
          ...grant,
          connectionId,
          workspaceId: flow.workspace_id,
          provider: provider.id,
        })
      : await replaceGrant(deps.db, same, grant);
  if (!stored) {
    await revokeAll(deps, target, discovered.metadata, flow.client_id, tokens);
    return { kind: "conflict" };
  }
  // The replaced grant is revoked only after the new one is stored.
  const oldToken = oldTokens?.refreshToken ?? oldTokens?.accessToken ?? null;
  if (same !== null && oldToken !== null && same.client_id !== null) {
    await revokeToken(deps.fetch, target, discovered.metadata, {
      token: oldToken,
      hint: oldTokens?.refreshToken ? "refresh_token" : "access_token",
      clientId: same.client_id,
    });
  }
  if (flow.reconnects !== null && flow.reconnects !== connectionId) {
    const old = await readConnection(deps.db, flow.workspace_id, flow.reconnects);
    if (old !== null && old.status !== "revoked") {
      await retireOld(deps, target, discovered.metadata, old);
    }
  }
  await writeAudit(deps.db, {
    id: deps.newId(),
    workspaceId: flow.workspace_id,
    actorUserId: flow.user_id,
    action:
      same === null && flow.reconnects === null ? "connection.connected" : "connection.reconnected",
    connectionId,
    provider: provider.id,
    at: authorizedAt,
  });
  const summary = await connectionSummary(deps.db, flow.workspace_id, connectionId, (id) =>
    isProviderEnabled(input.enabledSetting, id),
  );
  return summary === null ? { kind: "conflict" } : { kind: "connected", connection: summary };
}

/** Deletes sign-ins left unfinished past their ten minutes. */
export async function sweepExpiredFlows(db: D1Database, now: Date): Promise<number> {
  const result = await db
    .prepare("DELETE FROM tool_connection_flow WHERE expires_at <= ?")
    .bind(now.toISOString())
    .run();
  return result.meta.changes;
}
