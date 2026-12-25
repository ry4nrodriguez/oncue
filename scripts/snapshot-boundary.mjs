// The rules `check-actor-boundary.mjs` holds for workspace snapshots (record
// 08, "Environment snapshots"), as pure functions over file text, so they are
// tested without the repository.

/** Calls that would copy a sandbox's whole filesystem, secrets included. */
export const WHOLE_FILESYSTEM_CALLS = ["snapshot_filesystem", "createCheckpoint"];

/** Worker files allowed to call `snapshotWorkspace`, beside the drivers. */
export const SNAPSHOT_CALLERS = ["apps/web/worker/session/object/environment-snapshots.ts"];

/**
 * Directories a snapshot may never reach, as itself, an ancestor, or a
 * descendant: the supervisor's state (`VERIFICATION_ROOT`, which holds the
 * secrets), the bridge's, every home directory, and the root.
 */
export function forbiddenSnapshotRoots(verificationRoot) {
  return ["/", verificationRoot, "/opt/oncue", "/home", "/root", "/etc", "/proc", "/var/lib"];
}

/** `SNAPSHOT_DIRECTORY = "..."` in `images.py`, or null when it is missing or not a plain string. */
export function snapshotDirectoryOf(imagesPy) {
  const match = /^SNAPSHOT_DIRECTORY = "([^"]+)"$/m.exec(imagesPy);
  return match === null ? null : match[1];
}

/** `RESTORE_DIRECTORY = "..."` in `images.py`, or null. */
export function restoreDirectoryOf(imagesPy) {
  const match = /^RESTORE_DIRECTORY = "([^"]+)"$/m.exec(imagesPy);
  return match === null ? null : match[1];
}

/** `RESTORE_DIR = "..."` in `supervisor-protocol.ts`, or null. */
export function bridgeRestoreDirOf(protocolTs) {
  const match = /^export const RESTORE_DIR = "([^"]+)";$/m.exec(protocolTs);
  return match === null ? null : match[1];
}

/** `VERIFICATION_ROOT = "..."` in `supervisor-protocol.ts`, or null. */
export function verificationRootOf(protocolTs) {
  const match = /^export const VERIFICATION_ROOT = "([^"]+)";$/m.exec(protocolTs);
  return match === null ? null : match[1];
}

function normalized(path) {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/** Why `directory` may not be snapshotted, or null when it may. */
export function snapshotDirectoryRefusal(directory, verificationRoot) {
  if (directory === null) {
    return "images.py has no plain SNAPSHOT_DIRECTORY string";
  }
  if (!directory.startsWith("/") || directory.split("/").includes("..")) {
    return `${directory} is not an absolute path without ..`;
  }
  const dir = normalized(directory);
  for (const root of forbiddenSnapshotRoots(verificationRoot)) {
    const forbidden = normalized(root);
    if (dir === forbidden) {
      return `${dir} is ${forbidden}`;
    }
    // Everything is under `/`, which is forbidden only as itself.
    if (forbidden === "/") {
      continue;
    }
    if (forbidden.startsWith(`${dir}/`)) {
      return `${dir} contains ${forbidden}`;
    }
    if (dir.startsWith(`${forbidden}/`)) {
      return `${dir} is inside ${forbidden}`;
    }
  }
  return null;
}
