/**
 * Checkpoints over `git.ts`; never throws. A checkpoint is a snapshot, then
 * `pushExact` under a push grant, or `patchBetween` when there is none or the
 * push did not land. The interpreter keeps any patch bytes and the reducer
 * hears only their size (record 03).
 *
 * Every token that enters here leaves revoked, whether or not it was used.
 * Upload and restore tokens are single-use bearers and are never stored.
 */

import { createHash } from "node:crypto";
import type { CommitIdentity } from "./commit-identity";
import {
  checkpointRefFor,
  commitTreeWithParents,
  type GitIo,
  isAncestorIn,
  type PushFailureReason,
  type PushGrant,
  patchBetween,
  pushExact,
  type SingleUse,
  type SnapshotFailure,
  sameTreeIn,
  snapshot,
} from "./git";

export interface CheckpointInput {
  readonly workTree: string;
  readonly scratchDir: string;
  /**
   * The last commit known to be on GitHub, on the task branch or at the hidden
   * ref: the clone's verified head, or the last checkpoint pushed to either.
   */
  readonly durableHeadSha: string;
  /**
   * The newest commit the task branch is known to hold, or the commit the
   * session began at while nothing has been pushed to it. A push to the branch
   * is compared with it and scanned from it, so work only the hidden ref holds
   * is still pushed. Absent means the durable head.
   */
  readonly branchHeadSha?: string | undefined;
  /**
   * The agent's latest `git_commit` of this generation, else the durable head
   * (record 07). The chain from the durable head is what gets pushed or bundled.
   */
  readonly parentSha: string;
  /** The session's task branch, or null until the first push's grant names it. */
  readonly sessionBranch: string | null;
  /** The branch the sandbox cloned: the base branch until the task branch is named. Never a push target. */
  readonly cloneBranch: string | null;
  /** For the commit message only. */
  readonly reason: string;
  /** A publish's own commit message. Absent for the object's checkpoints, which are named after their reason. */
  readonly message?: string | undefined;
  /** A publish commit's author, the session owner; absent keeps OnCue (record 07). */
  readonly author?: CommitIdentity | undefined;
  readonly pushGrant: SingleUse<PushGrant> | null;
  /**
   * Given while the session holds development secrets: names the files whose
   * changes hold a value, and the checkpoint then publishes nothing at all.
   */
  readonly secretPathsIn?: ((patch: string) => readonly string[]) | undefined;
  /**
   * Given with a checkpoint grant (record 07): save to the session's hidden
   * ref instead of its branch. `previousSha` is the last checkpoint there, kept
   * as a second parent so the ref only moves forward.
   */
  readonly checkpointRef?: { readonly sessionId: string; readonly previousSha: string | null };
  /** A publish's further parents: a pending update from base's commit (record 07). */
  readonly extraParents?: readonly string[] | undefined;
}

/** Why the checkpoint ended as a bundle or a bare commit instead of a push. */
export type PushSkipped =
  | { readonly kind: "no_grant" }
  | { readonly kind: "grant_spent" }
  | { readonly kind: "refused"; readonly reason: "ref_mismatch" }
  | { readonly kind: "push_failed"; readonly reason: PushFailureReason }
  /**
   * The changes hold a supplied development secret, or could not be read to be
   * checked. Nothing leaves the sandbox: a branch is public to everyone who
   * can read the repository, and a bundle is stored outside it.
   */
  | {
      readonly kind: "withheld";
      readonly reason: "secret_in_changes" | "secret_scan_failed";
      readonly paths: readonly string[];
    };

export type CheckpointResult =
  | { readonly kind: "failed"; readonly detail: SnapshotFailure }
  | { readonly kind: "unchanged"; readonly headSha: string }
  | { readonly kind: "pushed"; readonly headSha: string; readonly tokenRevoked: boolean }
  /**
   * At the hidden ref: `headSha` is the checkpoint commit there, `chainSha` the
   * agent's chain tip it sits on. `pushed` is false when the ref already held
   * this work and nothing was sent.
   */
  | {
      readonly kind: "checkpoint_saved";
      readonly headSha: string;
      readonly chainSha: string;
      readonly ref: string;
      readonly pushed: boolean;
    }
  | {
      readonly kind: "bundled";
      readonly headSha: string;
      readonly patch: string;
      readonly pushOutcome: PushSkipped;
    }
  /** Committed into the scratch objects and neither pushed nor bundled: the commit lives only in this sandbox. */
  | {
      readonly kind: "committed_only";
      readonly headSha: string;
      readonly pushOutcome: PushSkipped;
    };

function describePushSkipped(skipped: PushSkipped): string {
  switch (skipped.kind) {
    case "no_grant":
    case "grant_spent":
      return skipped.kind;
    case "refused":
    case "push_failed":
    case "withheld":
      // Never the paths: a log line is not where a file's name is reported.
      return `${skipped.kind} (${skipped.reason})`;
  }
}

/**
 * One log line for a checkpoint's outcome, built only from fixed categories
 * and a short commit id: never git's own text, a path, or a token.
 */
export function describeCheckpoint(result: CheckpointResult): string {
  switch (result.kind) {
    case "failed":
      return `checkpoint failed: ${result.detail}`;
    case "unchanged":
      return `checkpoint unchanged at ${result.headSha.slice(0, 8)}`;
    case "pushed":
      return `checkpoint pushed ${result.headSha.slice(0, 8)}; token revoked: ${result.tokenRevoked}`;
    case "checkpoint_saved":
      return result.pushed
        ? `checkpoint saved at the hidden ref as ${result.headSha.slice(0, 8)}`
        : `checkpoint unchanged at the hidden ref ${result.headSha.slice(0, 8)}`;
    case "bundled":
      return `checkpoint ${result.headSha.slice(0, 8)} bundled as a patch; push: ${describePushSkipped(result.pushOutcome)}`;
    case "committed_only":
      return `checkpoint ${result.headSha.slice(0, 8)} committed only; push: ${describePushSkipped(result.pushOutcome)}`;
  }
}

/**
 * A checkpoint's snapshot of the whole work tree. A tree with a huge untracked
 * directory can make `git add -A` run long; past this the checkpoint fails
 * rather than holding the stop it belongs to.
 */
export const SNAPSHOT_TIMEOUT_MS = 5 * 60_000;
/**
 * One artifact PUT or GET, body included. An artifact is at most 25 MiB, so
 * this allows well under half a megabyte a second; a hung transfer would
 * otherwise block a prompt's attachments or a restore forever.
 */
export const ARTIFACT_TRANSFER_TIMEOUT_MS = 60_000;

export function checkpointMessage(reason: string): string {
  return `OnCue checkpoint (${reason})`;
}

/** A grant the snapshot made unnecessary still holds a live token; take it and revoke it. */
async function revokeUnused(grant: SingleUse<PushGrant> | null, io: GitIo): Promise<void> {
  const taken = grant?.take();
  if (taken !== undefined && taken.kind === "taken") {
    await io.revoke(taken.value.token);
  }
}

export async function runCheckpoint(input: CheckpointInput, io: GitIo): Promise<CheckpointResult> {
  const { workTree, scratchDir, parentSha, durableHeadSha } = input;
  const snapped = await snapshot(
    workTree,
    scratchDir,
    parentSha,
    input.message ?? checkpointMessage(input.reason),
    io,
    {
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      ...(input.author === undefined ? {} : { author: input.author }),
      ...(input.extraParents === undefined || input.extraParents.length === 0
        ? {}
        : { extraParents: input.extraParents }),
    },
  );
  if (snapped.kind === "failed") {
    await revokeUnused(input.pushGrant, io);
    return { kind: "failed", detail: snapped.detail };
  }
  // A tree unchanged since the agent's last commit still has that commit to
  // push; only a tree unchanged since the durable head has nothing.
  const headSha = snapped.kind === "unchanged" ? parentSha : snapped.sha;
  const previous = input.checkpointRef?.previousSha ?? null;
  if (
    input.checkpointRef !== undefined &&
    previous !== null &&
    (await sameTreeIn(workTree, scratchDir, headSha, previous, io)) &&
    (await isAncestorIn(workTree, scratchDir, parentSha, previous, io))
  ) {
    // The hidden ref already holds this tree on this chain.
    await revokeUnused(input.pushGrant, io);
    return {
      kind: "checkpoint_saved",
      headSha: previous,
      chainSha: parentSha,
      ref: checkpointRefFor(input.checkpointRef.sessionId),
      pushed: false,
    };
  }
  // A push to the branch sends everything the branch lacks. A commit the
  // hidden ref already holds is durable, and the branch still has not got it.
  const toBranch = input.pushGrant !== null && input.checkpointRef === undefined;
  const sinceSha = toBranch ? (input.branchHeadSha ?? durableHeadSha) : durableHeadSha;
  if (headSha === sinceSha) {
    await revokeUnused(input.pushGrant, io);
    return { kind: "unchanged", headSha };
  }

  // Read before anything is published, when there is something to look for,
  // and over all of what would be published.
  let scanned: Awaited<ReturnType<typeof patchBetween>> | null = null;
  if (input.secretPathsIn !== undefined) {
    scanned = await patchBetween(sinceSha, headSha, workTree, scratchDir, io);
    const paths = scanned.kind === "ok" ? input.secretPathsIn(scanned.patch) : [];
    if (scanned.kind === "failed" || paths.length > 0) {
      await revokeUnused(input.pushGrant, io);
      return {
        kind: "committed_only",
        headSha,
        pushOutcome: {
          kind: "withheld",
          reason: scanned.kind === "failed" ? "secret_scan_failed" : "secret_in_changes",
          paths,
        },
      };
    }
  }

  let pushOutcome: PushSkipped = { kind: "no_grant" };
  if (input.pushGrant !== null && input.checkpointRef !== undefined) {
    const sessionId = input.checkpointRef.sessionId;
    // The previous checkpoint stays reachable as a second parent unless the
    // chain already holds it, so the push is a fast-forward and never forced.
    const keepsPrevious =
      previous === null || (await isAncestorIn(workTree, scratchDir, previous, headSha, io));
    const checkpointSha = keepsPrevious
      ? headSha
      : await commitTreeWithParents(
          workTree,
          scratchDir,
          headSha,
          [parentSha, previous],
          checkpointMessage(input.reason),
          io,
        );
    if (checkpointSha === null) {
      await revokeUnused(input.pushGrant, io);
      pushOutcome = { kind: "push_failed", reason: "unknown" };
    } else {
      const pushed = await pushExact(
        input.pushGrant,
        checkpointSha,
        input.sessionBranch,
        workTree,
        scratchDir,
        io,
        input.cloneBranch,
        sessionId,
      );
      if (pushed.kind === "pushed") {
        return {
          kind: "checkpoint_saved",
          headSha: checkpointSha,
          chainSha: parentSha,
          ref: checkpointRefFor(sessionId),
          pushed: true,
        };
      }
      pushOutcome =
        pushed.kind === "grant_spent"
          ? { kind: "grant_spent" }
          : pushed.kind === "refused"
            ? { kind: "refused", reason: pushed.reason }
            : { kind: "push_failed", reason: pushed.reason };
    }
  } else if (input.pushGrant !== null) {
    const pushed = await pushExact(
      input.pushGrant,
      headSha,
      input.sessionBranch,
      workTree,
      scratchDir,
      io,
      input.cloneBranch,
    );
    switch (pushed.kind) {
      case "pushed":
        return { kind: "pushed", headSha, tokenRevoked: pushed.tokenRevoked };
      case "grant_spent":
        pushOutcome = { kind: "grant_spent" };
        break;
      case "refused":
        pushOutcome = { kind: "refused", reason: pushed.reason };
        break;
      case "push_failed":
        pushOutcome = { kind: "push_failed", reason: pushed.reason };
        break;
    }
  }

  if (headSha === durableHeadSha) {
    // The branch did not take it, and GitHub already holds this commit at the
    // hidden ref: there is nothing a bundle would add.
    return { kind: "committed_only", headSha, pushOutcome };
  }
  // A bundle is applied on top of the durable head, so it is measured from
  // there even when the scan read a longer range.
  const patch =
    (sinceSha === durableHeadSha ? scanned : null) ??
    (await patchBetween(durableHeadSha, headSha, workTree, scratchDir, io));
  if (patch.kind === "failed") {
    return { kind: "committed_only", headSha, pushOutcome };
  }
  return { kind: "bundled", headSha, patch: patch.patch, pushOutcome };
}

export interface UploadRequest {
  readonly url: string;
  /** The upload grant's bearer. Used for this one request and dropped. */
  readonly token: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly sha256: string;
}

export interface UploadResult {
  readonly ok: boolean;
  /** Null when the request never got an answer. */
  readonly status: number | null;
}

export const UPLOAD_CHECKSUM_HEADER = "x-oncue-sha256";

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `PUT url` with the bearer, the type, the length, and the checksum. 201 is the only success. Never rejects. */
export async function uploadArtifact(
  request: UploadRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<UploadResult> {
  try {
    const response = await fetchImpl(request.url, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${request.token}`,
        "content-type": request.contentType,
        "content-length": String(request.bytes.byteLength),
        [UPLOAD_CHECKSUM_HEADER]: request.sha256,
      },
      body: request.bytes,
      signal: AbortSignal.timeout(ARTIFACT_TRANSFER_TIMEOUT_MS),
    });
    return { ok: response.status === 201, status: response.status };
  } catch {
    return { ok: false, status: null };
  }
}

export interface DownloadRequest {
  readonly url: string;
  readonly token: string;
}

export type DownloadResult =
  | { readonly kind: "ok"; readonly bytes: Buffer }
  | { readonly kind: "failed"; readonly status: number | null };

/** `GET url` with the bearer, the body read within the same bound. Never rejects. */
export async function downloadRestore(
  request: DownloadRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<DownloadResult> {
  try {
    const response = await fetchImpl(request.url, {
      method: "GET",
      headers: { authorization: `Bearer ${request.token}` },
      signal: AbortSignal.timeout(ARTIFACT_TRANSFER_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      return { kind: "failed", status: response.status };
    }
    return { kind: "ok", bytes: Buffer.from(await response.arrayBuffer()) };
  } catch {
    return { kind: "failed", status: null };
  }
}

/** The interpreter's seam for the two HTTP calls, so a test hands in a fake without a fake `fetch`. */
export interface ArtifactIo {
  readonly upload: (request: UploadRequest) => Promise<UploadResult>;
  readonly download: (request: DownloadRequest) => Promise<DownloadResult>;
}

export function fetchArtifactIo(fetchImpl: typeof fetch = fetch): ArtifactIo {
  return {
    upload: (request) => uploadArtifact(request, fetchImpl),
    download: (request) => downloadRestore(request, fetchImpl),
  };
}
