/**
 * What a side-panel pane shows when it has nothing running or nothing to list
 * yet: a mark, a title, a sentence or two and its buttons, in the middle of
 * the pane. A pane with real content draws from the top instead.
 */

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function PaneEmpty({
  icon,
  title,
  children,
  actions,
  testId,
  wide = false,
  className,
}: {
  /** The pane's own mark, drawn small in a soft tile. */
  icon: ReactNode;
  title: ReactNode;
  /** The sentence or two under the title; also blocks such as an example or an output tail. */
  children?: ReactNode;
  /** The buttons for what can be done from here. */
  actions?: ReactNode;
  testId?: string;
  /** Room for a block of code or output under the words. */
  wide?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        // The bottom padding lifts the block a little above the true middle, where it reads as centred.
        "flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 pt-6 pb-16 text-center",
        className,
      )}
      data-testid={testId}
      data-pane-empty="true"
    >
      <div className={cn("flex w-full flex-col items-center", wide ? "max-w-md" : "max-w-xs")}>
        <span className={PANE_EMPTY_MARK} aria-hidden="true">
          {icon}
        </span>
        <p className="mt-3 font-medium text-[14px] text-text">{title}</p>
        {children === undefined || children === null ? null : (
          <div className="mt-1.5 w-full space-y-2 text-[13px] text-muted-foreground leading-5">
            {children}
          </div>
        )}
        {actions === undefined || actions === null ? null : (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{actions}</div>
        )}
      </div>
    </div>
  );
}

/** The pane's mark: a soft tile with no outline, so it reads as part of the pane. */
export const PANE_EMPTY_MARK =
  "flex size-10 items-center justify-center rounded-xl bg-hover text-muted-foreground [&_svg]:size-[18px]";

/**
 * The button an empty pane offers: the same soft fill as the mark and no
 * outline. An outlined button with a clear middle reads as a dark hole on a
 * dark pane.
 */
export const PANE_EMPTY_ACTION =
  "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-hover px-3 font-medium text-[13px] text-text transition-colors hover:bg-hover-strong focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 disabled:opacity-50";
