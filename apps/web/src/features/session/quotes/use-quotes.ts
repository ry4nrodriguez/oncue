/**
 * The quotes of one session screen: passages of the agent's replies the
 * person selected and noted, waiting to go with the composer's next message
 * (record 13, "Quoting a reply"). They live in memory only: a reload or
 * another session starts with none.
 */

import { MAX_QUOTES, type Quote, withQuotes } from "@oncue/client";
import { useCallback, useMemo, useReducer, useRef } from "react";

export type QuotesAction =
  | { readonly type: "add"; readonly quote: Quote }
  | { readonly type: "update"; readonly id: string; readonly note: string }
  | { readonly type: "remove"; readonly id: string }
  | { readonly type: "clear" }
  | { readonly type: "sent"; readonly ids: readonly string[] };

export function quotesReducer(state: readonly Quote[], action: QuotesAction): readonly Quote[] {
  switch (action.type) {
    case "add":
      return state.length >= MAX_QUOTES || state.some((one) => one.id === action.quote.id)
        ? state
        : [...state, action.quote];
    case "update":
      return state.some((one) => one.id === action.id)
        ? state.map((one) => (one.id === action.id ? { ...one, note: action.note } : one))
        : state;
    case "remove":
      return state.some((one) => one.id === action.id)
        ? state.filter((one) => one.id !== action.id)
        : state;
    case "clear":
      return state.length === 0 ? state : [];
    case "sent": {
      // Only what went out goes; one added while the send was out stays.
      const sent = new Set(action.ids);
      return state.filter((one) => !sent.has(one.id));
    }
  }
}

export interface QuotesApi {
  readonly list: readonly Quote[];
  /** Whether another quote fits. */
  readonly full: boolean;
  add(text: string, note: string): void;
  update(id: string, note: string): void;
  remove(id: string): void;
  clear(): void;
  /** The list as it is now, for a send that must not wait for a render. */
  current(): readonly Quote[];
  /** Called once a message carrying these quotes was accepted. */
  sent(ids: readonly string[]): void;
}

export const TOO_LONG_WITH_QUOTES =
  "The message and its quotes are too long to send together. Shorten the message or remove some quotes.";

/**
 * Sends a message with the quotes held now, and lets them go only when the
 * message was accepted; a refused, unanswered, or too-long send keeps them
 * for the next try. With none held, the text goes as it is.
 */
export async function sendQuoted(args: {
  readonly quotes: Pick<QuotesApi, "current" | "sent">;
  readonly text: string;
  readonly maxChars: number;
  readonly send: (text: string) => Promise<boolean | "unanswered"> | boolean | "unanswered";
  readonly onTooLong: () => void;
}): Promise<boolean | "unanswered"> {
  const carried = args.quotes.current();
  if (carried.length === 0) {
    return args.send(args.text);
  }
  const full = withQuotes(args.text, carried);
  if (full.length > args.maxChars) {
    args.onTooLong();
    return false;
  }
  const result = await args.send(full);
  if (result === true) {
    args.quotes.sent(carried.map((one) => one.id));
  }
  return result;
}

export function useQuotes(): QuotesApi {
  const [list, dispatch] = useReducer(quotesReducer, []);
  const latest = useRef(list);
  latest.current = list;
  const next = useRef(0);
  const add = useCallback((text: string, note: string) => {
    next.current += 1;
    dispatch({ type: "add", quote: { id: `quote-${next.current}`, text, note } });
  }, []);
  const update = useCallback(
    (id: string, note: string) => dispatch({ type: "update", id, note }),
    [],
  );
  const remove = useCallback((id: string) => dispatch({ type: "remove", id }), []);
  const clear = useCallback(() => dispatch({ type: "clear" }), []);
  const current = useCallback(() => latest.current, []);
  const sent = useCallback((ids: readonly string[]) => dispatch({ type: "sent", ids }), []);
  return useMemo(
    () => ({
      list,
      full: list.length >= MAX_QUOTES,
      add,
      update,
      remove,
      clear,
      current,
      sent,
    }),
    [list, add, update, remove, clear, current, sent],
  );
}
