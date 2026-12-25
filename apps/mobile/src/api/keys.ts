/**
 * The workspace's model keys and its Modal credential (records 06 and 02),
 * set up from the phone. The phone sends what the person typed to the routes
 * the web uses and keeps nothing: a key or token is in one request body,
 * never a URL, and no answer, result, or log line carries it back. The Worker
 * seals it before it is stored.
 */
import {
  type CreateConnectionResult,
  type DisconnectModalConnectionResult,
  type ListConnectionsResult,
  type ModelProvider,
  parseCreateConnectionResponse,
  parseDisconnectModalConnectionResponse,
  parseListConnectionsResponse,
  parseReadModalConnectionResponse,
  parseRecheckConnectionResponse,
  parseReplaceCredentialResponse,
  parseRevokeConnectionResponse,
  parseSaveModalConnectionResponse,
  type ReadModalConnectionResult,
  type RecheckConnectionResult,
  type ReplaceCredentialResult,
  type RevokeConnectionResult,
  type SaveModalConnectionResult,
} from "@oncue/client";
import { STANDARD, segment, viaParser } from "./read";
import type { Api } from "./request";

function connectionPath(connectionId: string, rest = ""): string {
  return `/api/model-connections/${segment(connectionId)}${rest}`;
}

export async function listModelConnections(api: Api): Promise<ListConnectionsResult> {
  const answer = await api.request("/api/model-connections");
  return viaParser(answer, parseListConnectionsResponse, STANDARD);
}

/** Adds a provider's key; the Worker checks it with the provider before saving. */
export async function addModelConnection(
  api: Api,
  provider: ModelProvider,
  credential: string,
): Promise<CreateConnectionResult> {
  const answer = await api.request("/api/model-connections", {
    method: "POST",
    body: { provider, credential },
  });
  return viaParser(answer, parseCreateConnectionResponse, STANDARD);
}

/** A new key under the same connection id, so every session on it continues. */
export async function replaceModelKey(
  api: Api,
  connectionId: string,
  credential: string,
): Promise<ReplaceCredentialResult> {
  const answer = await api.request(connectionPath(connectionId), {
    method: "PUT",
    body: { credential },
  });
  return viaParser(answer, parseReplaceCredentialResponse, STANDARD);
}

/** Asks the provider about the stored key now. */
export async function checkModelKey(
  api: Api,
  connectionId: string,
): Promise<RecheckConnectionResult> {
  const answer = await api.request(connectionPath(connectionId, "/recheck"), { method: "POST" });
  return viaParser(answer, parseRecheckConnectionResponse, STANDARD);
}

/** Removes the key: the connection is revoked, as the web's Remove does. */
export async function removeModelKey(
  api: Api,
  connectionId: string,
): Promise<RevokeConnectionResult> {
  const answer = await api.request(connectionPath(connectionId, "/revoke"), { method: "POST" });
  return viaParser(answer, parseRevokeConnectionResponse, STANDARD);
}

export async function readModalConnection(api: Api): Promise<ReadModalConnectionResult> {
  const answer = await api.request("/api/modal-connection");
  return viaParser(answer, parseReadModalConnectionResponse, STANDARD);
}

/** Connects or replaces the workspace's Modal token pair; the Worker tests it first. */
export async function saveModalConnection(
  api: Api,
  input: {
    readonly tokenId: string;
    readonly tokenSecret: string;
    readonly environmentName: string | null;
  },
): Promise<SaveModalConnectionResult> {
  const answer = await api.request("/api/modal-connection", {
    method: "POST",
    body: {
      tokenId: input.tokenId,
      tokenSecret: input.tokenSecret,
      environmentName: input.environmentName,
    },
  });
  return viaParser(answer, parseSaveModalConnectionResponse, STANDARD);
}

export async function disconnectModal(api: Api): Promise<DisconnectModalConnectionResult> {
  const answer = await api.request("/api/modal-connection", { method: "DELETE" });
  return viaParser(answer, (status) => parseDisconnectModalConnectionResponse(status), STANDARD);
}
