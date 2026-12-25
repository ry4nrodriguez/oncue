import { branchSlugOf, isBranchName, SLUG_MAX_LENGTH } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  BRANCH_NAME_ATTEMPTS,
  baseBranchOf,
  branchNameSource,
  cloneBranch,
  fallbackBranchName,
  grantTaskBranch,
  taskBranchName,
} from "./branch-naming";

describe("branch naming (record 07)", () => {
  it("reads the grant's task branch, and takes the branch itself from a row written before lazy naming", () => {
    expect(grantTaskBranch({ branch: "main", taskBranch: null })).toBeNull();
    expect(grantTaskBranch({ branch: "oncue/x-1a2b", taskBranch: "oncue/x-1a2b" })).toBe(
      "oncue/x-1a2b",
    );
    expect(grantTaskBranch({ branch: "oncue/old-0000" })).toBe("oncue/old-0000");
  });

  it("clones the task branch once named and the base branch before", () => {
    expect(cloneBranch(null, "main")).toBe("main");
    expect(cloneBranch("oncue/x-1a2b", "main")).toBe("oncue/x-1a2b");
    expect(baseBranchOf({ base_branch: "develop" })).toBe("develop");
    expect(baseBranchOf(undefined)).toBe("");
  });

  it("names a new branch from the title and four hex digits of the session id", () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e6f";
    expect(taskBranchName("Fix the login bug", sessionId, 0)).toBe("oncue/fix-the-login-bug-5e6f");
    // The same session derives the same name, so a retried create keeps it.
    expect(taskBranchName("Fix the login bug", sessionId, 0)).toBe(
      taskBranchName("Fix the login bug", sessionId, 0),
    );
    expect(taskBranchName("Fix the login bug", sessionId, 1)).toBe("oncue/fix-the-login-bug-3c4d");
    expect(taskBranchName("Fix the login bug", sessionId, 3)).toBe("oncue/fix-the-login-bug-8e2f");
    expect(taskBranchName("", sessionId, 0)).toBe("oncue/task-5e6f");
    expect(taskBranchName(null, sessionId, 0)).toBe("oncue/task-5e6f");
    expect(taskBranchName("Please can you add a README", sessionId.toUpperCase(), 0)).toBe(
      "oncue/add-a-readme-5e6f",
    );
  });

  it("gives every derived name the shape the bridge and the webhook accept", () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e6f";
    for (let attempt = 0; attempt < BRANCH_NAME_ATTEMPTS; attempt += 1) {
      for (const title of [
        "",
        "Fix it",
        "...",
        "a".repeat(200),
        "Ünïcödé only ✨",
        "x/../y.lock",
      ]) {
        const name = taskBranchName(title, sessionId, attempt);
        expect(name !== null && isBranchName(name), `${title} ${attempt}`).toBe(true);
      }
    }
  });

  it("derives nothing past the last attempt, before the first, or from an id that is not a UUID", () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e6f";
    expect(taskBranchName("x", sessionId, BRANCH_NAME_ATTEMPTS)).toBeNull();
    expect(taskBranchName("x", sessionId, -1)).toBeNull();
    expect(taskBranchName("x", "ses_not_a_uuid", 0)).toBeNull();
  });

  it("names a session whose id is not a UUID from the text and four given hex digits", () => {
    expect(fallbackBranchName("Fix the login bug", "1a2b")).toBe("oncue/fix-the-login-bug-1a2b");
    expect(fallbackBranchName(null, "1a2b")).toBe("oncue/task-1a2b");
  });

  it("names the first push from the pull request's title, else the session's title, else nothing", () => {
    expect(branchNameSource("Add rate limiting to the API", "Rate limits")).toBe(
      "Add rate limiting to the API",
    );
    expect(branchNameSource(null, "Rate limits")).toBe("Rate limits");
    // A source with no letters or digits would slug to the fallback, so the next one is used.
    expect(branchNameSource("✨🎉", "Rate limits")).toBe("Rate limits");
    expect(branchNameSource(null, "...")).toBeNull();
    expect(branchNameSource(null, null)).toBeNull();
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e6f";
    expect(taskBranchName(branchNameSource(null, null), sessionId, 0)).toBe("oncue/task-5e6f");
  });

  it("keeps a generated name of a few words whole, and cuts a long one at a word", () => {
    const sessionId = "0f9e8d7c-6b5a-4c3d-8e2f-1a2b3c4d5e6f";
    // 37 characters: past the old cap of 32, within the new one.
    expect(taskBranchName("Fix login redirect loop on Safari now", sessionId, 0)).toBe(
      "oncue/fix-login-redirect-loop-on-safari-now-5e6f",
    );
    expect(SLUG_MAX_LENGTH).toBe(48);
    const long = "Refactor the session object's branch naming so renames reach the bridge";
    const slug = branchSlugOf(long);
    expect(slug.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(slug).toBe("refactor-the-session-object-s-branch-naming-so");
    // One word longer than the cap is cut, since no earlier word can end it.
    expect(branchSlugOf("a".repeat(60))).toBe("a".repeat(48));
    // A cut that lands exactly between words keeps the whole of the last.
    expect(branchSlugOf(`${"b".repeat(48)} more`)).toBe("b".repeat(48));
  });

  it("still accepts every name made under the shorter cap", () => {
    for (const old of ["oncue/do-a-deeb-dive-on-this-repo-and-a6fc", "oncue/task-5e6f"]) {
      expect(isBranchName(old), old).toBe(true);
    }
  });

  it("judges names as git would: no component starting with a dot or ending in .lock", () => {
    for (const bad of ["oncue/.hidden", "oncue/a/.b", "oncue/a.lock/b", "oncue/a.lock", "main"]) {
      expect(isBranchName(bad), bad).toBe(false);
    }
    expect(isBranchName("oncue/a.b/c-d")).toBe(true);
  });
});
