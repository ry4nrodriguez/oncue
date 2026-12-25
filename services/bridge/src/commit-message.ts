/**
 * Cleans a commit message before it reaches `git commit-tree -m` (record 07).
 * The text is usually the model's, so control and format characters (bidi
 * overrides, zero-width characters, terminal escapes) are removed because they
 * can make a message read other than it is; newlines and tabs stay. Every
 * trailer that names a person (`Co-authored-by:`, `Signed-off-by:`, any
 * `...-by:`, `Cc:`) is removed too, because GitHub credits a co-author and the
 * others claim a sign-off nobody gave, and so is a line that only credits a
 * tool for writing the text (`dropAttributionLines`). Idempotent.
 */

/** What a checkpoint's commit is called when nothing else is left to call it. */
export const FALLBACK_COMMIT_SUBJECT = "Update from OnCue";

const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;
const PERSON_TRAILER = /^\s*(?:[A-Za-z][A-Za-z-]*-by|Cc)\s*:/i;

/**
 * A line that is only a tool's credit: an optional emoji, "Generated with" (or
 * "by", "using"; "Created" and "Made" too), and a name, which is a Markdown
 * link or up to three capitalised words, with nothing after it but a full
 * stop. A sentence that merely uses the words goes on past the name, or names
 * a lowercase thing, so it never matches.
 */
const ATTRIBUTION_LINE =
  /^\s*(?:[\p{Extended_Pictographic}\p{So}\p{Variation_Selector}]+\s*)?(?:Generated|Created|Made)\s+(?:with|by|using)\s+(?:\[[^\]\n]+\]\([^)\n]*\)|[A-Z][\w.+-]*(?:\s+[A-Z][\w.+-]*){0,2})\s*[.!]?\s*$/u;

/** Whether one line is only a tool's credit for writing the text. */
export function isAttributionLine(line: string): boolean {
  return ATTRIBUTION_LINE.test(line);
}

/**
 * The text without its attribution lines, for a commit message or a pull
 * request's description. Blank lines are left as they were; the caller folds
 * the runs this leaves.
 */
export function dropAttributionLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !isAttributionLine(line))
    .join("\n");
}

export function cleanCommitMessage(raw: string): string {
  return dropAttributionLines(
    raw
      .replace(LINE_BREAKS, "\n")
      .replace(INVISIBLE, (character) =>
        character === "\n" || character === "\t" ? character : "",
      ),
  )
    .split("\n")
    .filter((line) => !PERSON_TRAILER.test(line))
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A cleaned message, or the fallback subject when cleaning left nothing. */
export function commitMessageOrFallback(raw: string): string {
  const cleaned = cleanCommitMessage(raw);
  return cleaned === "" ? FALLBACK_COMMIT_SUBJECT : cleaned;
}
