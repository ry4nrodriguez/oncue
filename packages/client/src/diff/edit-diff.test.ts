import { describe, expect, it } from "vitest";
import { diffLines, editCounts, editDiffOf, WRITE_PREVIEW_LINES } from "./edit-diff";

function shape(rows: readonly { kind: string; text?: string }[]): string[] {
  return rows.map((row) =>
    row.kind === "gap"
      ? "~"
      : `${row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " "}${row.text}`,
  );
}

describe("diffLines", () => {
  it("keeps shared lines once and marks the rest", () => {
    expect(shape(diffLines(["a", "b", "c"], ["a", "B", "c", "d"]))).toEqual([
      " a",
      "-b",
      "+B",
      " c",
      "+d",
    ]);
  });

  it("matches a line that moved past an insertion", () => {
    expect(shape(diffLines(["a", "c"], ["a", "b", "c"]))).toEqual([" a", "+b", " c"]);
  });

  it("reads an edit too large to match as all old, then all new", () => {
    const before = Array.from({ length: 700 }, (_, index) => `old ${index}`);
    const after = Array.from({ length: 700 }, (_, index) => `new ${index}`);
    const rows = diffLines(before, after);
    expect(rows).toHaveLength(1400);
    expect(rows[0]).toEqual({ kind: "removed", text: "old 0" });
    expect(rows[700]).toEqual({ kind: "added", text: "new 0" });
  });
});

describe("editDiffOf", () => {
  it.each([
    ["old_string", "new_string", "file_path"],
    ["oldString", "newString", "filePath"],
    ["oldText", "newText", "path"],
  ])("reads a replacement named %s and %s", (before, after, path) => {
    const diff = editDiffOf({
      [path]: "/workspace/src/a.ts",
      [before]: "const a = 1;\nconst b = 2;\n",
      [after]: "const a = 1;\nconst b = 3;\n",
    });
    expect(diff?.files).toHaveLength(1);
    // The sandbox's working directory is not part of the path a reader knows.
    expect(diff?.files[0]?.path).toBe("src/a.ts");
    expect(shape(diff?.files[0]?.rows ?? [])).toEqual([
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
    ]);
    expect(diff === null ? null : editCounts(diff)).toEqual({ additions: 1, deletions: 1 });
  });

  it("reads a list of replacements with a break between them", () => {
    const diff = editDiffOf({
      path: "a.ts",
      edits: [
        { oldText: "one", newText: "1" },
        { oldText: "two", newText: "2" },
        { nothing: true },
      ],
    });
    expect(shape(diff?.files[0]?.rows ?? [])).toEqual(["-one", "+1", "~", "-two", "+2"]);
  });

  it("reads a whole new file as added lines, and counts the lines it does not draw", () => {
    const content = `${Array.from({ length: WRITE_PREVIEW_LINES + 5 }, (_, i) => `line ${i}`).join("\n")}\n`;
    const diff = editDiffOf({ file_path: "notes.md", content });
    const file = diff?.files[0];
    expect(file?.rows).toHaveLength(WRITE_PREVIEW_LINES);
    expect(file?.hiddenLines).toBe(5);
    expect(file?.additions).toBe(WRITE_PREVIEW_LINES + 5);
    expect(file?.deletions).toBe(0);
  });

  it("reads a patch over several files, with a break at each new place", () => {
    const diff = editDiffOf({
      patchText: [
        "*** Begin Patch",
        "*** Update File: README.md",
        "@@",
        " # Title",
        "-old",
        "+new",
        "@@ section",
        "-gone",
        "*** Add File: src/new.ts",
        "+export const x = 1;",
        "*** Delete File: src/old.ts",
        "*** End Patch",
        "",
      ].join("\n"),
    });
    expect(diff?.files.map((file) => file.path)).toEqual(["README.md", "src/new.ts", "src/old.ts"]);
    expect(shape(diff?.files[0]?.rows ?? [])).toEqual([" # Title", "-old", "+new", "~", "-gone"]);
    expect(diff === null ? null : editCounts(diff)).toEqual({ additions: 2, deletions: 2 });
  });

  it("names a moved file by where it went", () => {
    const diff = editDiffOf({
      patch: "*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n-x\n+y\n*** End Patch\n",
    });
    expect(diff?.files[0]?.path).toBe("b.ts");
  });

  it("reads a unified diff", () => {
    const diff = editDiffOf({
      diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n",
    });
    expect(shape(diff?.files[0]?.rows ?? [])).toEqual([" keep", "-old", "+new"]);
  });

  it("says when the sandbox cut the input, instead of guessing at a change", () => {
    expect(editDiffOf({ truncated: true, preview: '{"file_path":"a.ts","content":"…' })).toEqual({
      files: [],
      truncated: true,
    });
  });

  it("returns nothing for an input that names no change", () => {
    expect(editDiffOf({ paths: ["a.ts"] })).toBeNull();
    expect(editDiffOf({ file_path: "a.ts" })).toBeNull();
    expect(editDiffOf("a string")).toBeNull();
    expect(editDiffOf(null)).toBeNull();
    expect(editDiffOf({ input: "not a patch" })).toBeNull();
  });
});
