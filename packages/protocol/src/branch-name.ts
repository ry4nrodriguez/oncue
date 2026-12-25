/**
 * A session's task branch name and how one is judged. Record 07 names a new
 * branch `oncue/<slug>-<4 hex>` at its first push, from what the work turned
 * out to be, so a session that never pushes leaves no branch. Shared because
 * the Worker names and records it, the bridge tells the agent the name a
 * rename will give, and the bridge refuses a push to any other ref.
 */
import { check, pipe, string } from "valibot";

export const BRANCH_PREFIX = "oncue/";
/**
 * Room for a generated session name of three to six words. Names made under
 * the earlier, shorter cap stay valid: `isBranchName` judges the whole name,
 * never the slug's length.
 */
export const SLUG_MAX_LENGTH = 48;
export const FALLBACK_SLUG = "task";
export const BRANCH_NAME_MAX_LENGTH = 96;
/** How many names one session's id can give one slug before naming gives up. */
export const BRANCH_NAME_ATTEMPTS = 4;

/**
 * Lowercase ASCII letters and digits joined by single hyphens, trimmed at both
 * ends, at most `SLUG_MAX_LENGTH` long, or "" when nothing is left. Leading
 * filler ("please", "can you") is dropped. A cut inside a word drops that
 * word's start when an earlier word can end the slug, so the name reads as words.
 */
export function branchSlugOf(text: string): string {
  const whole = text
    .toLowerCase()
    .replace(
      /^(?:(?:hello|hi|hey|great|ok|okay|please|can you|could you|i want you to|i would like you to)[\s,.!]+)+/,
      "",
    )
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (whole.length <= SLUG_MAX_LENGTH) {
    return whole;
  }
  const cut = whole.slice(0, SLUG_MAX_LENGTH);
  const lastBreak = cut.lastIndexOf("-");
  const midWord = whole[SLUG_MAX_LENGTH] !== "-";
  return (midWord && lastBreak > 0 ? cut.slice(0, lastBreak) : cut).replace(/-+$/, "");
}

/** `branchSlugOf`, or `FALLBACK_SLUG` when the text gives no letters or digits. */
export function deriveBranchSlug(text: string): string {
  const slug = branchSlugOf(text);
  return slug.length === 0 ? FALLBACK_SLUG : slug;
}

/**
 * Record 07's one naming rule: `oncue/<slug of the text>-<4 hex>`. The hex
 * comes from the session id, so the same session derives the same name; a
 * later `attempt` takes four other hex digits of it, for a name another
 * session of the repository already holds. Null past the last attempt or for
 * an id that is not a UUID. The text is only ever slugged, so a model's words
 * contribute nothing but `[a-z0-9-]`.
 */
export function sessionBranchName(
  text: string | null,
  sessionId: string,
  attempt: number,
): string | null {
  const hex = sessionId.replaceAll("-", "").toLowerCase();
  const end = hex.length - attempt * 4;
  if (!/^[0-9a-f]{32}$/.test(hex) || attempt < 0 || attempt >= BRANCH_NAME_ATTEMPTS) {
    return null;
  }
  return `${BRANCH_PREFIX}${deriveBranchSlug(text ?? "")}-${hex.slice(end - 4, end)}`;
}

/**
 * `oncue/` (the prefix the push webhook's incident rule recognises) followed
 * by a ref git-check-ref-format accepts, short enough for a pull request
 * title.
 */
export function isBranchName(name: string): boolean {
  return (
    name.startsWith(BRANCH_PREFIX) &&
    name.length > BRANCH_PREFIX.length &&
    name.length <= BRANCH_NAME_MAX_LENGTH &&
    /^[A-Za-z0-9._/-]+$/.test(name) &&
    !name.includes("..") &&
    !name.includes("//") &&
    !name.includes("@{") &&
    !name.endsWith("/") &&
    !name.endsWith(".") &&
    name.split("/").every((component) => !component.startsWith(".") && !component.endsWith(".lock"))
  );
}

export const branchName = pipe(
  string(),
  check(isBranchName, "a branch name is oncue/ followed by a ref-safe slug"),
);
