// Types for `snapshot-boundary.mjs`, which the actor-boundary check runs as
// plain JavaScript and the web package's tests import.

export const WHOLE_FILESYSTEM_CALLS: readonly string[];
export const SNAPSHOT_CALLERS: readonly string[];
export function forbiddenSnapshotRoots(verificationRoot: string): readonly string[];
export function snapshotDirectoryOf(imagesPy: string): string | null;
export function restoreDirectoryOf(imagesPy: string): string | null;
export function bridgeRestoreDirOf(protocolTs: string): string | null;
export function verificationRootOf(protocolTs: string): string | null;
export function snapshotDirectoryRefusal(
  directory: string | null,
  verificationRoot: string,
): string | null;
