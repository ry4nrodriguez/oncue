// @vitest-environment node
// The rules the actor-boundary check holds for workspace snapshots.
import { describe, expect, it } from "vitest";
import {
  bridgeRestoreDirOf,
  restoreDirectoryOf,
  snapshotDirectoryOf,
  snapshotDirectoryRefusal,
  verificationRootOf,
} from "../../../scripts/snapshot-boundary.mjs";

const ROOT = "/var/lib/oncue";

describe("snapshotDirectoryRefusal", () => {
  it("allows the work tree", () => {
    expect(snapshotDirectoryRefusal("/workspace", ROOT)).toBeNull();
    expect(snapshotDirectoryRefusal("/var/cache/oncue-packages", ROOT)).toBeNull();
  });

  it.each([
    ["/", "is /"],
    ["/var/lib/oncue", "is /var/lib/oncue"],
    ["/var/lib/oncue/secrets", "inside /var/lib/oncue"],
    ["/var/lib", "contains /var/lib/oncue"],
    ["/var", "contains /var/lib"],
    ["/opt/oncue/", "is /opt/oncue"],
    ["/opt", "contains /opt/oncue"],
    ["/home/oncue-agent", "inside /home"],
    ["/root", "is /root"],
    ["/workspace/../var/lib/oncue", "without .."],
    ["workspace", "not an absolute path"],
  ])("refuses %s", (directory, reason) => {
    expect(snapshotDirectoryRefusal(directory, ROOT)).toContain(reason);
  });

  it("refuses a missing constant", () => {
    expect(snapshotDirectoryRefusal(null, ROOT)).toContain("no plain SNAPSHOT_DIRECTORY");
  });
});

describe("the parsers", () => {
  it("read the constants from their files, and nothing computed", () => {
    expect(snapshotDirectoryOf('x = 1\nSNAPSHOT_DIRECTORY = "/workspace"\n')).toBe("/workspace");
    expect(snapshotDirectoryOf("SNAPSHOT_DIRECTORY = ROOT + '/x'\n")).toBeNull();
    expect(verificationRootOf('export const VERIFICATION_ROOT = "/var/lib/oncue";\n')).toBe(ROOT);
    expect(verificationRootOf("export const VERIFICATION_ROOT = ROOT;\n")).toBeNull();
    expect(restoreDirectoryOf('RESTORE_DIRECTORY = "/mnt/r"\n')).toBe("/mnt/r");
    expect(bridgeRestoreDirOf('export const RESTORE_DIR = "/mnt/r";\n')).toBe("/mnt/r");
    expect(bridgeRestoreDirOf("export const RESTORE_DIR = X;\n")).toBeNull();
  });
});
