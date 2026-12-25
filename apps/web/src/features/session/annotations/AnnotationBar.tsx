/**
 * The bar over the bottom of the preview while annotating: how many there
 * are, remove them all, send them, or leave annotation mode with them kept.
 */

import { ArrowUp, Trash2, X } from "lucide-react";

export function AnnotationBar({
  count,
  onClear,
  onSend,
  onClose,
}: {
  count: number;
  onClear: () => void;
  onSend: () => void;
  onClose: () => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Annotations"
      className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-popover py-1 pr-1 pl-3 text-[12px] text-text shadow-xl"
      data-testid="annotation-bar"
    >
      <span className="mr-1 whitespace-nowrap" data-testid="annotation-bar-count">
        Annotating · {count}
      </span>
      <button
        type="button"
        aria-label="Remove all annotations"
        onClick={onClear}
        className="flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-hover hover:text-text"
        data-testid="annotation-bar-clear"
      >
        <Trash2 className="size-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onSend}
        className="flex h-7 items-center gap-1 rounded-full bg-text pr-3 pl-2 font-medium text-canvas transition-opacity hover:opacity-85"
        data-testid="annotation-bar-send"
      >
        <ArrowUp className="size-3.5" strokeWidth={2.25} aria-hidden="true" />
        Send
      </button>
      <button
        type="button"
        aria-label="Leave annotation mode"
        onClick={onClose}
        className="flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-hover hover:text-text"
        data-testid="annotation-bar-close"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
