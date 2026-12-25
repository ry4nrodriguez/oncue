/**
 * The filesystem `scanForSecrets` reads in a sandbox and in the local
 * supervisor: synchronous, never following a link, and treating an entry that
 * vanished as gone rather than as a failure.
 */

import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import type { ScanEntry, ScanFs } from "./secret-scan";

/** One read's size: large enough to keep a node_modules scan quick. */
export const SCAN_CHUNK_BYTES = 1024 * 1024;

function vanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function nodeScanFs(now: () => number = Date.now): ScanFs {
  return {
    nowMs: now,
    lstat(path): ScanEntry | null {
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(path);
      } catch (error) {
        if (vanished(error)) {
          return null;
        }
        throw error;
      }
      const inode = `${stat.dev}:${stat.ino}`;
      if (stat.isDirectory()) {
        return { kind: "directory", inode };
      }
      if (stat.isFile()) {
        return { kind: "file", size: stat.size, inode };
      }
      return { kind: "other" };
    },
    readdir(path) {
      try {
        return readdirSync(path);
      } catch (error) {
        if (vanished(error)) {
          return null;
        }
        throw error;
      }
    },
    readChunks(path, onChunk) {
      let fd: number;
      try {
        // `O_NOFOLLOW`: a file swapped for a link after the `lstat` is refused.
        fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      } catch (error) {
        if (vanished(error)) {
          return false;
        }
        throw error;
      }
      try {
        const buffer = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
        for (;;) {
          const read = readSync(fd, buffer, 0, buffer.length, null);
          if (read === 0) {
            return true;
          }
          if (!onChunk(buffer.subarray(0, read))) {
            return true;
          }
        }
      } finally {
        closeSync(fd);
      }
    },
  };
}
