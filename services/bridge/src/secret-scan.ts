/**
 * Looks for the exact secret values a sandbox was given in a fixed set of
 * directories: after setup, before the harness starts, and before any
 * snapshot (record 08). The root supervisor runs it, so permissions hide
 * nothing. It never follows a symbolic link, reads each inode once, matches
 * file names as well as contents, and stops at a byte, entry, and time budget;
 * running out is a failed scan, never a clean one.
 *
 * Exact match only, like the redactors: an encoded or split copy of a value
 * passes. It reports at most a few paths, never a value or the bytes around it.
 *
 * Pure apart from the `ScanFs` it is given, so the supervisor and the local
 * supervisor scan with the same code and the tests run it on a fake tree.
 */

export type ScanEntry =
  | { readonly kind: "file"; readonly size: number; readonly inode: string }
  | { readonly kind: "directory"; readonly inode: string }
  /** A link, socket, device, or pipe: never read or followed. */
  | { readonly kind: "other" };

export interface ScanFs {
  /** `null` when the path vanished meanwhile; throws on any other failure. */
  lstat(path: string): ScanEntry | null;
  /** `null` when the directory vanished meanwhile; throws on any other failure. */
  readdir(path: string): readonly string[] | null;
  /**
   * Hands the file's bytes to `onChunk` in order, stopping early when it
   * answers `false`. `false` when the file vanished meanwhile; throws on any
   * other failure.
   */
  readChunks(path: string, onChunk: (chunk: Uint8Array) => boolean): boolean;
  nowMs(): number;
}

export interface ScanBudget {
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly maxMs: number;
}

/** Enough for a work tree with its dependencies and a package cache; a larger tree is not snapshotted. */
export const SCAN_BUDGET: ScanBudget = {
  maxBytes: 4 * 1024 * 1024 * 1024,
  maxEntries: 2_000_000,
  maxMs: 120_000,
};

/** How many matching paths a scan names; the count says how many more there were. */
export const MAX_REPORTED_PATHS = 5;
/** A reported path is the agent's or the repository's text, so it is bounded. */
export const MAX_REPORTED_PATH_CHARS = 200;

export type ScanFailure = "too_large" | "timed_out" | "unreadable";

export type ScanOutcome =
  | { readonly kind: "clean"; readonly files: number; readonly bytes: number }
  | {
      readonly kind: "found";
      readonly paths: readonly string[];
      /** Every path that held a value, the reported ones included. */
      readonly count: number;
      readonly files: number;
      readonly bytes: number;
    }
  | {
      readonly kind: "failed";
      readonly reason: ScanFailure;
      readonly files: number;
      readonly bytes: number;
    };

class Stop extends Error {
  constructor(readonly reason: ScanFailure) {
    super(reason);
  }
}

function clip(path: string): string {
  return path.length > MAX_REPORTED_PATH_CHARS
    ? `${path.slice(0, MAX_REPORTED_PATH_CHARS)}…`
    : path;
}

/** Whether `haystack` holds `needle` at any offset. */
function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > haystack.length) {
    return false;
  }
  const first = needle[0];
  const last = haystack.length - needle.length;
  outer: for (let index = haystack.indexOf(first as number); index !== -1 && index <= last; ) {
    for (let offset = 1; offset < needle.length; offset += 1) {
      if (haystack[index + offset] !== needle[offset]) {
        index = haystack.indexOf(first as number, index + 1);
        continue outer;
      }
    }
    return true;
  }
  return false;
}

function joined(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length === 0) {
    return right;
  }
  const both = new Uint8Array(left.length + right.length);
  both.set(left, 0);
  both.set(right, left.length);
  return both;
}

/**
 * Scans `roots` for any of `values`. A root that does not exist is skipped;
 * an entry that vanishes mid-scan is skipped; anything else that cannot be
 * read fails the scan.
 */
export function scanForSecrets(
  fs: ScanFs,
  roots: readonly string[],
  values: readonly string[],
  budget: ScanBudget = SCAN_BUDGET,
): ScanOutcome {
  const encoder = new TextEncoder();
  const needles = [...new Set(values)].filter((value) => value.length > 0);
  if (needles.length === 0) {
    return { kind: "clean", files: 0, bytes: 0 };
  }
  const encoded = needles.map((value) => encoder.encode(value));
  const overlap = Math.max(...encoded.map((needle) => needle.length)) - 1;
  const startedMs = fs.nowMs();
  const seen = new Set<string>();
  const matched: string[] = [];
  let files = 0;
  let bytes = 0;
  let entries = 0;

  const tick = (): void => {
    entries += 1;
    if (entries > budget.maxEntries) {
      throw new Stop("too_large");
    }
    if (fs.nowMs() - startedMs > budget.maxMs) {
      throw new Stop("timed_out");
    }
  };

  const fileHolds = (path: string): boolean => {
    let carried: Uint8Array = new Uint8Array(0);
    let found = false;
    const present = fs.readChunks(path, (chunk) => {
      bytes += chunk.length;
      if (bytes > budget.maxBytes) {
        throw new Stop("too_large");
      }
      if (fs.nowMs() - startedMs > budget.maxMs) {
        throw new Stop("timed_out");
      }
      // The tail of the last chunk rides along, so a value split across two
      // reads is still found.
      const window = joined(carried, chunk);
      if (encoded.some((needle) => contains(window, needle))) {
        found = true;
        return false;
      }
      // A copy: the reader may reuse its buffer for the next chunk, and a
      // Buffer's `slice` is a view.
      carried =
        overlap > 0
          ? Uint8Array.from(window.subarray(Math.max(0, window.length - overlap)))
          : new Uint8Array(0);
      return true;
    });
    return present && found;
  };

  const visit = (path: string, name: string): void => {
    tick();
    const entry = fs.lstat(path);
    if (entry === null || entry.kind === "other") {
      return;
    }
    const nameHolds = needles.some((value) => name.includes(value));
    if (entry.kind === "directory") {
      if (seen.has(entry.inode)) {
        return;
      }
      seen.add(entry.inode);
      if (nameHolds) {
        matched.push(path);
      }
      const children = fs.readdir(path);
      for (const child of children ?? []) {
        visit(`${path}/${child}`, child);
      }
      return;
    }
    if (seen.has(entry.inode)) {
      return;
    }
    seen.add(entry.inode);
    files += 1;
    if (nameHolds || fileHolds(path)) {
      matched.push(path);
    }
  };

  try {
    for (const root of roots) {
      visit(root, "");
    }
  } catch (error) {
    return {
      kind: "failed",
      reason: error instanceof Stop ? error.reason : "unreadable",
      files,
      bytes,
    };
  }
  if (matched.length === 0) {
    return { kind: "clean", files, bytes };
  }
  return {
    kind: "found",
    paths: matched.slice(0, MAX_REPORTED_PATHS).map(clip),
    count: matched.length,
    files,
    bytes,
  };
}
