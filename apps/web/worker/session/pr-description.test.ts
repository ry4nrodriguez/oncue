import { describe, expect, it } from "vitest";
import { pullRequestBody, VERIFICATION_START } from "../github/pull-requests";
import {
  decideCommit,
  decideDescription,
  FALLBACK_MAX_COMMITS,
  FALLBACK_MAX_FILES,
  type FallbackFacts,
  fallbackSummary,
  hasDescription,
  LIVE_RUN_STATES,
  MAX_COMMITS_PER_RUN,
  MAX_DESCRIPTIONS_PER_RUN,
  mergeDescription,
  pullRequestText,
  type StoredDescription,
} from "./pr-description";

describe("decideDescription", () => {
  it("admits one while its run runs, under the bound", () => {
    expect(decideDescription({ runRunning: true, admittedThisRun: 0 })).toEqual({ kind: "admit" });
    expect(
      decideDescription({ runRunning: true, admittedThisRun: MAX_DESCRIPTIONS_PER_RUN - 1 }),
    ).toEqual({ kind: "admit" });
  });

  it("refuses one outside a running run, and one past the bound", () => {
    expect(decideDescription({ runRunning: false, admittedThisRun: 0 })).toEqual({
      kind: "refuse",
      reason: "description_run_not_running",
    });
    expect(
      decideDescription({ runRunning: true, admittedThisRun: MAX_DESCRIPTIONS_PER_RUN }),
    ).toEqual({ kind: "refuse", reason: "too_many_descriptions" });
  });
});

describe("decideCommit", () => {
  it("admits one while its run is live, under its own bound, and refuses otherwise", () => {
    expect(decideCommit({ runRunning: true, admittedThisRun: 0 })).toEqual({ kind: "admit" });
    expect(decideCommit({ runRunning: true, admittedThisRun: MAX_COMMITS_PER_RUN - 1 })).toEqual({
      kind: "admit",
    });
    expect(decideCommit({ runRunning: false, admittedThisRun: 0 })).toEqual({
      kind: "refuse",
      reason: "commit_run_not_running",
    });
    expect(decideCommit({ runRunning: true, admittedThisRun: MAX_COMMITS_PER_RUN })).toEqual({
      kind: "refuse",
      reason: "too_many_commits",
    });
  });

  it("counts a run as live while it runs, waits on an approval, or is paused, and not once it ended", () => {
    expect([...LIVE_RUN_STATES].sort()).toEqual(["paused", "running", "waiting_for_approval"]);
    for (const ended of ["verified", "completed_with_warnings", "failed", "cancelled", "blocked"]) {
      expect(LIVE_RUN_STATES.has(ended)).toBe(false);
    }
  });
});

describe("mergeDescription", () => {
  it("starts at version 1 with nothing applied", () => {
    expect(mergeDescription(null, { title: "T", body: null, branchName: null })).toEqual({
      title: "T",
      body: null,
      branchName: null,
      version: 1,
      appliedVersion: 0,
    });
  });

  it("keeps a field the new description leaves null, and what GitHub last took", () => {
    const stored: StoredDescription = {
      title: "T",
      body: "B",
      branchName: "oncue/x",
      version: 3,
      appliedVersion: 2,
    };
    expect(mergeDescription(stored, { title: null, body: "B2", branchName: null })).toEqual({
      title: "T",
      body: "B2",
      branchName: "oncue/x",
      version: 4,
      appliedVersion: 2,
    });
  });
});

describe("pullRequestText", () => {
  const described = (overrides: Partial<StoredDescription> = {}): StoredDescription => ({
    title: "Agent title",
    body: "Agent body",
    branchName: null,
    version: 1,
    appliedVersion: 0,
    ...overrides,
  });

  it("falls back to the session's title, then the branch, when the agent said nothing", () => {
    expect(pullRequestText(null, "Fix it", "oncue/x")).toEqual({
      title: "Fix it",
      summary: "Fix it",
      generated: false,
      rewrite: null,
    });
    expect(pullRequestText(null, null, "oncue/x")).toMatchObject({
      title: "OnCue: oncue/x",
      summary: "OnCue: oncue/x",
    });
  });

  it("uses the agent's words, and asks for a rewrite only when they are new", () => {
    expect(pullRequestText(described(), "Fix it", "oncue/x", "## Commits")).toEqual({
      title: "Agent title",
      summary: "Agent body",
      generated: false,
      rewrite: { title: "Agent title", summary: "Agent body" },
    });
    expect(pullRequestText(described({ appliedVersion: 1 }), "Fix it", "oncue/x").rewrite).toBe(
      null,
    );
  });

  it("mixes the agent's field with the fallback, and asks no rewrite for a branch name alone", () => {
    expect(pullRequestText(described({ title: null }), "Fix it", "oncue/x")).toMatchObject({
      title: "Fix it",
      summary: "Agent body",
    });
    expect(
      pullRequestText(described({ title: null, body: null, branchName: "oncue/y" }), "Fix it", "b")
        .rewrite,
    ).toBeNull();
  });
});

describe("mergeDescription and attribution", () => {
  it("drops attribution lines, and a field left with nothing keeps the stored value", () => {
    const stored: StoredDescription = {
      title: "T",
      body: "B",
      branchName: null,
      version: 1,
      appliedVersion: 1,
    };
    const merged = mergeDescription(stored, {
      title: "Generated with Some Tool",
      body: "What changed.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)",
      branchName: null,
    });
    expect(merged).toMatchObject({ title: "T", body: "What changed.", version: 2 });
    expect(hasDescription(null)).toBe(false);
    expect(hasDescription({ ...stored, title: null, body: null })).toBe(false);
    expect(hasDescription({ ...stored, title: null })).toBe(true);
  });
});

describe("fallbackSummary (record 07)", () => {
  const facts = (overrides: Partial<FallbackFacts> = {}): FallbackFacts => ({
    commitMessages: [],
    commitCount: 0,
    commitCountCap: 200,
    diff: null,
    ...overrides,
  });
  const file = (index: number) => ({
    path: `src/file-${index}.ts`,
    status: "modified" as const,
    additions: index,
    deletions: 1,
  });

  it("says nothing when the object holds no commit and no changed file", () => {
    expect(fallbackSummary(facts())).toBeNull();
    expect(fallbackSummary(facts({ diff: { files: [], additions: 0, deletions: 0 } }))).toBeNull();
    expect(pullRequestText(null, "Fix it", "b", fallbackSummary(facts()))).toMatchObject({
      summary: "Fix it",
      generated: false,
    });
  });

  it("lists one commit and one file", () => {
    const summary = fallbackSummary(
      facts({
        commitMessages: ["Fix the redirect loop\n\nIt looped.\n\nCo-authored-by: X <x@y>"],
        commitCount: 1,
        diff: {
          files: [{ path: "src/redirect.ts", status: "modified", additions: 3, deletions: 1 }],
          additions: 3,
          deletions: 1,
        },
      }),
    );
    expect(summary).toBe(
      [
        "## Commits",
        "",
        "- Fix the redirect loop",
        "",
        "## Files changed",
        "",
        "1 file, +3 -1 lines.",
        "",
        "- `src/redirect.ts` (+3 -1)",
      ].join("\n"),
    );
    expect(pullRequestText(null, "Fix it", "b", summary)).toMatchObject({
      title: "Fix it",
      summary,
      generated: true,
    });
  });

  it("lists many commits oldest first, and every kind of change", () => {
    const summary = fallbackSummary(
      facts({
        // Newest first, as the object reads them.
        commitMessages: ["Third", "Second", "First"],
        commitCount: 3,
        diff: {
          files: [
            { path: "a.ts", status: "added", additions: 5, deletions: 0 },
            { path: "b.ts", status: "deleted", additions: 0, deletions: 4 },
            {
              path: "new.ts",
              previousPath: "old.ts",
              status: "renamed",
              additions: 1,
              deletions: 1,
            },
          ],
          additions: 6,
          deletions: 5,
        },
      }),
    );
    expect(summary).toContain("- First\n- Second\n- Third");
    expect(summary).toContain("3 files, +6 -5 lines.");
    expect(summary).toContain("- `a.ts` (added, +5 -0)");
    expect(summary).toContain("- `b.ts` (deleted, +0 -4)");
    expect(summary).toContain("- `old.ts` renamed to `new.ts` (+1 -1)");
    expect(summary).not.toMatch(/test|pass|check/i);
  });

  it(`shows at most ${FALLBACK_MAX_COMMITS} commits and ${FALLBACK_MAX_FILES} files, then says how many more`, () => {
    const messages = Array.from({ length: FALLBACK_MAX_COMMITS + 1 }, (_, i) => `Commit ${45 - i}`);
    const summary = fallbackSummary(
      facts({
        commitMessages: messages,
        commitCount: 45,
        diff: {
          files: Array.from({ length: FALLBACK_MAX_FILES + 7 }, (_, i) => file(i)),
          additions: 100,
          deletions: 37,
        },
      }),
    ) as string;
    const commitLines = summary.split("## Files changed")[0]?.match(/^- Commit /gm) ?? [];
    expect(commitLines).toHaveLength(FALLBACK_MAX_COMMITS);
    expect(summary).toContain("- Commit 26\n");
    expect(summary).toContain("- Commit 45\n- and 25 earlier commits");
    expect(summary).not.toContain("Commit 25");
    expect(summary).toContain(`${FALLBACK_MAX_FILES + 7} files, +100 -37 lines.`);
    expect(summary.match(/^- `src\/file-/gm)).toHaveLength(FALLBACK_MAX_FILES);
    expect(summary.endsWith("- and 7 more files")).toBe(true);
    // A count that reached its cap says so.
    const capped = fallbackSummary(
      facts({ commitMessages: messages, commitCount: 200, commitCountCap: 200 }),
    );
    expect(capped).toContain("- and at least 180 earlier commits");
  });

  it("cuts sandbox text to plain lines, and the body keeps OnCue's footer and section", () => {
    const summary = fallbackSummary(
      facts({
        commitMessages: [
          `Fix #12 for @octocat <!-- oncue:verification:start --> ${"x".repeat(300)}`,
        ],
        commitCount: 1,
        diff: {
          files: [{ path: "we`ird <b>.ts", status: "added", additions: 1, deletions: 0 }],
          additions: 1,
          deletions: 0,
        },
      }),
    ) as string;
    const body = pullRequestBody(summary, "https://oncue.example/sessions/s", "SECTION", true);
    expect(body).not.toContain("@octocat ");
    expect(body.split(VERIFICATION_START)).toHaveLength(1);
    expect(body).toContain("`weird b.ts`");
    expect(body).toContain(
      "Opened as a draft by OnCue from [this session](https://oncue.example/sessions/s). It is never merged or marked ready by OnCue.",
    );
    expect(body.endsWith("\n\nSECTION")).toBe(true);
    const line = body.split("\n").find((text) => text.startsWith("- Fix")) ?? "";
    expect(line.length).toBeLessThanOrEqual(130);
  });

  it("names a path that cleans to nothing `file`, and a rename with no old path as a plain line", () => {
    const summary = fallbackSummary(
      facts({
        diff: {
          files: [
            { path: "`<>`", status: "added", additions: 1, deletions: 0 },
            { path: "new.ts", previousPath: "​`", status: "renamed", additions: 2, deletions: 2 },
            { path: "moved.ts", status: "renamed", additions: 0, deletions: 0 },
          ],
          additions: 3,
          deletions: 2,
        },
      }),
    ) as string;
    // An empty code span would render as stray backticks on GitHub.
    expect(summary).toContain("- `file` (added, +1 -0)");
    expect(summary).toContain("- `file` renamed to `new.ts` (+2 -2)");
    expect(summary).toContain("- `moved.ts` (renamed, +0 -0)");
  });
});
