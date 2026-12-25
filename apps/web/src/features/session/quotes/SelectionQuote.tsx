/**
 * Selecting text in one of the agent's replies shows a small bar beside it
 * (record 13, "Quoting a reply"): **Ask in side chat** quotes the selection
 * into the side chat's next question, and **Quote** grows the bar into a card
 * with an excerpt and a note field, whose Enter adds the quote to the
 * composer's chip. Only text inside `[data-quote-scope]`, in a finished reply
 * of the agent's, is offered; the person's own words and tool output are not.
 */

import { CornerDownLeft, MessageSquare, TextQuote } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

/** Rows whose text can be quoted. */
export const QUOTABLE = "[data-quotable]";
/** The conversation the bar serves; a reply drawn elsewhere, as in a subagent's steps, is not offered. */
export const QUOTE_SCOPE = "[data-quote-scope]";

/** The gap between the selection and the bar, and the room kept from the window's edges. */
const GAP = 8;
const EDGE = 12;
/** The card's width in pixels, so it can be kept inside the window. */
const CARD_WIDTH = 320;

interface Rect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly width: number;
}

interface Picked {
  readonly text: string;
  readonly range: Range;
  readonly rect: Rect;
}

function rectOf(range: Range): Rect | null {
  const box = range.getBoundingClientRect();
  // A range whose text was redrawn away measures nothing.
  return box.width === 0 && box.height === 0
    ? null
    : { top: box.top, bottom: box.bottom, left: box.left, width: box.width };
}

/** The selection, when it lies inside one quotable reply in the scope. */
export function quotableSelection(selection: Selection | null): Picked | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const common = range.commonAncestorContainer;
  const element = common instanceof Element ? common : common.parentElement;
  const row = element?.closest(QUOTABLE);
  if (row === null || row === undefined || row.closest(QUOTE_SCOPE) === null) {
    return null;
  }
  const text = selection.toString().trim();
  const rect = rectOf(range);
  return text === "" || rect === null ? null : { text, range: range.cloneRange(), rect };
}

export function SelectionQuote({
  onAskInSideChat,
  onQuote,
  canQuote = true,
}: {
  /** Quotes the selection into the side chat's next question. */
  onAskInSideChat: (text: string) => void;
  /** Adds the selection and its note to the composer's quotes. */
  onQuote: (text: string, note: string) => void;
  /** False once the composer holds as many quotes as one message carries. */
  canQuote?: boolean | undefined;
}) {
  const [picked, setPicked] = useState<Picked | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [note, setNote] = useState("");
  const box = useRef<HTMLDivElement | null>(null);
  const pointerDown = useRef(false);
  const quotingRef = useRef(false);
  quotingRef.current = quoting;

  const close = useCallback(() => {
    setPicked(null);
    setQuoting(false);
    setNote("");
  }, []);

  useEffect(() => {
    const read = () => {
      if (!quotingRef.current) {
        setPicked(quotableSelection(document.getSelection()));
      }
    };
    const onSelectionChange = () => {
      // While the pointer drags, the bar waits for it to let go; a selection
      // made by keyboard or a touch's handles shows it at once.
      if (pointerDown.current) {
        if (document.getSelection()?.isCollapsed !== false && !quotingRef.current) {
          setPicked(null);
        }
        return;
      }
      read();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (box.current?.contains(event.target as Node | null) === true) {
        return;
      }
      pointerDown.current = true;
      // A click elsewhere puts the card away; the quote was not added.
      if (quotingRef.current) {
        close();
      }
    };
    const onPointerUp = () => {
      if (!pointerDown.current) {
        return;
      }
      pointerDown.current = false;
      read();
    };
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
    };
  }, [close]);

  // The bar follows its text as the conversation scrolls or the window changes size.
  const shown = picked !== null;
  useEffect(() => {
    if (!shown) {
      return;
    }
    const follow = () => {
      setPicked((current) => {
        if (current === null) {
          return null;
        }
        const rect = rectOf(current.range);
        return rect === null ? current : { ...current, rect };
      });
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        close();
      }
    };
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [shown, close]);

  if (picked === null) {
    return null;
  }

  const finish = () => {
    document.getSelection()?.removeAllRanges();
    close();
  };
  const ask = () => {
    onAskInSideChat(picked.text);
    finish();
  };
  const add = () => {
    onQuote(picked.text, note.trim());
    finish();
  };
  const onNoteKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      add();
    }
  };

  const { rect } = picked;
  // Above the selection, or below it where the window's top leaves no room.
  const below = rect.top < 120;
  const half = (quoting ? CARD_WIDTH : 0) / 2 + EDGE;
  const center = Math.min(
    Math.max(rect.left + rect.width / 2, half),
    Math.max(half, window.innerWidth - half),
  );

  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label={quoting ? "Quote this" : "Selected text"}
      className={cn(
        "fixed z-50 -translate-x-1/2 rounded-xl border border-border bg-popover shadow-xl",
        below ? "" : "-translate-y-full",
        quoting ? "flex flex-col gap-2 p-2" : "flex items-center gap-0.5 p-1",
      )}
      style={{
        left: center,
        top: below ? rect.bottom + GAP : rect.top - GAP,
        ...(quoting ? { width: CARD_WIDTH } : {}),
      }}
      data-testid={quoting ? "quote-card" : "selection-bar"}
      // The selection stays while a button of the bar is pressed.
      onMouseDown={(event) => {
        if (!quoting) {
          event.preventDefault();
        }
      }}
    >
      {quoting ? (
        <>
          <p
            className="line-clamp-3 whitespace-pre-wrap break-words border-border border-l-2 pl-2 text-[12px] text-muted-foreground"
            data-testid="quote-card-excerpt"
          >
            {picked.text}
          </p>
          <div className="flex items-center gap-2 rounded-lg border border-border bg-hover px-2 py-1 focus-within:border-text/30">
            <input
              // biome-ignore lint/a11y/noAutofocus: the field opens at the person's click on Quote
              autoFocus
              aria-label="Note on this quote"
              value={note}
              placeholder="Add a note, then press Enter"
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={onNoteKeyDown}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-text outline-none placeholder:text-faint"
              data-testid="quote-card-note"
            />
            <button
              type="button"
              aria-label="Add the quote"
              onClick={add}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-text hover:bg-hover-strong"
              data-testid="quote-card-add"
            >
              <CornerDownLeft className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={ask}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12.5px] text-text hover:bg-hover"
            data-testid="selection-ask"
          >
            <MessageSquare className="size-3.5 text-faint" aria-hidden="true" />
            Ask in side chat
          </button>
          <button
            type="button"
            disabled={!canQuote}
            title={canQuote ? undefined : "The message already carries as many quotes as it can."}
            onClick={() => setQuoting(true)}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12.5px] text-text hover:bg-hover disabled:text-faint disabled:hover:bg-transparent"
            data-testid="selection-quote"
          >
            <TextQuote className="size-3.5 text-faint" aria-hidden="true" />
            Quote
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
