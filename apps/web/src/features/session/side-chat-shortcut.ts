/**
 * The side chat's keyboard shortcut: the platform's command key with the
 * semicolon. Either ⌘ or Ctrl is taken, so one rule serves every keyboard.
 */

/** The tooltip on the Side chat tab. */
export const SIDE_CHAT_SHORTCUT_HINT = "Side chat (⌘; or Ctrl+;)";

/** The fields `KeyboardEvent` carries that the rule reads. */
export interface ShortcutKeys {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

export function isSideChatShortcut(event: ShortcutKeys): boolean {
  return event.key === ";" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
}

/** The side chat's question field, which the shortcut toggles focus on. */
export const SIDE_CHAT_FIELD = '[data-testid="side-chat-field"]';
