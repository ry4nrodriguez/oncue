/**
 * Record 07's Update from base, the Git half: everything happens in the
 * bridge's own Git (the checkpoint scratch), never the agent's `.git`, and
 * nothing is pushed. The interpreter applies the returned patch to the work
 * tree as the agent user.
 *
 * The work tree is snapshotted on the agent's chain first (S), so the patch
 * from S to the result applies to the tree exactly as it is. Then the base
 * branch's tip (B) is fetched, and:
 * - B already in S: up to date, nothing changes.
 * - S in B's history: the branch moves to B (fast-forward).
 * - otherwise `merge-tree` merges them; a clean merge is committed with
 *   parents [S, B], the owner as author and OnCue as committer; a merge with
 *   conflicts is applied with its markers and left for the agent or the
 *   person, and the next commit made gets B as its second parent.
 */

import { SNAPSHOT_TIMEOUT_MS } from "./checkpoint";
import type { CommitIdentity } from "./commit-identity";
import {
  commitTreeWithParents,
  fetchBase,
  type GitIo,
  isAncestorIn,
  mergeTrees,
  patchBetween,
  snapshot,
} from "./git";

export interface BaseUpdateInput {
  readonly workTree: string;
  readonly scratchDir: string;
  /** The agent's chain tip, or the durable head when it has no commits this generation. */
  readonly parentSha: string;
  readonly baseBranch: string;
  readonly token: string;
  readonly cloneUrl: string;
  /** The session owner, author of the snapshot and merge commits; OnCue when absent. */
  readonly author?: CommitIdentity | undefined;
}

export type BaseUpdateResult =
  | { readonly kind: "up_to_date"; readonly baseSha: string }
  /**
   * The work tree takes `patch`; the chain's new tip is `headSha`. For
   * `conflicts`, `headSha` is the snapshot S and `files` hold markers.
   */
  | {
      readonly kind: "merged" | "fast_forwarded" | "conflicts";
      readonly baseSha: string;
      readonly headSha: string;
      readonly patch: string;
      readonly files: readonly string[];
    }
  | {
      readonly kind: "failed";
      readonly failure: "fetch_failed" | "merge_failed";
      readonly baseSha: string | null;
    };

export function baseMergeMessage(baseBranch: string): string {
  return `Merge ${baseBranch} into the branch`;
}

export async function runBaseUpdate(input: BaseUpdateInput, io: GitIo): Promise<BaseUpdateResult> {
  const { workTree, scratchDir, baseBranch } = input;
  const author = input.author === undefined ? {} : { author: input.author };
  const snapped = await snapshot(
    workTree,
    scratchDir,
    input.parentSha,
    `Save the work before updating from ${baseBranch}`,
    io,
    { timeoutMs: SNAPSHOT_TIMEOUT_MS, ...author },
  );
  if (snapped.kind === "failed") {
    await io.revoke(input.token);
    return { kind: "failed", failure: "merge_failed", baseSha: null };
  }
  const ours = snapped.kind === "unchanged" ? input.parentSha : snapped.sha;
  const fetched = await fetchBase(
    input.token,
    input.cloneUrl,
    baseBranch,
    workTree,
    scratchDir,
    io,
  );
  if (fetched.kind === "failed") {
    return { kind: "failed", failure: "fetch_failed", baseSha: null };
  }
  const base = fetched.sha;
  if (await isAncestorIn(workTree, scratchDir, base, ours, io)) {
    return { kind: "up_to_date", baseSha: base };
  }
  let kind: "merged" | "fast_forwarded" | "conflicts";
  let target: string;
  let headSha: string;
  let files: readonly string[] = [];
  if (await isAncestorIn(workTree, scratchDir, ours, base, io)) {
    kind = "fast_forwarded";
    target = base;
    headSha = base;
  } else {
    const merged = await mergeTrees(ours, base, workTree, scratchDir, io);
    if (merged.kind === "failed") {
      return { kind: "failed", failure: "merge_failed", baseSha: base };
    }
    if (merged.kind === "conflicts") {
      kind = "conflicts";
      target = merged.tree;
      headSha = ours;
      files = merged.files;
    } else {
      const commit = await commitTreeWithParents(
        workTree,
        scratchDir,
        merged.tree,
        [ours, base],
        baseMergeMessage(baseBranch),
        io,
        ...(input.author === undefined ? [] : [input.author]),
      );
      if (commit === null) {
        return { kind: "failed", failure: "merge_failed", baseSha: base };
      }
      kind = "merged";
      target = commit;
      headSha = commit;
    }
  }
  const patch = await patchBetween(ours, target, workTree, scratchDir, io);
  if (patch.kind === "failed") {
    return { kind: "failed", failure: "merge_failed", baseSha: base };
  }
  return { kind, baseSha: base, headSha, patch: patch.patch, files };
}
