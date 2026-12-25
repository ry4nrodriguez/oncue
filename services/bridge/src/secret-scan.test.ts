import { describe, expect, it } from "vitest";
import {
  MAX_REPORTED_PATH_CHARS,
  MAX_REPORTED_PATHS,
  type ScanBudget,
  type ScanEntry,
  type ScanFs,
  scanForSecrets,
} from "./secret-scan";

const VALUE = "planted-value-7f3a91";

type Node =
  | { readonly kind: "file"; readonly text: string; readonly inode?: string }
  | {
      readonly kind: "dir";
      readonly children: Readonly<Record<string, Node>>;
      readonly inode?: string;
    }
  | { readonly kind: "link" }
  | { readonly kind: "unreadable" };

/** A tree in memory, read in chunks of `chunkBytes`, with a clock that moves `stepMs` per call. */
function fakeFs(
  tree: Readonly<Record<string, Node>>,
  options: { readonly chunkBytes?: number; readonly stepMs?: number } = {},
): ScanFs & { readonly reads: string[] } {
  const reads: string[] = [];
  let clock = 0;
  let inode = 0;
  const inodes = new Map<Node, string>();
  const inodeOf = (node: Node & { readonly inode?: string }): string => {
    if (node.inode !== undefined) {
      return node.inode;
    }
    let found = inodes.get(node);
    if (found === undefined) {
      inode += 1;
      found = String(inode);
      inodes.set(node, found);
    }
    return found;
  };
  const find = (path: string): Node | undefined => {
    const [root, ...rest] = path.split("/").filter((part) => part !== "");
    let node: Node | undefined = root === undefined ? undefined : tree[`/${root}`];
    for (const part of rest) {
      node = node?.kind === "dir" ? node.children[part] : undefined;
    }
    return node;
  };
  return {
    reads,
    nowMs: () => {
      clock += options.stepMs ?? 0;
      return clock;
    },
    lstat(path): ScanEntry | null {
      const node = find(path);
      if (node === undefined) {
        return null;
      }
      if (node.kind === "link") {
        return { kind: "other" };
      }
      if (node.kind === "dir") {
        return { kind: "directory", inode: inodeOf(node) };
      }
      return {
        kind: "file",
        size: node.kind === "file" ? node.text.length : 0,
        inode: inodeOf(node),
      };
    },
    readdir(path) {
      const node = find(path);
      return node?.kind === "dir" ? Object.keys(node.children) : null;
    },
    readChunks(path, onChunk) {
      const node = find(path);
      if (node === undefined) {
        return false;
      }
      if (node.kind === "unreadable") {
        throw new Error("EIO");
      }
      if (node.kind !== "file") {
        return false;
      }
      reads.push(path);
      const bytes = new TextEncoder().encode(node.text);
      const size = options.chunkBytes ?? 1024 * 1024;
      for (let offset = 0; offset < bytes.length; offset += size) {
        if (!onChunk(bytes.slice(offset, offset + size))) {
          break;
        }
      }
      return true;
    },
  };
}

const file = (text: string): Node => ({ kind: "file", text });
const dir = (children: Record<string, Node>): Node => ({ kind: "dir", children });

describe("scanForSecrets", () => {
  it("is clean when no value appears, and counts what it read", () => {
    const fs = fakeFs({
      "/workspace": dir({ "a.txt": file("hello"), sub: dir({ "b.txt": file("world") }) }),
    });
    expect(scanForSecrets(fs, ["/workspace"], [VALUE])).toEqual({
      kind: "clean",
      files: 2,
      bytes: 10,
    });
  });

  it("names a file that holds a value, and never the value", () => {
    const fs = fakeFs({
      "/workspace": dir({ ".env": file(`STRIPE_KEY=${VALUE}\n`), "ok.txt": file("fine") }),
    });
    const outcome = scanForSecrets(fs, ["/workspace"], [VALUE]);
    expect(outcome).toMatchObject({ kind: "found", paths: ["/workspace/.env"], count: 1 });
    expect(JSON.stringify(outcome)).not.toContain(VALUE);
  });

  it("finds a value split across two reads", () => {
    const fs = fakeFs(
      { "/workspace": dir({ "big.bin": file(`${"x".repeat(5)}${VALUE}${"y".repeat(5)}`) }) },
      { chunkBytes: 8 },
    );
    expect(scanForSecrets(fs, ["/workspace"], [VALUE])).toMatchObject({ kind: "found" });
  });

  it("finds a value in a file or directory name", () => {
    const fs = fakeFs({
      "/workspace": dir({ [`cache-${VALUE}`]: dir({}), [`note-${VALUE}.txt`]: file("") }),
    });
    expect(scanForSecrets(fs, ["/workspace"], [VALUE])).toMatchObject({ kind: "found", count: 2 });
  });

  it("never follows a link, so a link to a secret file is not read", () => {
    const fs = fakeFs({ "/workspace": dir({ "secret-link": { kind: "link" } }) });
    expect(scanForSecrets(fs, ["/workspace"], [VALUE])).toEqual({
      kind: "clean",
      files: 0,
      bytes: 0,
    });
  });

  it("reads a file reached by two hard links once", () => {
    const shared: Node = { kind: "file", text: "same", inode: "77" };
    const fs = fakeFs({ "/workspace": dir({ one: shared, two: shared }) });
    scanForSecrets(fs, ["/workspace"], [VALUE]);
    expect(fs.reads).toEqual(["/workspace/one"]);
  });

  it("skips a root that does not exist, and scans nothing without values", () => {
    const fs = fakeFs({ "/workspace": dir({ "a.txt": file(VALUE) }) });
    expect(scanForSecrets(fs, ["/missing"], [VALUE])).toMatchObject({ kind: "clean" });
    expect(scanForSecrets(fs, ["/workspace"], [])).toEqual({ kind: "clean", files: 0, bytes: 0 });
    expect(scanForSecrets(fs, ["/workspace"], [""])).toMatchObject({ kind: "clean", files: 0 });
    expect(fs.reads).toEqual([]);
  });

  it("names at most a few paths, clipped, and counts the rest", () => {
    const children: Record<string, Node> = {};
    for (let index = 0; index < MAX_REPORTED_PATHS + 3; index += 1) {
      children[`${"n".repeat(MAX_REPORTED_PATH_CHARS)}${index}`] = file(VALUE);
    }
    const outcome = scanForSecrets(fakeFs({ "/w": dir(children) }), ["/w"], [VALUE]);
    expect(outcome).toMatchObject({ kind: "found", count: MAX_REPORTED_PATHS + 3 });
    if (outcome.kind !== "found") {
      throw new Error("expected found");
    }
    expect(outcome.paths).toHaveLength(MAX_REPORTED_PATHS);
    for (const path of outcome.paths) {
      expect(path.length).toBeLessThanOrEqual(MAX_REPORTED_PATH_CHARS + 1);
    }
  });

  it.each<[string, ScanBudget, { readonly stepMs?: number }, string]>([
    ["more bytes than the budget", { maxBytes: 4, maxEntries: 100, maxMs: 1000 }, {}, "too_large"],
    [
      "more entries than the budget",
      { maxBytes: 1000, maxEntries: 2, maxMs: 1000 },
      {},
      "too_large",
    ],
    [
      "longer than the budget",
      { maxBytes: 1000, maxEntries: 100, maxMs: 5 },
      { stepMs: 3 },
      "timed_out",
    ],
  ])("fails, never passes, on %s", (_name, budget, clock, reason) => {
    const fs = fakeFs(
      { "/w": dir({ a: file("hello"), b: file("world"), c: dir({ d: file("!") }) }) },
      clock,
    );
    expect(scanForSecrets(fs, ["/w"], [VALUE], budget)).toMatchObject({ kind: "failed", reason });
  });

  it("fails on a file it cannot read, rather than calling the tree clean", () => {
    const fs = fakeFs({ "/w": dir({ broken: { kind: "unreadable" } }) });
    expect(scanForSecrets(fs, ["/w"], [VALUE])).toMatchObject({
      kind: "failed",
      reason: "unreadable",
    });
  });

  it("checks every value it holds", () => {
    const fs = fakeFs({ "/w": dir({ a: file("token=second-value-123") }) });
    expect(scanForSecrets(fs, ["/w"], [VALUE, "second-value-123"])).toMatchObject({
      kind: "found",
    });
  });
});
