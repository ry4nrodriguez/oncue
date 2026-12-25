import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanForSecrets } from "./secret-scan";
import { nodeScanFs, SCAN_CHUNK_BYTES } from "./secret-scan-fs";

const VALUE = "planted-value-7f3a91";
const made: string[] = [];

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), "oncue-scan-"));
  made.push(root);
  return root;
}

afterEach(() => {
  for (const root of made.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("nodeScanFs", () => {
  it("finds a value that straddles two reads of a real file", () => {
    const root = tree();
    const before = "a".repeat(SCAN_CHUNK_BYTES - 5);
    writeFileSync(join(root, "big.bin"), `${before}${VALUE}${"b".repeat(1000)}`);
    expect(scanForSecrets(nodeScanFs(), [root], [VALUE])).toMatchObject({
      kind: "found",
      paths: [join(root, "big.bin")],
    });
  });

  it("does not follow a link to a file holding a value, and reads a hard-linked file once", () => {
    const root = tree();
    const outside = tree();
    writeFileSync(join(outside, "secret.txt"), VALUE);
    mkdirSync(join(root, "sub"));
    symlinkSync(join(outside, "secret.txt"), join(root, "sub", "link"));
    writeFileSync(join(root, "one.txt"), "plain");
    linkSync(join(root, "one.txt"), join(root, "two.txt"));
    expect(scanForSecrets(nodeScanFs(), [root], [VALUE])).toEqual({
      kind: "clean",
      files: 1,
      bytes: 5,
    });
  });

  it("skips a root that is not there", () => {
    expect(scanForSecrets(nodeScanFs(), [join(tree(), "absent")], [VALUE])).toMatchObject({
      kind: "clean",
      files: 0,
    });
  });
});
