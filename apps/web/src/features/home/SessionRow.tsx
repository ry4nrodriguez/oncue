/**
 * One session's row in the sidebar: its status mark, title, the harness it
 * runs, its options, and a card on hover saying when it was last worked on
 * and where.
 */

import type { SessionSummary } from "@oncue/client";
import {
  activityLabel,
  folderName,
  lastWorked,
  NO_REPOSITORY_FOLDER,
  type SessionActivity,
} from "@oncue/client";
import { RUNTIME_CATALOG } from "@oncue/protocol";
import { Folder, GitBranch } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { NavLink } from "react-router";
import { HarnessMark } from "@/features/harnesses/HarnessMark";
import { cn } from "@/lib/utils";
import { SessionMenu } from "./SessionMenu";
import { MATRIX_PATH, MATRIX_REST, matrixDelayMs, matrixOpacity } from "./status-matrix";

/**
 * One status slot per row, all one size so the titles line up: working is a
 * grey dot matrix (`WorkingMatrix`), needs you a yellow dot, finished a blue
 * one, and anything else an empty slot. The words are the accessible name, so
 * colour never carries meaning alone; the empty slot is hidden from assistive
 * technology.
 */
const MARK_CLASS: Record<SessionActivity["kind"], string> = {
  working: "text-faint",
  needs_you: "rounded-full bg-attention",
  finished: "rounded-full bg-finished",
  idle: "",
};

/**
 * Pins the working matrix's phase to the page clock. Re-sorting moves DOM
 * nodes, which restarts their CSS animations; starting each at the timeline's
 * origin keeps every working mark in step. Runs after every render.
 */
export function syncToTimeline(element: Element | null): void {
  if (element === null || typeof element.getAnimations !== "function") {
    return;
  }
  for (const animation of element.getAnimations({ subtree: true })) {
    if (animation.startTime !== 0) {
      animation.startTime = 0;
    }
  }
}

/** The matrix's dots are 2.5 units across on a 3.75 unit pitch, in a 10 unit box. */
const DOT_RADIUS = 1.25;
const cell = (index: number) => DOT_RADIUS + index * 3.75;

function WorkingMatrix() {
  return (
    // Drawn a pixel past the slot on every side: nine dots need the room, and
    // the slot keeps the size of the solid dots.
    <svg
      viewBox="0 0 10 10"
      fill="currentColor"
      aria-hidden="true"
      className="-m-px block size-2.5"
    >
      <circle cx={cell(1)} cy={cell(1)} r={DOT_RADIUS} opacity={MATRIX_REST} />
      {MATRIX_PATH.map(([column, row], index) => (
        <circle
          key={`${column}-${row}`}
          className="status-matrix-dot"
          cx={cell(column)}
          cy={cell(row)}
          r={DOT_RADIUS}
          style={{ opacity: matrixOpacity(index, 0), animationDelay: `${matrixDelayMs(index)}ms` }}
        />
      ))}
    </svg>
  );
}

export function StatusDot({ activity }: { activity: SessionActivity }) {
  const label = activityLabel(activity);
  const ref = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    syncToTimeline(ref.current);
  });
  const shared = {
    ref,
    "data-testid": "session-status-dot",
    "data-activity": activity.kind,
    className: cn("size-2 shrink-0", MARK_CLASS[activity.kind]),
  };
  if (label === null) {
    return <span aria-hidden="true" {...shared} />;
  }
  return (
    <span role="img" aria-label={label} title={label} {...shared}>
      {activity.kind === "working" ? <WorkingMatrix /> : null}
    </span>
  );
}

/** How long the pointer rests on a row before a title that does not fit starts to scroll. */
export const TITLE_SCROLL_DELAY_MS = 250;
/** The scroll's speed, so a longer title takes longer rather than moving faster. */
export const TITLE_SCROLL_PX_PER_SECOND = 100;
/** A title cut off by a few pixels still glides rather than jumps. */
export const TITLE_SCROLL_MIN_SECONDS = 0.3;

/**
 * Scrolls a title that does not fit, like film credits: once the pointer has
 * rested on the row, the text slides left by what is cut off, and it resets
 * when the pointer leaves. `hidden` is how far to move, 0 at rest. The slide
 * is a transform, which the compositor moves without laying the line out
 * again. A reader who asked for less motion keeps the title still.
 */
export function titleScrollSeconds(hidden: number): number {
  return Math.max(TITLE_SCROLL_MIN_SECONDS, hidden / TITLE_SCROLL_PX_PER_SECOND);
}

function useTitleScroll() {
  const titleRef = useRef<HTMLSpanElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hidden, setHidden] = useState(0);

  const cancel = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };
  // A row removed mid-hover must not set state afterwards.
  useEffect(
    () => () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
      }
    },
    [],
  );

  const onMouseEnter = () => {
    cancel();
    timer.current = setTimeout(() => {
      timer.current = null;
      const title = titleRef.current;
      const still =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (title !== null && !still) {
        setHidden(Math.max(0, title.scrollWidth - title.clientWidth));
      }
    }, TITLE_SCROLL_DELAY_MS);
  };
  const onMouseLeave = () => {
    cancel();
    setHidden(0);
  };
  return { titleRef, hidden, onMouseEnter, onMouseLeave };
}

/** The room the harness mark takes at the row's right edge, and the options button beside it on hover. */
const HARNESS_SLOT = "pr-8";

/**
 * The title's right end fades out on hover, where the harness mark has moved
 * in over it to make room for the options button, so a long name runs under
 * the controls instead of stopping short of them.
 */
const TITLE_FADE =
  "group-hover/row:[mask-image:linear-gradient(to_right,black_calc(100%-40px),transparent_calc(100%-22px))] group-focus-within/row:[mask-image:linear-gradient(to_right,black_calc(100%-40px),transparent_calc(100%-22px))] group-has-[[data-popup-open]]/row:[mask-image:linear-gradient(to_right,black_calc(100%-40px),transparent_calc(100%-22px))]";

/** While the options button shows, the harness mark steps left by the button's width. */
const HARNESS_SHIFT =
  "group-hover/row:-translate-x-6 group-focus-within/row:-translate-x-6 group-has-[[data-popup-open]]/row:-translate-x-6";

/** How long the pointer rests on a row before its card shows. */
export const CARD_DELAY_MS = 450;

/** Where the card sits: beside the row, level with it. */
interface CardPlace {
  readonly left: number;
  readonly top: number;
}

/**
 * The card beside a row the pointer rests on, or that the keyboard reached:
 * the full title, when the session was last worked on, its folder, and its
 * branch. Drawn in the page's top layer, since the sidebar clips what is
 * inside it.
 */
function SessionCard({
  id,
  session,
  place,
}: {
  id: string;
  session: SessionSummary;
  place: CardPlace;
}) {
  return createPortal(
    <div
      id={id}
      role="tooltip"
      data-testid="session-card"
      style={{ left: place.left, top: place.top }}
      className="pointer-events-none fixed z-50 w-[260px] rounded-lg border border-border bg-popover px-3 py-2 shadow-xl"
    >
      <div className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 truncate text-[13px] text-text">{session.title}</span>
        <span
          className="shrink-0 text-[12px] text-muted-foreground"
          data-testid="session-card-when"
        >
          {lastWorked(session.lastActiveAt)}
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-2 text-[12px] text-muted-foreground">
        <Folder className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate" data-testid="session-card-folder">
          {folderName(session.repository ?? NO_REPOSITORY_FOLDER)}
        </span>
      </div>
      {session.branch === null ? null : (
        <div className="mt-1 flex items-center gap-2 text-[12px] text-muted-foreground">
          <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
          <span
            className="min-w-0 truncate font-mono text-[11.5px]"
            data-testid="session-card-branch"
          >
            {session.branch}
          </span>
        </div>
      )}
    </div>,
    document.body,
  );
}

function useSessionCard() {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [place, setPlace] = useState<CardPlace | null>(null);
  const cancel = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };
  // A row removed mid-hover must not set state afterwards.
  useEffect(
    () => () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
      }
    },
    [],
  );
  const show = (delayMs: number) => {
    cancel();
    timer.current = setTimeout(() => {
      timer.current = null;
      const row = rowRef.current;
      if (row !== null) {
        const box = row.getBoundingClientRect();
        setPlace({ left: box.right + 10, top: box.top });
      }
    }, delayMs);
  };
  const hide = () => {
    cancel();
    setPlace(null);
  };
  return { rowRef, place, show, hide };
}

/**
 * One session. The link and its options menu are siblings, since a button
 * inside an anchor is invalid for browsers and screen readers. The harness the
 * session runs is marked at the row's right edge; the options button shows
 * beside it on hover, on focus, and while its menu is open, and holds the pin.
 */
export function SessionRow({
  session,
  onTogglePin,
  indented = false,
}: {
  session: SessionSummary;
  onTogglePin?: ((sessionId: string) => void) | undefined;
  /** A row inside a folder sits a step in from the folder's name. */
  indented?: boolean;
}) {
  const { titleRef, hidden, onMouseEnter, onMouseLeave } = useTitleScroll();
  const card = useSessionCard();
  const cardId = useId();
  const harness = session.runtime;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hovering only scrolls a title the link already names in full and shows a card the link is described by.
    <div
      ref={card.rowRef}
      className="group/row relative"
      onMouseEnter={() => {
        onMouseEnter();
        card.show(CARD_DELAY_MS);
      }}
      onMouseLeave={() => {
        onMouseLeave();
        card.hide();
      }}
      // The card would cover a menu the row opened.
      onPointerDown={card.hide}
    >
      <NavLink
        to={`/sessions/${session.sessionId}`}
        aria-describedby={card.place === null ? undefined : cardId}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) {
            card.show(0);
          }
        }}
        onBlur={card.hide}
        className={({ isActive }) =>
          cn(
            "flex w-full min-w-0 items-center gap-2.5 rounded-md py-1.5 text-left transition-colors",
            indented ? "pl-7" : "pl-2",
            // The open session is a shade stronger than a hovered one.
            isActive ? "bg-hover-strong" : "hover:bg-hover",
            harness === null ? "pr-8" : HARNESS_SLOT,
          )
        }
      >
        <StatusDot activity={session.activity} />
        <span className={cn("min-w-0 flex-1 overflow-hidden text-[13px] text-text", TITLE_FADE)}>
          <span
            ref={titleRef}
            data-testid="session-title"
            // At rest the title cuts itself off with an ellipsis; scrolling,
            // it is its full width and the span around it does the cutting.
            className={cn("block", hidden > 0 ? "w-max whitespace-nowrap" : "truncate")}
            style={
              hidden > 0
                ? {
                    transform: `translateX(-${hidden}px)`,
                    transition: `transform ${titleScrollSeconds(hidden)}s ease-in-out`,
                    willChange: "transform",
                  }
                : undefined
            }
          >
            {session.title}
          </span>
        </span>
      </NavLink>
      {harness === null ? null : (
        // Over the link, not in it, and deaf to the pointer, so the row stays one target.
        <span
          role="img"
          aria-label={`Runs on ${RUNTIME_CATALOG[harness].name}`}
          title={RUNTIME_CATALOG[harness].name}
          data-testid="session-harness"
          data-harness={harness}
          className={cn(
            "pointer-events-none absolute top-1/2 right-2 flex size-4 -translate-y-1/2 items-center justify-center opacity-70 transition-transform duration-150",
            HARNESS_SHIFT,
          )}
        >
          <HarnessMark id={harness} className="h-3.5 w-auto" />
        </span>
      )}
      <SessionMenu
        sessionId={session.sessionId}
        title={session.title}
        archived={session.archived}
        runOpen={session.runOpen}
        pin={
          onTogglePin === undefined
            ? undefined
            : { pinned: session.pinned, onToggle: () => onTogglePin(session.sessionId) }
        }
        triggerClassName="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 data-[popup-open]:opacity-100"
      />
      {card.place === null ? null : (
        <SessionCard id={cardId} session={session} place={card.place} />
      )}
    </div>
  );
}
