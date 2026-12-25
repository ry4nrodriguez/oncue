/**
 * "N annotations" or "N quotes": a chip with a card that lists each one,
 * shown on hover or keyboard focus. The composer's chip can edit and remove
 * them; a sent message's chip only shows them. Every tag, excerpt and note is
 * the previewed page's, the agent's or the person's text and is rendered as
 * text only.
 */

import { annotationCount, quoteCount } from "@oncue/client";
import { MousePointerClick, Pencil, TextQuote, Trash2, X } from "lucide-react";
import { type FocusEvent, useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/** How long the card stays after the pointer leaves the chip and the card. */
const CLOSE_DELAY_MS = 150;

export interface ChipItem {
  readonly key: string;
  readonly number: number;
  /** An annotation's element. */
  readonly tag?: string | undefined;
  /** A quote's selected text. */
  readonly excerpt?: string | undefined;
  readonly note: string;
}

/** What the chip holds: preview annotations, marked in the brand colour, or quoted replies, in the text's own. */
export type ChipKind = "annotation" | "quote";

const KIND = {
  annotation: {
    Icon: MousePointerClick,
    iconClass: "text-accent",
    count: annotationCount,
    title: "Annotations",
  },
  quote: { Icon: TextQuote, iconClass: "text-text", count: quoteCount, title: "Quotes" },
} as const;

export function AnnotationChip({
  items,
  kind = "annotation",
  onClear,
  onEdit,
  onEditNote,
  onRemove,
  side = "top",
  align = "start",
  testId,
}: {
  items: readonly ChipItem[];
  kind?: ChipKind;
  /** Absent on a sent message, whose annotations cannot change. */
  onClear?: (() => void) | undefined;
  onEdit?: ((key: string) => void) | undefined;
  /** Edits an item's note in the card itself, where there is nowhere else to edit it. */
  onEditNote?: ((key: string, note: string) => void) | undefined;
  onRemove?: ((key: string) => void) | undefined;
  /** Where the card opens: above the composer, below a message. */
  side?: "top" | "bottom";
  /** Which edge of the chip the card lines up with; `end` also puts the chip at the row's end. */
  align?: "start" | "end";
  testId: string;
}) {
  const [open, setOpen] = useState(false);
  // The item whose note is being edited in the card, with what is typed so far.
  const [editing, setEditing] = useState<{ key: string; note: string } | null>(null);
  const cardId = useId();
  const closing = useRef<number | null>(null);
  const cancelClose = () => {
    if (closing.current !== null) {
      window.clearTimeout(closing.current);
      closing.current = null;
    }
  };
  useEffect(
    () => () => {
      if (closing.current !== null) {
        window.clearTimeout(closing.current);
      }
    },
    [],
  );
  if (items.length === 0) {
    return null;
  }
  const { Icon, iconClass, count, title } = KIND[kind];
  const saveNote = () => {
    if (editing !== null) {
      onEditNote?.(editing.key, editing.note.trim());
      setEditing(null);
    }
  };
  const leave = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      saveNote();
      setOpen(false);
    }
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the wrapper only tracks hover and focus for the card; its buttons are the controls
    <div
      className={cn("relative inline-flex", align === "end" ? "self-end" : "")}
      data-testid={testId}
      data-align={align}
      onMouseEnter={() => {
        cancelClose();
        setOpen(true);
      }}
      // A short wait, so a pointer that cuts a corner on its way to the card does not close it.
      onMouseLeave={() => {
        cancelClose();
        // A note being typed keeps the card until focus leaves it.
        if (editing !== null) {
          return;
        }
        closing.current = window.setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
      }}
      onFocus={() => setOpen(true)}
      onBlur={leave}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <span className="inline-flex items-center rounded-full border border-border bg-surface text-[12px] text-text">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={cardId}
          onClick={() => setOpen((value) => !value)}
          className="flex items-center gap-1.5 rounded-full py-0.5 pr-1.5 pl-2 outline-none hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
          data-testid={`${testId}-label`}
        >
          <Icon className={cn("size-3.5", iconClass)} aria-hidden="true" />
          {count(items.length)}
        </button>
        {onClear === undefined ? null : (
          <button
            type="button"
            aria-label={`Remove all ${kind}s`}
            onClick={onClear}
            className="mr-1 flex size-4 items-center justify-center rounded-full text-faint hover:bg-hover hover:text-text"
            data-testid={`${testId}-clear`}
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        )}
      </span>
      {open ? (
        // The gap between the chip and the card is this element's own padding,
        // so the pointer never leaves the wrapper on its way to the card.
        <div
          className={cn(
            "absolute z-30",
            align === "end" ? "right-0" : "left-0",
            side === "top" ? "bottom-full pb-1.5" : "top-full pt-1.5",
          )}
        >
          <section
            id={cardId}
            aria-label={title}
            className="w-72 rounded-xl border border-border bg-popover p-1.5 shadow-xl"
            data-testid={`${testId}-card`}
          >
            <ul className="max-h-64 space-y-0.5 overflow-y-auto">
              {items.map((item) => (
                <li
                  key={item.key}
                  className="flex items-start gap-2 rounded-lg px-1.5 py-1 text-[13px]"
                  data-testid={`${testId}-item`}
                >
                  <span className="w-3.5 shrink-0 text-center font-medium text-[12px] text-text tabular-nums leading-5">
                    {item.number}
                  </span>
                  {item.tag === undefined ? null : (
                    <code className="mt-0.5 shrink-0 rounded bg-surface px-1 font-mono text-[11px] text-muted-foreground">
                      {item.tag}
                    </code>
                  )}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    {item.excerpt === undefined ? null : (
                      <span
                        className="line-clamp-2 break-words border-border border-l-2 pl-1.5 text-[12px] text-muted-foreground"
                        data-testid={`${testId}-excerpt`}
                      >
                        {item.excerpt}
                      </span>
                    )}
                    {editing?.key === item.key ? (
                      <input
                        // biome-ignore lint/a11y/noAutofocus: the field opens at the person's click on Edit
                        autoFocus
                        aria-label={`Note on ${kind} ${item.number}`}
                        value={editing.note}
                        onChange={(event) =>
                          setEditing({ key: item.key, note: event.target.value })
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            saveNote();
                          } else if (event.key === "Escape") {
                            event.stopPropagation();
                            setEditing(null);
                          }
                        }}
                        className="rounded-md border border-border bg-transparent px-1.5 py-0.5 text-[13px] text-text outline-none focus:border-text/30"
                        data-testid={`${testId}-note-field`}
                      />
                    ) : item.note === "" && item.excerpt !== undefined ? null : (
                      <span className="break-words text-text">{item.note}</span>
                    )}
                  </span>
                  {onEdit === undefined && onEditNote === undefined ? null : (
                    <button
                      type="button"
                      aria-label={`Edit ${kind} ${item.number}`}
                      onClick={() =>
                        onEdit === undefined
                          ? setEditing({ key: item.key, note: item.note })
                          : onEdit(item.key)
                      }
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-faint hover:bg-hover hover:text-text"
                    >
                      <Pencil className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                  {onRemove === undefined ? null : (
                    <button
                      type="button"
                      aria-label={`Remove ${kind} ${item.number}`}
                      onClick={() => onRemove(item.key)}
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-faint hover:bg-hover hover:text-text"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </div>
      ) : null}
    </div>
  );
}
