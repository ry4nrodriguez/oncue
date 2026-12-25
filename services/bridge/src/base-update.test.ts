// Record 07: Update from base against real git, with a bare origin standing in
// for GitHub and the revoke faked.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { baseMergeMessage, runBaseUpdate } from "./base-update";
import { clone, type GitIo, nodeRunGit, prepareCheckpointScratch, singleUse } from "./git";

// These tests run Git, and some run check scripts, as real processes. On a
// busy machine a handful of spawns can pass the default five seconds; the
// work is bounded, so the suite gets room instead of failing on the clock.
const REAL_PROCESS_TIMEOUT_MS = 30_000;

const git = (args: string[], cwd: string) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const identity = ["-c", "user.name=Person", "-c", "user.email=person@example.com"];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A bare origin with `main` and a task branch at the same commit, and the session's clone of the task branch. */
async function world() {
  const root = mkdtempSync(join(tmpdir(), "oncue-base-"));
  dirs.push(root);
  const bare = join(root, "origin.git");
  const seed = join(root, "seed");
  git(["init", "--bare", "-q", bare], root);
  git(["init", "-q", "-b", "main", seed], root);
  writeFileSync(join(seed, "shared.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(seed, "base-only.txt"), "base\n");
  git(["add", "."], seed);
  git([...identity, "commit", "-q", "-m", "initial"], seed);
  git(["remote", "add", "origin", bare], seed);
  git(["push", "-q", "origin", "main", "main:refs/heads/oncue/task"], seed);
  const baseSha = git(["rev-parse", "HEAD"], seed).trim();
  const revoked: string[] = [];
  const io: GitIo = {
    runGit: nodeRunGit,
    async revoke(token) {
      revoked.push(token);
      return { ok: true, status: 204 };
    },
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    askpassPath: "/bin/true",
  };
  const work = join(root, "work");
  const scratch = join(root, "scratch");
  expect(await prepareCheckpointScratch(scratch)).toBe(true);
  const cloned = await clone(
    singleUse({ token: "clone", cloneUrl: bare, branch: "oncue/task", baseSha }),
    work,
    io,
  );
  expect(cloned.kind).toBe("cloned");
  /** A person's commit on `main` on GitHub. */
  const advanceBase = (file: string, text: string) => {
    writeFileSync(join(seed, file), text);
    git(["add", "."], seed);
    git([...identity, "commit", "-q", "-m", `change ${file}`], seed);
    git(["push", "-q", "origin", "main"], seed);
    return git(["rev-parse", "HEAD"], seed).trim();
  };
  const update = (token = "fetch") =>
    runBaseUpdate(
      {
        workTree: work,
        scratchDir: scratch,
        parentSha: baseSha,
        baseBranch: "main",
        token,
        cloneUrl: bare,
      },
      io,
    );
  /** What the interpreter does: apply the patch in the work tree. */
  const apply = (patch: string) => {
    const file = join(root, "update.patch");
    writeFileSync(file, patch);
    git(["apply", "--whitespace=nowarn", file], work);
  };
  return { work, scratch, baseSha, advanceBase, update, apply, revoked, io };
}

describe("runBaseUpdate against real git", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("is up to date when the base has not moved, and revokes the fetch token", async () => {
    const w = await world();
    expect(await w.update()).toEqual({ kind: "up_to_date", baseSha: w.baseSha });
    expect(w.revoked).toContain("fetch");
  });

  it("fast-forwards a branch with no work of its own", async () => {
    const w = await world();
    const moved = w.advanceBase("base-only.txt", "base, newer\n");
    const result = await w.update();
    expect(result).toMatchObject({ kind: "fast_forwarded", baseSha: moved, headSha: moved });
    w.apply(result.kind === "fast_forwarded" ? result.patch : "");
    expect(readFileSync(join(w.work, "base-only.txt"), "utf8")).toBe("base, newer\n");
  });

  it("merges the base into the session's work with two parents, keeping the work uncommitted in the tree", async () => {
    const w = await world();
    const moved = w.advanceBase("base-only.txt", "base, newer\n");
    writeFileSync(join(w.work, "shared.txt"), "one\ntwo, session\nthree\n");
    const result = await w.update();
    expect(result).toMatchObject({ kind: "merged", baseSha: moved, files: [] });
    if (result.kind !== "merged") {
      return;
    }
    w.apply(result.patch);
    expect(readFileSync(join(w.work, "base-only.txt"), "utf8")).toBe("base, newer\n");
    expect(readFileSync(join(w.work, "shared.txt"), "utf8")).toBe("one\ntwo, session\nthree\n");
    const env = {
      ...process.env,
      GIT_DIR: join(w.scratch, "git"),
      GIT_OBJECT_DIRECTORY: join(w.scratch, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(w.work, ".git", "objects"),
    };
    const shown = execFileSync("git", ["log", "-1", "--format=%P|%s|%cn", result.headSha], {
      cwd: w.work,
      env,
      encoding: "utf8",
    }).trim();
    const [parents, subject, committer] = shown.split("|");
    expect(parents?.split(" ")).toHaveLength(2);
    expect(parents?.split(" ")[1]).toBe(moved);
    expect(subject).toBe(baseMergeMessage("main"));
    expect(committer).toBe("OnCue");
  });

  it("leaves conflicts marked in the tree and names the files, committing no merge", async () => {
    const w = await world();
    w.advanceBase("shared.txt", "one\ntwo, base\nthree\n");
    writeFileSync(join(w.work, "shared.txt"), "one\ntwo, session\nthree\n");
    const result = await w.update();
    expect(result).toMatchObject({ kind: "conflicts", files: ["shared.txt"] });
    if (result.kind !== "conflicts") {
      return;
    }
    w.apply(result.patch);
    const text = readFileSync(join(w.work, "shared.txt"), "utf8");
    expect(text).toContain("<<<<<<<");
    expect(text).toContain("two, base");
    expect(text).toContain("two, session");
  });

  it("fails as fetch_failed for a base it cannot fetch, with the token revoked", async () => {
    const w = await world();
    const result = await runBaseUpdate(
      {
        workTree: w.work,
        scratchDir: w.scratch,
        parentSha: w.baseSha,
        baseBranch: "no-such-branch",
        token: "t",
        cloneUrl: join(w.work, "..", "origin.git"),
      },
      w.io,
    );
    expect(result).toEqual({ kind: "failed", failure: "fetch_failed", baseSha: null });
    expect(w.revoked).toContain("t");
    const badName = await runBaseUpdate(
      {
        workTree: w.work,
        scratchDir: w.scratch,
        parentSha: w.baseSha,
        baseBranch: "--upload-pack=x",
        token: "u",
        cloneUrl: join(w.work, "..", "origin.git"),
      },
      w.io,
    );
    expect(badName).toMatchObject({ kind: "failed", failure: "fetch_failed" });
    expect(w.revoked).toContain("u");
  });
});
