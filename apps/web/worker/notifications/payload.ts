// The only place a notification's wire text is built (record 17). Its input
// type holds a title, a state, and a link and nothing else, so no code,
// command output, file name, or secret name can reach a push service or a
// webhook receiver through it.

/** Every state a notification can name. */
export const NOTIFICATION_STATES = [
  "approval",
  "question",
  "paused",
  "interrupted",
  "blocked",
  "failed",
  "verified",
  "completed_with_warnings",
  "completed",
  "test",
] as const;

export type NotificationState = (typeof NOTIFICATION_STATES)[number];

export type NotificationKind = "needs_you" | "finished" | "test";

export interface NotificationFacts {
  readonly kind: NotificationKind;
  readonly state: NotificationState;
  readonly title: string;
  readonly link: string;
}

/** The longest title sent; the session title is 80 characters already, so this only guards. */
export const MAX_TITLE_CHARS = 120;

const UNTITLED = "Untitled session";

/** Control characters and line breaks out, length bounded, never empty. */
export function cleanTitle(title: string | null): string {
  const flat = (title ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  if (flat.length === 0) {
    return UNTITLED;
  }
  return flat.length > MAX_TITLE_CHARS ? `${flat.slice(0, MAX_TITLE_CHARS - 1)}…` : flat;
}

const PHRASES: Record<NotificationState, string> = {
  approval: "needs your approval",
  question: "asked you a question",
  paused: "is paused",
  interrupted: "was interrupted",
  blocked: "is blocked",
  failed: "failed",
  verified: "finished and was verified",
  completed_with_warnings: "finished with warnings",
  completed: "is done",
  test: "is a test notification from OnCue",
};

/** The decrypted body of a Web Push message: exactly these three keys. */
export function pushPayload(facts: NotificationFacts): string {
  return JSON.stringify({ title: facts.title, state: facts.state, link: facts.link });
}

const WEBHOOK_TYPES: Record<NotificationKind, string> = {
  needs_you: "session.needs_you",
  finished: "session.finished",
  test: "test",
};

/** Slack reads `&`, `<`, and `>` as markup; escaped, a title cannot mention a channel or forge a link. */
function escapeForChat(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The webhook body. `text` is made from the same three facts, so a chat
 * tool's incoming webhook shows a line without any adapter.
 */
export function webhookBody(facts: NotificationFacts, id: string, occurredAt: string): string {
  return JSON.stringify({
    type: WEBHOOK_TYPES[facts.kind],
    id,
    occurredAt,
    session: { title: facts.title, state: facts.state, link: facts.link },
    text: `${escapeForChat(facts.title)} ${PHRASES[facts.state]}: ${facts.link}`,
  });
}
