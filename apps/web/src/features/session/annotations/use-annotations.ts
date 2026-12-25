/**
 * The preview annotations of one session screen, shared by the Preview pane,
 * its bar, and the composer (record 13, "Preview annotations"). They live in
 * memory only: a reload or another session starts with none.
 */

import { type PreviewAnnotation, withAnnotations } from "@oncue/client";
import { useCallback, useMemo, useReducer, useRef } from "react";
import { ANNOTATION_LIMITS } from "./frame-messages";

export interface AnnotationsState {
  readonly list: readonly PreviewAnnotation[];
  /** Whether the preview is in annotation mode. */
  readonly mode: boolean;
  /** A pin the person asked to edit from the composer's card; `seq` makes a repeat a new ask. */
  readonly edit: { readonly id: string; readonly seq: number } | null;
}

export type AnnotationsAction =
  | { readonly type: "mode"; readonly on: boolean }
  | { readonly type: "add"; readonly annotation: PreviewAnnotation }
  | { readonly type: "update"; readonly id: string; readonly note: string }
  | { readonly type: "remove"; readonly id: string }
  | { readonly type: "clear" }
  | { readonly type: "sent"; readonly ids: readonly string[] }
  | { readonly type: "edit"; readonly id: string };

export const INITIAL_ANNOTATIONS: AnnotationsState = { list: [], mode: false, edit: null };

export function annotationsReducer(
  state: AnnotationsState,
  action: AnnotationsAction,
): AnnotationsState {
  switch (action.type) {
    case "mode":
      return state.mode === action.on ? state : { ...state, mode: action.on };
    case "add":
      // The frame may repeat itself or run past the bound; neither adds a second copy.
      if (
        state.list.length >= ANNOTATION_LIMITS.annotations ||
        state.list.some((one) => one.id === action.annotation.id)
      ) {
        return state;
      }
      return { ...state, list: [...state.list, action.annotation] };
    case "update":
      return state.list.some((one) => one.id === action.id)
        ? {
            ...state,
            list: state.list.map((one) =>
              one.id === action.id ? { ...one, note: action.note } : one,
            ),
          }
        : state;
    case "remove":
      return state.list.some((one) => one.id === action.id)
        ? { ...state, list: state.list.filter((one) => one.id !== action.id) }
        : state;
    case "clear":
      return state.list.length === 0 ? state : { ...state, list: [] };
    case "sent": {
      // Only what went out goes; one added while the send was out stays.
      const sent = new Set(action.ids);
      return { ...state, list: state.list.filter((one) => !sent.has(one.id)) };
    }
    case "edit":
      return {
        ...state,
        mode: true,
        edit: { id: action.id, seq: (state.edit?.seq ?? 0) + 1 },
      };
  }
}

export interface AnnotationsApi extends AnnotationsState {
  setMode(on: boolean): void;
  add(annotation: PreviewAnnotation): void;
  update(id: string, note: string): void;
  remove(id: string): void;
  clear(): void;
  /** Opens that pin's bubble in the preview. */
  requestEdit(id: string): void;
  /** The list as it is now, for a send that must not wait for a render. */
  current(): readonly PreviewAnnotation[];
  /** Called once a message carrying these annotations was accepted. */
  sent(ids: readonly string[]): void;
}

export const TOO_LONG_WITH_ANNOTATIONS =
  "The message and its annotations are too long to send together. Shorten the message or remove some annotations.";

/**
 * Sends a message with the annotations held now, and lets them go only when
 * the message was accepted; a refused, unanswered, or too-long send keeps
 * them for the next try. With none held, the text goes as it is.
 */
export async function sendAnnotated(args: {
  readonly annotations: Pick<AnnotationsApi, "current" | "sent">;
  readonly text: string;
  readonly maxChars: number;
  readonly send: (text: string) => Promise<boolean | "unanswered"> | boolean | "unanswered";
  readonly onTooLong: () => void;
}): Promise<boolean | "unanswered"> {
  const carried = args.annotations.current();
  if (carried.length === 0) {
    return args.send(args.text);
  }
  const full = withAnnotations(args.text, carried);
  if (full.length > args.maxChars) {
    args.onTooLong();
    return false;
  }
  const result = await args.send(full);
  if (result === true) {
    args.annotations.sent(carried.map((one) => one.id));
  }
  return result;
}

export function useAnnotations(): AnnotationsApi {
  const [state, dispatch] = useReducer(annotationsReducer, INITIAL_ANNOTATIONS);
  const latest = useRef(state.list);
  latest.current = state.list;
  const setMode = useCallback((on: boolean) => dispatch({ type: "mode", on }), []);
  const add = useCallback(
    (annotation: PreviewAnnotation) => dispatch({ type: "add", annotation }),
    [],
  );
  const update = useCallback(
    (id: string, note: string) => dispatch({ type: "update", id, note }),
    [],
  );
  const remove = useCallback((id: string) => dispatch({ type: "remove", id }), []);
  const clear = useCallback(() => dispatch({ type: "clear" }), []);
  const requestEdit = useCallback((id: string) => dispatch({ type: "edit", id }), []);
  const current = useCallback(() => latest.current, []);
  const sent = useCallback((ids: readonly string[]) => dispatch({ type: "sent", ids }), []);
  return useMemo(
    () => ({
      ...state,
      setMode,
      add,
      update,
      remove,
      clear,
      requestEdit,
      current,
      sent,
    }),
    [state, setMode, add, update, remove, clear, requestEdit, current, sent],
  );
}
