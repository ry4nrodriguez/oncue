/**
 * Writes a harness's standing instructions file (`InstructionsFile`) as the
 * bridge, before the harness starts. The directory is 0755 and the file 0644,
 * both the bridge's, so the agent user can list and read them and cannot
 * change them. The file is written beside its final name and renamed over it,
 * so a harness never reads half of one.
 */

import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import type { InstructionsFile } from "./runtime";

export const INSTRUCTIONS_DIR_MODE = 0o755;
export const INSTRUCTIONS_FILE_MODE = 0o644;

export async function writeInstructionsFile(file: InstructionsFile): Promise<void> {
  await mkdir(file.dir, { recursive: true, mode: INSTRUCTIONS_DIR_MODE });
  // `mkdir`'s mode is masked by the umask, and an existing directory keeps its own.
  await chmod(file.dir, INSTRUCTIONS_DIR_MODE);
  const temporary = `${file.dir}/.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, file.text, { mode: INSTRUCTIONS_FILE_MODE, flag: "wx" });
    await chmod(temporary, INSTRUCTIONS_FILE_MODE);
    await rename(temporary, file.path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
