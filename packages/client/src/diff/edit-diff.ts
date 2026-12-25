/**
 * The change one file-edit call made, read from the call's own input so the
 * row can show it as a diff. Harnesses send an edit as old and new text, as a
 * whole file, or as a patch; each becomes the same rows. The input is
 * untrusted sandbox text and is only split into lines here.
 *
 * An edit's input does not say where in the file it landed, so these rows
 * carry no line numbers; the review panel's diff has them.
 */
import { type DiffLineKind, parseUnifiedDiff } from "./parse-unified-diff";

export type EditDiffRow =
  | { readonly kind: DiffLineKind; readonly text: string }
  /** A break between two separate places in the file. */
  | { readonly kind: "gap" };

export type EditDiffFile = {
  readonly path: string;
  readonly rows: readonly EditDiffRow[];
  readonly additions: number;
  readonly deletions: number;
  /** Lines of a long new file left out of `rows`; they still count as additions. */
  readonly hiddenLines: number;
};

export type EditDiff = {
  readonly files: readonly EditDiffFile[];
  /** The sandbox cut the call's input to fit its size limit, so there is no change to read. */
  readonly truncated: boolean;
};

type Rec = Readonly<Record<string, unknown>>;
type Line = { readonly kind: DiffLineKind; readonly text: string };

/** A whole new file shows this many lines; the rest are counted, not drawn. */
export const WRITE_PREVIEW_LINES = 200;

/** Past this many cell comparisons the line match is skipped and the edit reads as all old, then all new. */
const MATCH_BUDGET = 400_000;

const WORKSPACE_PREFIX = "/workspace/";

function record(value: unknown): Rec | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : null;
}

function text(source: Rec | null, ...keys: readonly string[]): string | null {
  if (source === null) {
    return null;
  }
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return null;
}

function shownPath(path: string): string {
  return path.startsWith(WORKSPACE_PREFIX) ? path.slice(WORKSPACE_PREFIX.length) : path;
}

/** Text as lines, without the empty line a final newline leaves. */
function linesOf(value: string): readonly string[] {
  if (value.length === 0) {
    return [];
  }
  const lines = value.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return lines;
}

/**
 * The lines of `before` and `after` as one diff: shared lines once, as
 * context, and the rest removed or added. A longest-common-subsequence match
 * over the part the two do not already share at either end.
 */
export function diffLines(before: readonly string[], after: readonly string[]): readonly Line[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const oldMiddle = before.slice(head, before.length - tail);
  const newMiddle = after.slice(head, after.length - tail);
  const context = (lines: readonly string[]): Line[] =>
    lines.map((line) => ({ kind: "context", text: line }));
  const middle: Line[] = [];
  if (oldMiddle.length * newMiddle.length > MATCH_BUDGET) {
    middle.push(...oldMiddle.map((line): Line => ({ kind: "removed", text: line })));
    middle.push(...newMiddle.map((line): Line => ({ kind: "added", text: line })));
  } else {
    // `longest[i][j]` is the longest shared run of lines from `oldMiddle[i..]` and `newMiddle[j..]`.
    const width = newMiddle.length + 1;
    const longest = new Uint32Array((oldMiddle.length + 1) * width);
    for (let i = oldMiddle.length - 1; i >= 0; i -= 1) {
      for (let j = newMiddle.length - 1; j >= 0; j -= 1) {
        longest[i * width + j] =
          oldMiddle[i] === newMiddle[j]
            ? (longest[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(longest[(i + 1) * width + j] ?? 0, longest[i * width + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < oldMiddle.length && j < newMiddle.length) {
      const oldLine = oldMiddle[i] ?? "";
      const newLine = newMiddle[j] ?? "";
      if (oldLine === newLine) {
        middle.push({ kind: "context", text: oldLine });
        i += 1;
        j += 1;
      } else if ((longest[(i + 1) * width + j] ?? 0) >= (longest[i * width + j + 1] ?? 0)) {
        middle.push({ kind: "removed", text: oldLine });
        i += 1;
      } else {
        middle.push({ kind: "added", text: newLine });
        j += 1;
      }
    }
    middle.push(...oldMiddle.slice(i).map((line): Line => ({ kind: "removed", text: line })));
    middle.push(...newMiddle.slice(j).map((line): Line => ({ kind: "added", text: line })));
  }
  return [
    ...context(before.slice(0, head)),
    ...middle,
    ...context(before.slice(before.length - tail)),
  ];
}

function fileOf(path: string, rows: readonly EditDiffRow[], hiddenLines = 0): EditDiffFile {
  return {
    path: shownPath(path),
    rows,
    additions: rows.filter((row) => row.kind === "added").length + hiddenLines,
    deletions: rows.filter((row) => row.kind === "removed").length,
    hiddenLines,
  };
}

/** One replacement, as the harness named its two sides. */
function replacementOf(source: Rec | null): { before: string; after: string } | null {
  const before = text(source, "old_string", "oldString", "oldText");
  const after = text(source, "new_string", "newString", "newText");
  return before === null || after === null ? null : { before, after };
}

const FILE_HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/;

/**
 * The patch format some harnesses edit with: a file header per file, then
 * lines led by a space, `+` or `-`, with `@@` between separate places.
 */
function patchFiles(patch: string): readonly EditDiffFile[] {
  const files: EditDiffFile[] = [];
  let path: string | null = null;
  let rows: EditDiffRow[] = [];
  const close = () => {
    if (path !== null) {
      files.push(fileOf(path, rows));
    }
    path = null;
    rows = [];
  };
  for (const line of patch.split("\n")) {
    const header = FILE_HEADER.exec(line);
    if (header !== null) {
      close();
      path = (header[2] ?? "").trim();
      continue;
    }
    if (line.startsWith("*** Move to: ")) {
      if (path !== null) {
        path = line.slice("*** Move to: ".length).trim();
      }
      continue;
    }
    if (line.startsWith("*** ")) {
      // "Begin Patch", "End Patch" and "End of File" carry no change.
      if (line.startsWith("*** End Patch")) {
        close();
      }
      continue;
    }
    if (path === null) {
      continue;
    }
    if (line.startsWith("@@")) {
      if (rows.length > 0 && rows.at(-1)?.kind !== "gap") {
        rows.push({ kind: "gap" });
      }
      continue;
    }
    const sign = line.charAt(0);
    if (sign === "+") {
      rows.push({ kind: "added", text: line.slice(1) });
    } else if (sign === "-") {
      rows.push({ kind: "removed", text: line.slice(1) });
    } else if (sign === " ") {
      rows.push({ kind: "context", text: line.slice(1) });
    }
  }
  close();
  return files;
}

/** A unified diff's files as the same rows, with a gap between hunks. */
function unifiedFiles(patch: string): readonly EditDiffFile[] {
  return parseUnifiedDiff(patch).map((file) => {
    const rows: EditDiffRow[] = [];
    file.hunks.forEach((hunk, index) => {
      if (index > 0) {
        rows.push({ kind: "gap" });
      }
      rows.push(...hunk.lines.map((line): EditDiffRow => ({ kind: line.kind, text: line.text })));
    });
    return fileOf(file.path, rows);
  });
}

/**
 * The change a file-edit call's input describes, or `null` when the input
 * names no change this can read (some harnesses report only the paths).
 */
export function editDiffOf(input: unknown): EditDiff | null {
  const source = record(input);
  if (source === null) {
    return null;
  }
  if (source.truncated === true) {
    return { files: [], truncated: true };
  }
  const patch = text(source, "patchText", "patch", "diff", "input");
  if (patch !== null) {
    if (patch.includes("*** Begin Patch") || FILE_HEADER.test(patch.split("\n")[0] ?? "")) {
      const files = patchFiles(patch);
      return files.length === 0 ? null : { files, truncated: false };
    }
    const files = unifiedFiles(patch);
    if (files.length > 0) {
      return { files, truncated: false };
    }
  }
  const path = text(source, "file_path", "filePath", "path", "notebook_path");
  if (path === null) {
    return null;
  }
  if (Array.isArray(source.edits)) {
    const rows: EditDiffRow[] = [];
    for (const edit of source.edits) {
      const replacement = replacementOf(record(edit));
      if (replacement === null) {
        continue;
      }
      if (rows.length > 0) {
        rows.push({ kind: "gap" });
      }
      rows.push(...diffLines(linesOf(replacement.before), linesOf(replacement.after)));
    }
    return rows.length === 0 ? null : { files: [fileOf(path, rows)], truncated: false };
  }
  const replacement = replacementOf(source);
  if (replacement !== null) {
    const rows = diffLines(linesOf(replacement.before), linesOf(replacement.after));
    return { files: [fileOf(path, rows)], truncated: false };
  }
  const content = text(source, "content", "new_source");
  if (content !== null) {
    const lines = linesOf(content);
    const shown = lines.slice(0, WRITE_PREVIEW_LINES);
    return {
      files: [
        fileOf(
          path,
          shown.map((line): EditDiffRow => ({ kind: "added", text: line })),
          lines.length - shown.length,
        ),
      ],
      truncated: false,
    };
  }
  return null;
}

/** The added and removed lines across an edit's files. */
export function editCounts(diff: EditDiff): { additions: number; deletions: number } {
  return diff.files.reduce(
    (sum, file) => ({
      additions: sum.additions + file.additions,
      deletions: sum.deletions + file.deletions,
    }),
    { additions: 0, deletions: 0 },
  );
}
