/**
 * Record 07: the person's Push on a stopped sandbox. The work is already on
 * GitHub as the session's hidden-ref checkpoint, so the control plane makes
 * one commit there, holding the checkpoint's tree on the agent's chain tip,
 * and moves the branch to it without force. A `contents: write` token narrowed
 * to the repository does it and is revoked in a `finally`.
 *
 * Nothing here can move the branch backwards: GitHub refuses a ref update that
 * is not a fast-forward when `force` is false, and creating the ref fails when
 * it exists.
 */

import { safeJsonParse } from "../json";
import { type GitHubAppDeps, githubFetch, githubHeaders, withInstallationToken } from "./app";

export interface CheckpointPushInput {
  readonly installationId: number;
  readonly repositoryId: number;
  /** `owner/name`. */
  readonly fullName: string;
  readonly branch: string;
  /** The hidden-ref checkpoint commit whose tree is pushed. */
  readonly checkpointSha: string;
  /** The agent's chain tip the checkpoint sits on: the new commit's parent. */
  readonly chainSha: string;
  readonly message: string;
  /** The session owner, when known; OnCue otherwise. OnCue is always the committer. */
  readonly author: { readonly name: string; readonly email: string } | null;
}

export type CheckpointPushOutcome =
  | { readonly kind: "pushed"; readonly headSha: string }
  /** GitHub refused or could not be reached at `step`; the branch is as it was. */
  | {
      readonly kind: "failed";
      readonly step: "token" | "read_checkpoint" | "commit" | "move_branch";
      readonly status: number | null;
    };

/** The committer of every commit OnCue makes (`CHECKPOINT_AUTHOR` in the bridge). */
const ONCUE_COMMITTER = { name: "OnCue", email: "checkpoint@oncue.invalid" } as const;

interface Answer {
  readonly status: number | null;
  readonly json: Record<string, unknown> | null;
}

async function call(
  deps: GitHubAppDeps,
  token: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body: Readonly<Record<string, unknown>> | null,
): Promise<Answer> {
  const headers = githubHeaders(token);
  const init: RequestInit = { method, headers };
  if (body !== null) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(body);
  }
  const response = await githubFetch(deps.fetchImpl, `${deps.apiOrigin}${path}`, init);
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

/** The tree of a commit, or null for anything that is not one. */
function treeOf(answer: Answer): string | null {
  const sha = (answer.json?.tree as { readonly sha?: unknown } | undefined)?.sha;
  return typeof sha === "string" ? sha : null;
}

async function work(
  deps: GitHubAppDeps,
  token: string,
  input: CheckpointPushInput,
): Promise<CheckpointPushOutcome> {
  const repo = `/repos/${input.fullName}`;
  const [checkpoint, chain] = await Promise.all([
    call(deps, token, "GET", `${repo}/git/commits/${input.checkpointSha}`, null),
    call(deps, token, "GET", `${repo}/git/commits/${input.chainSha}`, null),
  ]);
  const checkpointTree = treeOf(checkpoint);
  const chainTree = treeOf(chain);
  if (checkpointTree === null || chainTree === null) {
    return {
      kind: "failed",
      step: "read_checkpoint",
      status: checkpointTree === null ? checkpoint.status : chain.status,
    };
  }
  // Nothing uncommitted was saved: the chain tip itself is what goes up.
  let head = input.chainSha;
  if (checkpointTree !== chainTree) {
    const at = new Date().toISOString();
    const made = await call(deps, token, "POST", `${repo}/git/commits`, {
      message: input.message,
      tree: checkpointTree,
      parents: [input.chainSha],
      author: { ...(input.author ?? ONCUE_COMMITTER), date: at },
      committer: { ...ONCUE_COMMITTER, date: at },
    });
    const sha = made.json?.sha;
    if (typeof sha !== "string") {
      return { kind: "failed", step: "commit", status: made.status };
    }
    head = sha;
  }
  const ref = `heads/${input.branch}`;
  const existing = await call(deps, token, "GET", `${repo}/git/ref/${ref}`, null);
  const moved =
    existing.status === 404
      ? await call(deps, token, "POST", `${repo}/git/refs`, { ref: `refs/${ref}`, sha: head })
      : await call(deps, token, "PATCH", `${repo}/git/refs/${ref}`, { sha: head, force: false });
  if (moved.status !== 200 && moved.status !== 201) {
    return { kind: "failed", step: "move_branch", status: moved.status };
  }
  return { kind: "pushed", headSha: head };
}

export async function pushFromCheckpoint(
  deps: GitHubAppDeps,
  input: CheckpointPushInput,
): Promise<CheckpointPushOutcome> {
  const ran = await withInstallationToken(
    deps,
    {
      installationId: input.installationId,
      repositoryIds: [input.repositoryId],
      permissions: { contents: "write" },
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
