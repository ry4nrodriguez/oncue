/**
 * One file-edit call's change, drawn under its row: the file and its counts,
 * then the lines, removed in red and added in green. Every line is untrusted
 * sandbox text rendered as a text node, and each carries a `+` or `-` so
 * colour is never the only signal. The box scrolls inside itself, so a long
 * edit does not push the conversation away.
 */

import type { DiffLineKind, EditDiff, EditDiffFile, EditDiffRow } from "@oncue/client";
import { cn } from "@/lib/utils";
import { ChangeCounts, DimmedPath } from "./ChangeCard";

const LINE_CLASS: Record<DiffLineKind, string> = {
  added: "bg-positive/10",
  removed: "bg-danger/10",
  context: "",
};

const SIGN_CLASS: Record<DiffLineKind, string> = {
  added: "text-positive",
  removed: "text-danger",
  context: "text-faint",
};

const SIGN: Record<DiffLineKind, string> = { added: "+", removed: "-", context: " " };

/** An edit's rows never reorder, so position is a stable key; text can repeat. */
function keyedRows(rows: readonly EditDiffRow[]) {
  return rows.map((row, position) => ({ key: String(position), row }));
}

function EditDiffFileView({ file }: { file: EditDiffFile }) {
  return (
    <section
      aria-label={`Changes to ${file.path}`}
      data-testid="edit-diff-file"
      data-diff-path={file.path}
      className="overflow-hidden rounded-md border border-border-soft bg-surface"
    >
      <header className="flex items-center justify-between gap-3 border-border-soft border-b px-2.5 py-1.5 text-[12px]">
        <DimmedPath path={file.path} className="font-mono" />
        <ChangeCounts additions={file.additions} deletions={file.deletions} hideZero />
      </header>
      {file.rows.length === 0 ? (
        <p className="px-2.5 py-1.5 text-[12px] text-faint">No line changes to show.</p>
      ) : (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must take focus so a keyboard can scroll it (WCAG 2.1.1)
        <div className="max-h-80 overflow-auto" tabIndex={0}>
          <div className="w-max min-w-full font-mono text-[12px] leading-5">
            {keyedRows(file.rows).map(({ key, row }) =>
              row.kind === "gap" ? (
                <div
                  key={key}
                  data-testid="edit-diff-gap"
                  aria-hidden="true"
                  className="select-none bg-hover px-2.5 text-faint leading-4"
                >
                  ⋯
                </div>
              ) : (
                <div
                  key={key}
                  data-testid="edit-diff-line"
                  data-kind={row.kind}
                  className={cn("flex pr-3", LINE_CLASS[row.kind])}
                >
                  <span
                    className={cn("w-6 shrink-0 select-none text-center", SIGN_CLASS[row.kind])}
                  >
                    {SIGN[row.kind]}
                  </span>
                  <span className="whitespace-pre text-text">{row.text}</span>
                </div>
              ),
            )}
          </div>
        </div>
      )}
      {file.hiddenLines === 0 ? null : (
        <p
          className="border-border-soft border-t px-2.5 py-1 text-[11px] text-faint"
          data-testid="edit-diff-hidden"
        >
          {file.hiddenLines.toLocaleString("en-US")} more{" "}
          {file.hiddenLines === 1 ? "line" : "lines"} not shown here.
        </p>
      )}
    </section>
  );
}

export function EditDiffView({ diff }: { diff: EditDiff }) {
  if (diff.truncated) {
    return (
      <p className="text-[12px] text-faint" data-testid="edit-diff-truncated">
        This edit was too large to show here. The review of this turn's changes has it.
      </p>
    );
  }
  return (
    <div className="space-y-2" data-testid="edit-diff">
      {diff.files.map((file) => (
        <EditDiffFileView key={file.path} file={file} />
      ))}
    </div>
  );
}
