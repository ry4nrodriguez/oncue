/**
 * Removes attribution lines from the agent's pull request title and body
 * (record 07): a line that is only "Generated with <name>", with or without a
 * leading emoji and a Markdown link, and person trailers such as
 * `Co-authored-by:`. A harness adds these by itself, and a pull request should
 * credit nobody the user did not name. Sentences that merely contain the words
 * stay, and so does anything inside a fenced code block. Idempotent.
 *
 * The bridge drops the same lines when it parses the tool call, but this text
 * arrives from the sandbox, so the control plane drops them again itself.
 */

const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;
const LEAD = String.raw`^[\s\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]*`;
const NAME = String.raw`(?:\[[^\]\n]{1,80}\]\([^)\s]{1,300}\)|[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59})`;
const GENERATED_LINE = new RegExp(
  String.raw`${LEAD}Generated (?:with|by) ${NAME}\s*[.!]?\s*$`,
  "iu",
);
const PERSON_TRAILER = /^\s*[A-Za-z][A-Za-z-]*-by\s*:\s*\S/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

export function isAttributionLine(line: string): boolean {
  return GENERATED_LINE.test(line) || PERSON_TRAILER.test(line);
}

export function withoutAttribution(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  let dropped = false;
  for (const line of text.replace(LINE_BREAKS, "\n").split("\n")) {
    const marker = FENCE.exec(line)?.[1] ?? null;
    if (fence !== null || marker !== null) {
      dropped = false;
    }
    if (fence !== null) {
      if (marker !== null && marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
      }
      kept.push(line);
      continue;
    }
    if (marker !== null) {
      fence = marker;
      kept.push(line);
      continue;
    }
    if (isAttributionLine(line)) {
      // The blank line that set it apart goes with it.
      while (kept.length > 0 && (kept[kept.length - 1] as string).trim() === "") {
        kept.pop();
      }
      dropped = true;
      continue;
    }
    if (dropped && line.trim() === "" && kept.length > 0) {
      dropped = false;
      kept.push("");
      continue;
    }
    dropped = false;
    kept.push(line);
  }
  return kept.join("\n").trim();
}
