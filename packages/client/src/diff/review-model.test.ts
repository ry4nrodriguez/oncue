import { foldEvents, type RunId, type SessionView } from "@oncue/protocol";
import { testFileChange } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import {
  largeReviewFixtureEvents,
  reviewFixtureEvents,
  SECOND_RUN,
} from "../testing/review-fixture";
import {
  buildFileTree,
  changedFilesWords,
  diffBody,
  diffForScope,
  focusRunId,
  MAX_RENDERED_DIFF_LINES,
  pathsChangedInSession,
  selectionShown,
  splitPath,
} from "./review-model";

function fixtureView(options?: Parameters<typeof reviewFixtureEvents>[0]): SessionView {
  return foldEvents(reviewFixtureEvents(options));
}

describe("review model", () => {
  it("splits paths, builds a sorted tree, and picks the focused run", () => {
    expect(splitPath("a.ts")).toEqual({ directory: "", name: "a.ts" });
    expect(splitPath("x/y/z.ts")).toEqual({ directory: "x/y/", name: "z.ts" });
    const tree = buildFileTree([
      testFileChange({ path: "b/z.ts" }),
      testFileChange({ path: "b/a/y.ts" }),
      testFileChange({ path: "a.ts" }),
    ]);
    expect(tree.map((node) => node.path)).toEqual(["b/", "a.ts"]);
    const b = tree[0];
    expect(b?.kind === "folder" ? b.children.map((node) => node.path) : []).toEqual([
      "b/a/",
      "b/z.ts",
    ]);

    // With a listing, every path is drawn, a deleted file is kept, and the
    // filter applies to both.
    const whole = buildFileTree(
      [testFileChange({ path: "a.ts" }), testFileChange({ path: "gone.ts", status: "deleted" })],
      "",
      ["a.ts", "b/z.ts", "a.ts"],
    );
    expect(
      whole.map((node) => [
        node.path,
        node.kind === "file" ? (node.change?.status ?? null) : "dir",
      ]),
    ).toEqual([
      ["b/", "dir"],
      ["a.ts", "modified"],
      ["gone.ts", "deleted"],
    ]);
    expect(buildFileTree([], "z.ts", ["a.ts", "b/z.ts"]).map((node) => node.path)).toEqual(["b/"]);

    const view = fixtureView();
    expect(focusRunId(view, null)).toBe(SECOND_RUN);
    expect(focusRunId(foldEvents([]), null)).toBeNull();
    // A turn that reported no diff falls back to the last turn that did.
    expect(diffForScope(view, "turn", "run_none" as RunId)?.files).toHaveLength(1);
    expect(diffForScope(foldEvents([]), "turn", null)).toBeNull();
  });

  it("counts a folder's changed files at any depth", () => {
    const tree = buildFileTree(
      [testFileChange({ path: "a/b/c.ts" }), testFileChange({ path: "a/d.ts" })],
      "",
      ["a/b/c.ts", "a/d.ts", "a/e.ts", "f/g.ts"],
    );
    const counts = (nodes: typeof tree): [string, number][] =>
      nodes.flatMap((node) =>
        node.kind === "folder"
          ? [[node.path, node.changed] as [string, number], ...counts(node.children)]
          : [],
      );
    expect(counts(tree)).toEqual([
      ["a/", 2],
      ["a/b/", 1],
      ["f/", 0],
    ]);
    expect(changedFilesWords(1)).toBe("contains 1 changed file");
    expect(changedFilesWords(3)).toBe("contains 3 changed files");
  });

  it("shows the base commit's copy only of a file the session never changed", () => {
    const view = fixtureView();
    const changed = pathsChangedInSession(view);
    expect([...changed].sort()).toEqual([
      "README.md",
      "app/page.tsx",
      "lib/old.ts",
      "lib/retry.ts",
      "package.json",
    ]);
    const lastTurn = diffForScope(view, "turn", SECOND_RUN as RunId);
    if (lastTurn === null) {
      throw new Error("the fixture's second turn has a diff");
    }
    expect(selectionShown(changed, lastTurn, null, true)).toEqual({ kind: "in_diff" });
    expect(selectionShown(changed, lastTurn, "README.md", true)).toEqual({ kind: "in_diff" });
    expect(selectionShown(changed, lastTurn, "lib/untouched.ts", true)).toEqual({
      kind: "base_file",
      path: "lib/untouched.ts",
    });
    // The first turn changed it, so the base commit's copy is not what it is now.
    expect(selectionShown(changed, lastTurn, "app/page.tsx", true)).toEqual({
      kind: "note",
      path: "app/page.tsx",
      changedEarlier: true,
    });
    // With no session to read through, a file is only named.
    expect(selectionShown(changed, lastTurn, "lib/untouched.ts", false)).toEqual({
      kind: "note",
      path: "lib/untouched.ts",
      changedEarlier: false,
    });
    expect(pathsChangedInSession(foldEvents([])).size).toBe(0);
  });

  it("focuses the last run with a diff when the view has no current run", () => {
    const view = { ...fixtureView(), run: null };
    expect(focusRunId(view, null)).toBe(SECOND_RUN);
  });
});

describe("the perf test's large review fixture", () => {
  it("is exactly as many lines as the panel still draws, in both scopes", () => {
    const view = foldEvents(largeReviewFixtureEvents(MAX_RENDERED_DIFF_LINES));
    for (const scope of ["turn", "session"] as const) {
      const diff = diffForScope(view, scope, null);
      expect(diff?.files).toHaveLength(10);
      expect(diff?.additions).toBe(MAX_RENDERED_DIFF_LINES);
      expect(diff === null ? null : diffBody(diff).kind).toBe("lines");
    }
    const over = foldEvents(largeReviewFixtureEvents(MAX_RENDERED_DIFF_LINES + 1));
    const diff = diffForScope(over, "session", null);
    expect(diff === null ? null : diffBody(diff).kind).toBe("too_large");
  });
});
