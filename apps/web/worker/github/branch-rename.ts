/**
 * Record 07: renaming a session's pushed branch on GitHub, when the person
 * asked the agent to. One call, `POST /repos/{owner}/{repo}/branches/{branch}/rename`.
 * It leaves an open pull request on its old head, so the object never asks for
 * a rename while one is open (`renameAfterRun`). It runs in the control plane
 * under a `contents: write` token narrowed to the repository and revoked in a
 * `finally`; nothing reaches the sandbox.
 *
 * `contents: write` alone is enough for a branch that is not the repository's
 * default. A 403 or 404 is a plain refusal the person can read, never retried,
 * and a 422 is GitHub refusing the name (one that exists already, or a rule on
 * it).
 */

import { type GitHubAppDeps, githubFetch, githubHeaders, withInstallationToken } from "./app";
import { branchPath } from "./branches";

export interface BranchRenameInput {
  readonly installationId: number;
  readonly repositoryId: number;
  /** `owner/name`. */
  readonly fullName: string;
  readonly from: string;
  readonly to: string;
}

export type BranchRenameOutcome =
  | { readonly kind: "renamed" }
  /** GitHub answered and said no: a permission it did not grant, a branch it no longer has, or a name it would not take. */
  | { readonly kind: "refused"; readonly status: 403 | 404 | 422 }
  /** No token, no answer, or an answer GitHub does not document. */
  | {
      readonly kind: "failed";
      readonly step: "token" | "rename";
      readonly status: number | null;
    };

async function rename(
  deps: GitHubAppDeps,
  token: string,
  input: BranchRenameInput,
): Promise<BranchRenameOutcome> {
  const headers = githubHeaders(token);
  headers.set("content-type", "application/json");
  const response = await githubFetch(
    deps.fetchImpl,
    `${deps.apiOrigin}/repos/${input.fullName}/branches/${branchPath(input.from)}/rename`,
    { method: "POST", headers, body: JSON.stringify({ new_name: input.to }) },
  );
  if (response === null) {
    return { kind: "failed", step: "rename", status: null };
  }
  // The body is not read: GitHub's answer names the branch, which OnCue already knows.
  if (response.status === 201) {
    return { kind: "renamed" };
  }
  if (response.status === 403 || response.status === 404 || response.status === 422) {
    return { kind: "refused", status: response.status };
  }
  return { kind: "failed", step: "rename", status: response.status };
}

export async function renameSessionBranch(
  deps: GitHubAppDeps,
  input: BranchRenameInput,
): Promise<BranchRenameOutcome> {
  const ran = await withInstallationToken(
    deps,
    {
      installationId: input.installationId,
      repositoryIds: [input.repositoryId],
      permissions: { contents: "write" },
    },
    (token) => rename(deps, token, input),
  );
  if (ran.kind === "ran") {
    return ran.result;
  }
  return {
    kind: "failed",
    step: "token",
    status: ran.failure.kind === "failed" ? ran.failure.status : null,
  };
}
