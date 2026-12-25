/**
 * The browser's `fetch` calls for the repositories and GitHub-install routes.
 * Each answer is read by the parser in `@oncue/client`.
 */

import {
  type InstallUrlResult,
  type ListRepositoriesResult,
  parseInstallUrlResponse,
  parseListRepositoriesResponse,
  parseSaveEgressResponse,
  parseUpdateRepositoryResponse,
  type SaveEgressResult,
  type UpdateRepositoryResult,
} from "@oncue/client";
import type { EgressPreset } from "@oncue/protocol";

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

/** Saves the repository's network preset; each session's next sandbox uses it. */
export async function saveRepositoryEgress(
  repositoryConnectionId: string,
  preset: EgressPreset,
  extraHosts: readonly string[],
): Promise<SaveEgressResult> {
  try {
    const response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryConnectionId)}/egress`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preset, extraHosts }),
      },
    );
    return parseSaveEgressResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

/** Removes the repository from OnCue. The GitHub App's access is untouched. */
export async function removeRepository(
  repositoryConnectionId: string,
): Promise<UpdateRepositoryResult> {
  try {
    const response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryConnectionId)}`,
      {
        method: "DELETE",
      },
    );
    return parseUpdateRepositoryResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function restoreRepository(
  repositoryConnectionId: string,
): Promise<UpdateRepositoryResult> {
  try {
    const response = await fetch(
      `/api/repositories/${encodeURIComponent(repositoryConnectionId)}/restore`,
      { method: "POST" },
    );
    return parseUpdateRepositoryResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function listRepositories(): Promise<ListRepositoriesResult> {
  try {
    const response = await fetch("/api/repositories");
    return parseListRepositoriesResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function requestGitHubInstallUrl(): Promise<InstallUrlResult> {
  try {
    const response = await fetch("/api/github/install-url", { method: "POST" });
    return parseInstallUrlResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}
