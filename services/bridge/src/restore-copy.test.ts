// `restoreCopyCommand` run for real, with this machine's tar and git: the
// restored tree's ignored files land on a fresh clone, and nothing else does.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { restoreCopyCommand } from "./agent-io";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  });
}

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A fresh clone at the second commit, and a saved tree made at the first, after setup ran. */
function scene(): { clone: string; saved: string } {
  const root = mkdtempSync(join(tmpdir(), "oncue-restore-"));
  const origin = join(root, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  write(join(origin, ".gitignore"), "node_modules/\n.cache/\n");
  write(join(origin, "kept.txt"), "v1\n");
  write(join(origin, "removed.txt"), "gone at v2\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "v1");

  const saved = join(root, "saved");
  git(root, "clone", "-q", origin, saved);
  write(join(saved, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  write(join(saved, ".cache", "tool"), "cached\n");
  write(join(saved, "untracked.txt"), "left by setup\n");
  write(join(saved, "kept.txt"), "edited in the saved tree\n");
  write(join(saved, ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n");

  write(join(origin, "kept.txt"), "v2\n");
  git(origin, "rm", "-q", "removed.txt");
  git(origin, "commit", "-q", "-am", "v2");
  const clone = join(root, "clone");
  git(root, "clone", "-q", origin, clone);
  return { clone, saved };
}

describe("restoreCopyCommand", () => {
  it("brings back only the ignored files, and leaves the tracked tree at the clone's commit", () => {
    const { clone, saved } = scene();

    execFileSync("/bin/sh", ["-c", restoreCopyCommand(saved)], { cwd: clone });

    expect(readFileSync(join(clone, "node_modules", "dep", "index.js"), "utf8")).toBe(
      "module.exports = 1;\n",
    );
    expect(readFileSync(join(clone, ".cache", "tool"), "utf8")).toBe("cached\n");
    // The clone's own files win, and a file the commit removed stays removed.
    expect(readFileSync(join(clone, "kept.txt"), "utf8")).toBe("v2\n");
    expect(existsSync(join(clone, "removed.txt"))).toBe(false);
    expect(existsSync(join(clone, "untracked.txt"))).toBe(false);
    // Nothing from the saved `.git`.
    expect(existsSync(join(clone, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(git(clone, "status", "--porcelain")).toBe("");
  });

  it("fails when there is no saved tree, which leaves the clone as it was", () => {
    const { clone } = scene();

    expect(() =>
      execFileSync("/bin/sh", ["-c", restoreCopyCommand(join(clone, "..", "missing"))], {
        cwd: clone,
        stdio: "pipe",
      }),
    ).toThrow();
    expect(git(clone, "status", "--porcelain")).toBe("");
  });

  it("quotes a directory with a quote in it", () => {
    expect(restoreCopyCommand("/mnt/it's")).toContain("'/mnt/it'\\''s'");
  });
});
