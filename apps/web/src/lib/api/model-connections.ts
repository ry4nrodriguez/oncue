/**
 * The browser's `fetch` calls for the model connections routes. Each answer is
 * read by the parser in `@oncue/client`.
 */

import {
  type CreateConnectionResult,
  type ListConnectionsResult,
  type ModelProvider,
  parseCreateConnectionResponse,
  parseListConnectionsResponse,
  parseRecheckConnectionResponse,
  parseReplaceCredentialResponse,
  parseRevokeConnectionResponse,
  type RecheckConnectionResult,
  type ReplaceCredentialResult,
  type RevokeConnectionResult,
} from "@oncue/client";

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

export async function listModelConnections(): Promise<ListConnectionsResult> {
  try {
    const response = await fetch("/api/model-connections");
    return parseListConnectionsResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function createModelConnection(input: {
  provider: ModelProvider;
  credential: string;
}): Promise<CreateConnectionResult> {
  try {
    const response = await fetch("/api/model-connections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: input.provider, credential: input.credential }),
    });
    return parseCreateConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

/** The Model providers page's Replace: a new key under the same connection id, so every session on it continues. */
export async function replaceModelConnectionCredential(
  connectionId: string,
  credential: string,
): Promise<ReplaceCredentialResult> {
  try {
    const response = await fetch(`/api/model-connections/${encodeURIComponent(connectionId)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ credential }),
    });
    return parseReplaceCredentialResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function revokeModelConnection(connectionId: string): Promise<RevokeConnectionResult> {
  try {
    const response = await fetch(
      `/api/model-connections/${encodeURIComponent(connectionId)}/revoke`,
      { method: "POST" },
    );
    return parseRevokeConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

/** The Model providers page's Re-check: asks the provider about the stored key now. */
export async function recheckModelConnection(
  connectionId: string,
): Promise<RecheckConnectionResult> {
  try {
    const response = await fetch(
      `/api/model-connections/${encodeURIComponent(connectionId)}/recheck`,
      { method: "POST" },
    );
    return parseRecheckConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}
