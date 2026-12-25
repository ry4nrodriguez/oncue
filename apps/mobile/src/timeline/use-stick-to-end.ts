/**
 * Keeps a reader at the end of the timeline there as rows arrive or grow,
 * and leaves a reader who scrolled up where they are. The list starts at its
 * top, so a timeline shorter than the screen is drawn from the top; the first
 * measurement then scrolls a longer one to its end, because the reader starts
 * pinned. This is explicit rather than the list's own bottom rendering and
 * autoscroll, which redraw from an index and can lose the reader's place.
 */
import { useCallback, useRef } from "react";

/** How far from the end, in points, still counts as at the end. */
export const PIN_SLACK = 48;

export type ScrollMetrics = {
  readonly offset: number;
  readonly viewport: number;
  readonly content: number;
};

/** Whether a reader at these metrics is at the end, within `PIN_SLACK`. */
export function atEnd({ offset, viewport, content }: ScrollMetrics): boolean {
  return offset + viewport >= content - PIN_SLACK;
}

type ScrollEvent = {
  readonly nativeEvent: {
    readonly contentOffset: { readonly y: number };
    readonly layoutMeasurement: { readonly height: number };
    readonly contentSize: { readonly height: number };
  };
};

export function useStickToEnd(scrollToEnd: () => void): {
  readonly onScroll: (event: ScrollEvent) => void;
  readonly onContentSizeChange: () => void;
  readonly pinned: () => boolean;
} {
  const pinned = useRef(true);
  const onScroll = useCallback((event: ScrollEvent) => {
    const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent;
    pinned.current = atEnd({
      offset: contentOffset.y,
      viewport: layoutMeasurement.height,
      content: contentSize.height,
    });
  }, []);
  const onContentSizeChange = useCallback(() => {
    if (pinned.current) {
      scrollToEnd();
    }
  }, [scrollToEnd]);
  const isPinned = useCallback(() => pinned.current, []);
  return { onScroll, onContentSizeChange, pinned: isPinned };
}
