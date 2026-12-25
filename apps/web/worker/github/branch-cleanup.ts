/**
 * Record 07: the person's cleanup after their pull request was merged or
 * closed. The control plane reads GitHub again first, then deletes the
 * session's branch and its hidden checkpoint ref, under a `contents: write`
 * token narrowed to the repository (with `pull_requests: read` for the
 * re-read) and revoked in a `finally`.
 *
 * It deletes nothing unless GitHub says, now, that the pull request is closed
 * (merged or not), the branch is not the default branch, and its tip is still
 * the commit the session last pushed: a person's later commits are never
 * deleted with it. GitHub refuses to delete a protected branch itself.
 */

import { safeJsonParse } from "../json";
import { type GitHubAppDeps, githubFetch, githubHeaders, withInstallationToken } from "./app";

export interface BranchCleanupInput {
  readonly installationId: number;
  readonly repositoryId: number;
  /** `owner/name`. */
  readonly fullName: string;
  readonly branch: string;
  readonly pullNumber: number;
  /** The commit the session last pushed to the branch; null when it knows none. */
  readonly lastPushedSha: string | null;
  /** The session's hidden checkpoint ref, `refs/oncue/checkpoints/<session id>`. */
  readonly checkpointRef: string;
}

export type BranchCleanupOutcome =
  /** `branchDeleted` is false when GitHub no longer had the branch. */
  | {
      readonly kind: "deleted";
      readonly branchDeleted: boolean;
      readonly checkpointRefDeleted: boolean;
    }
  | {
      readonly kind: "refused";
      readonly reason: "pull_request_open" | "default_branch" | "branch_moved";
    }
  | {
      readonly kind: "failed";
      readonly step: "token" | "read" | "delete";
      readonly status: number | null;
    };

interface Answer {
  readonly status: number | null;
  readonly json: Record<string, unknown> | null;
}

async function call(
  deps: GitHubAppDeps,
  token: string,
  method: "GET" | "DELETE",
  path: string,
): Promise<Answer> {
  const response = await githubFetch(deps.fetchImpl, `${deps.apiOrigin}${path}`, {
    method,
    headers: githubHeaders(token),
  });
  if (response === null) {
    return { status: null, json: null };
  }
  const parsed = safeJsonParse(await response.text());
  const json =
    parsed.ok && typeof parsed.value === "object" && parsed.value !== null
      ? (parsed.value as Record<string, unknown>)
      : null;
  return { status: response.status, json };
}

async function work(
  deps: GitHubAppDeps,
  token: string,
  input: BranchCleanupInput,
): Promise<BranchCleanupOutcome> {
  const repo = `/repos/${input.fullName}`;
  const [pull, repository, ref] = await Promise.all([
    call(deps, token, "GET", `${repo}/pulls/${input.pullNumber}`),
    call(deps, token, "GET", repo),
    call(deps, token, "GET", `${repo}/git/ref/heads/${input.branch}`),
  ]);
  if (pull.status !== 200 || repository.status !== 200) {
    return {
      kind: "failed",
      step: "read",
      status: pull.status !== 200 ? pull.status : repository.status,
    };
  }
  if (pull.json?.state !== "closed") {
    return { kind: "refused", reason: "pull_request_open" };
  }
  if (repository.json?.default_branch === input.branch) {
    return { kind: "refused", reason: "default_branch" };
  }
  if (ref.status !== 200 && ref.status !== 404) {
    return { kind: "failed", step: "read", status: ref.status };
  }
  const tip = (ref.json?.object as { readonly sha?: unknown } | undefined)?.sha ?? null;
  if (ref.status === 200 && tip !== input.lastPushedSha) {
    return { kind: "refused", reason: "branch_moved" };
  }
  let branchDeleted = false;
  if (ref.status === 200) {
    const deleted = await call(deps, token, "DELETE", `${repo}/git/refs/heads/${input.branch}`);
    if (deleted.status !== 204) {
      return { kind: "failed", step: "delete", status: deleted.status };
    }
    branchDeleted = true;
  }
  // The hidden ref may never have been saved; GitHub then answers 422.
  const hidden = await call(deps, token, "DELETE", `${repo}/git/${input.checkpointRef}`);
  return { kind: "deleted", branchDeleted, checkpointRefDeleted: hidden.status === 204 };
}

export async function deleteSessionBranch(
  deps: GitHubAppDeps,
  input: BranchCleanupInput,
): Promise<BranchCleanupOutcome> {
  const ran = await withInstallationToken(
    deps,
    {
      installationId: input.installationId,
      repositoryIds: [input.repositoryId],
      permissions: { contents: "write", pull_requests: "read" },
    },
    (token) => work(deps, token, input),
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
