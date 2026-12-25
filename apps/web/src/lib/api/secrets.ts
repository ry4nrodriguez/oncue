/**
 * The browser's `fetch` calls for the development-secrets routes (record 08).
 * Each answer is read by the parser in `@oncue/client`.
 */

import {
  type DeleteSecretResult,
  type ListSecretsResult,
  parseDeleteSecretResponse,
  parseListSecretsResponse,
  parseSaveSecretResponse,
  parseSecretRequestsResponse,
  type SaveSecretResult,
  type SecretRequests,
} from "@oncue/client";

function secretsPath(repositoryConnectionId: string, name?: string): string {
  const base = `/api/repositories/${encodeURIComponent(repositoryConnectionId)}/secrets`;
  return name === undefined ? base : `${base}/${encodeURIComponent(name)}`;
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

export async function listSecrets(repositoryConnectionId: string): Promise<ListSecretsResult> {
  try {
    const response = await fetch(secretsPath(repositoryConnectionId));
    return parseListSecretsResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

/** The value travels in the body, never in the URL, and is not kept anywhere on this side once sent. */
export async function saveSecret(
  repositoryConnectionId: string,
  name: string,
  value: string,
): Promise<SaveSecretResult> {
  try {
    const response = await fetch(secretsPath(repositoryConnectionId, name), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value }),
    });
    return parseSaveSecretResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function deleteSecret(
  repositoryConnectionId: string,
  name: string,
): Promise<DeleteSecretResult> {
  try {
    const response = await fetch(secretsPath(repositoryConnectionId, name), { method: "DELETE" });
    return parseDeleteSecretResponse(response.status);
  } catch {
    return { kind: "unreachable" };
  }
}

/** Read at the tip of `branch`, the branch the session would start from; null for the default branch. */
export async function getSecretRequests(
  repositoryConnectionId: string,
  branch: string | null = null,
): Promise<SecretRequests> {
  const query = branch === null ? "" : `?branch=${encodeURIComponent(branch)}`;
  try {
    const response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryConnectionId)}/secret-requests${query}`,
    );
    return parseSecretRequestsResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreadable" };
  }
}
