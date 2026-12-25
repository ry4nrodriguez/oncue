/**
 * Repositories and their settings (records 07 and 08): the list, branches to
 * start from, the GitHub App's install link, the network preset, and the
 * development secrets. A secret's value is write-only: it goes in a request
 * body, never a URL, and no answer, result, or log line carries it back.
 */
import {
  type DeleteSecretResult,
  type InstallUrlResult,
  type ListBranchesResult,
  type ListRepositoriesResult,
  type ListSecretsResult,
  parseDeleteSecretResponse,
  parseInstallUrlResponse,
  parseListBranchesResponse,
  parseListRepositoriesResponse,
  parseListSecretsResponse,
  parseSaveEgressResponse,
  parseSaveSecretResponse,
  parseSecretRequestsResponse,
  parseUpdateRepositoryResponse,
  type SaveEgressResult,
  type SaveSecretResult,
  type SecretRequests,
  type UpdateRepositoryResult,
} from "@oncue/client";
import type { EgressPreset } from "@oncue/protocol";
import { STANDARD, segment, viaParser } from "./read";
import type { Api } from "./request";

function repositoryPath(repositoryConnectionId: string, rest = ""): string {
  return `/api/repositories/${segment(repositoryConnectionId)}${rest}`;
}

export async function listRepositories(api: Api): Promise<ListRepositoriesResult> {
  return viaParser(await api.request("/api/repositories"), parseListRepositoriesResponse, STANDARD);
}

/** Branches to start from; `query` narrows them as the web's picker does. */
export async function listBranches(
  api: Api,
  repositoryConnectionId: string,
  query = "",
): Promise<ListBranchesResult> {
  const search = query.trim().length === 0 ? "" : `?q=${encodeURIComponent(query.trim())}`;
  const answer = await api.request(repositoryPath(repositoryConnectionId, `/branches${search}`));
  return viaParser(answer, parseListBranchesResponse, STANDARD);
}

/**
 * The GitHub App's install page, which the phone opens in the system
 * browser. GitHub returns to the deployment's own callback, not the app, so
 * the app reads `GET /api/me` again when it comes back to the foreground.
 */
export async function requestInstallUrl(api: Api): Promise<InstallUrlResult> {
  const answer = await api.request("/api/github/install-url", { method: "POST" });
  return viaParser(answer, parseInstallUrlResponse, STANDARD);
}

/** Removes the repository from OnCue; the GitHub App's access is untouched. */
export async function removeRepository(
  api: Api,
  repositoryConnectionId: string,
): Promise<UpdateRepositoryResult> {
  const answer = await api.request(repositoryPath(repositoryConnectionId), { method: "DELETE" });
  return viaParser(answer, parseUpdateRepositoryResponse, STANDARD);
}

export async function restoreRepository(
  api: Api,
  repositoryConnectionId: string,
): Promise<UpdateRepositoryResult> {
  const answer = await api.request(repositoryPath(repositoryConnectionId, "/restore"), {
    method: "POST",
  });
  return viaParser(answer, parseUpdateRepositoryResponse, STANDARD);
}

/** The repository's network preset; each session's next sandbox uses it. */
export async function saveRepositoryEgress(
  api: Api,
  repositoryConnectionId: string,
  preset: EgressPreset,
  extraHosts: readonly string[],
): Promise<SaveEgressResult> {
  const answer = await api.request(repositoryPath(repositoryConnectionId, "/egress"), {
    method: "PUT",
    body: { preset, extraHosts },
  });
  return viaParser(answer, parseSaveEgressResponse, STANDARD);
}

/** Names and states only: the Worker never answers with a value. */
export async function listSecrets(
  api: Api,
  repositoryConnectionId: string,
): Promise<ListSecretsResult> {
  const answer = await api.request(repositoryPath(repositoryConnectionId, "/secrets"));
  return viaParser(answer, parseListSecretsResponse, STANDARD);
}

/** The value travels in the body and is kept nowhere on the phone once sent. */
export async function saveSecret(
  api: Api,
  repositoryConnectionId: string,
  name: string,
  value: string,
): Promise<SaveSecretResult> {
  const answer = await api.request(
    repositoryPath(repositoryConnectionId, `/secrets/${segment(name)}`),
    { method: "PUT", body: { value } },
  );
  return viaParser(answer, parseSaveSecretResponse, STANDARD);
}

export async function deleteSecret(
  api: Api,
  repositoryConnectionId: string,
  name: string,
): Promise<DeleteSecretResult> {
  const answer = await api.request(
    repositoryPath(repositoryConnectionId, `/secrets/${segment(name)}`),
    { method: "DELETE" },
  );
  return viaParser(answer, (status) => parseDeleteSecretResponse(status), STANDARD);
}

/**
 * What the repository's project file asks for, read at the tip of `branch`
 * (null for the default branch), for the disclosure card before a start.
 */
export async function readSecretRequests(
  api: Api,
  repositoryConnectionId: string,
  branch: string | null = null,
): Promise<SecretRequests> {
  const query = branch === null ? "" : `?branch=${encodeURIComponent(branch)}`;
  const answer = await api.request(
    repositoryPath(repositoryConnectionId, `/secret-requests${query}`),
  );
  return viaParser(answer, parseSecretRequestsResponse, {
    signedOut: { kind: "denied" },
    unreachable: { kind: "unreadable" },
  });
}
