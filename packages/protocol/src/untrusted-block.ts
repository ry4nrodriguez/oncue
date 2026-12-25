/**
 * Text OnCue did not write, made safe to hand a model inside a labelled block:
 * what GitHub's CI and reviewers wrote (the Worker's fix runs) and what a web
 * page showed the agent's browser (the bridge's browser tools).
 *
 * The block's markers carry a random nonce, and every run of three or more
 * angle brackets inside the content is replaced, so the text can neither close
 * the block nor open one of its own. A block is a label for the model, not a
 * sandbox: what keeps the agent in bounds is what OnCue lets it do.
 */

/** Control, format, private-use, and lone surrogate characters, except newline and tab. */
const INVISIBLE = /[\p{Cf}\p{Co}\p{Cs}]|(?![\n\t])\p{Cc}/gu;

const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;

/** Three or more of either bracket: the shape of a marker. */
const OPEN_RUN = /<{3,}/g;
const CLOSE_RUN = />{3,}/g;

const CUT_MARK = "\n(cut)";

/** Who wrote a block's content, as its markers name it. Never a value from the text itself. */
export type UntrustedSource = "github" | "page" | "notion";

/**
 * Untrusted text made safe to sit inside a block: invisible characters
 * removed, line breaks made `\n`, marker-shaped bracket runs replaced, and cut
 * at `maxChars` with a visible mark. Idempotent on its own output.
 */
export function cleanUntrusted(text: string, maxChars: number): string {
  const cleaned = text
    .replace(LINE_BREAKS, "\n")
    .replace(INVISIBLE, "")
    .replace(OPEN_RUN, (run) => "\u2039".repeat(run.length))
    .replace(CLOSE_RUN, (run) => "\u203a".repeat(run.length));
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  // A cut between the halves of a surrogate pair would leave half a character.
  const kept = cleaned
    .slice(0, Math.max(0, maxChars - CUT_MARK.length))
    .replace(/[\uD800-\uDBFF]$/, "");
  return `${kept}${CUT_MARK}`;
}

/** The last `maxChars` of a log, which is where a runner prints its failure. */
export function cleanLogTail(text: string, maxChars: number): string {
  const cleaned = cleanUntrusted(text, Number.MAX_SAFE_INTEGER);
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  const mark = "(start cut)\n";
  const kept = cleaned
    .slice(cleaned.length - Math.max(0, maxChars - mark.length))
    .replace(/^[\uDC00-\uDFFF]/, "");
  return `${mark}${kept}`;
}

/** Eight random bytes as hex: a block's nonce, new for every instruction or tool answer. */
export function newNonce(): string {
  // The package is typed without a platform; the Worker and the bridge both have Web Crypto.
  const { crypto } = globalThis as unknown as {
    readonly crypto: { getRandomValues(array: Uint8Array): Uint8Array };
  };
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A block's content between its two markers. The content must already be cleaned. */
export function untrustedBlockOf(
  source: UntrustedSource,
  cleanedContent: string,
  nonce: string,
): string {
  return `<<<untrusted-${source} n=${nonce}>>>\n${cleanedContent}\n<<<end untrusted-${source} n=${nonce}>>>`;
}
