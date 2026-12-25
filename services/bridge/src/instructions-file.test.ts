import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  INSTRUCTIONS_DIR_MODE,
  INSTRUCTIONS_FILE_MODE,
  writeInstructionsFile,
} from "./instructions-file";
import { opencodeInstructionsFile } from "./opencode";

function root(): string {
  return mkdtempSync(join(tmpdir(), "oncue-instructions-"));
}

describe("writeInstructionsFile", () => {
  it("writes the file 0644 in a 0755 directory the bridge owns, which the agent can list and read but not change", async () => {
    const file = opencodeInstructionsFile({ attachmentsDir: root() });
    await writeInstructionsFile(file);
    expect(readFileSync(file.path, "utf8")).toBe(file.text);
    expect(statSync(file.path).mode & 0o777).toBe(INSTRUCTIONS_FILE_MODE);
    expect(statSync(file.dir).mode & 0o777).toBe(INSTRUCTIONS_DIR_MODE);
    expect(INSTRUCTIONS_FILE_MODE).toBe(0o644);
    expect(INSTRUCTIONS_DIR_MODE).toBe(0o755);
    // Owned by the process that wrote it: the bridge's user in the sandbox.
    expect(statSync(file.path).uid).toBe(process.getuid?.());
    expect(statSync(file.dir).uid).toBe(process.getuid?.());
    // Nothing but the file is left behind.
    expect(readdirSync(file.dir)).toEqual(["oncue-instructions.md"]);
  });

  it("replaces an earlier start's file, and puts an existing directory back to its mode", async () => {
    const base = root();
    const file = opencodeInstructionsFile({ attachmentsDir: base });
    mkdirSync(file.dir, { recursive: true });
    chmodSync(file.dir, 0o777);
    await writeInstructionsFile({ ...file, text: "old" });
    await writeInstructionsFile(file);
    expect(readFileSync(file.path, "utf8")).toBe(file.text);
    expect(statSync(file.dir).mode & 0o777).toBe(INSTRUCTIONS_DIR_MODE);
    expect(readdirSync(file.dir)).toEqual(["oncue-instructions.md"]);
  });

  it("fails, leaving no temporary file, when the file cannot be put in place", async () => {
    const base = root();
    const file = opencodeInstructionsFile({ attachmentsDir: base });
    // A directory where the file should be makes the rename fail.
    mkdirSync(file.path, { recursive: true });
    await expect(writeInstructionsFile(file)).rejects.toThrow();
    expect(readdirSync(file.dir)).toEqual(["oncue-instructions.md"]);
  });
});
