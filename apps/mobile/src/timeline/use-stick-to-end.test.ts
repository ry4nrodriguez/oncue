import { describe, expect, it, jest } from "@jest/globals";
import { renderHook } from "@testing-library/react-native";
import { atEnd, PIN_SLACK, useStickToEnd } from "./use-stick-to-end";

const scroll = (offset: number, viewport = 600, content = 2000) => ({
  nativeEvent: {
    contentOffset: { y: offset },
    layoutMeasurement: { height: viewport },
    contentSize: { height: content },
  },
});

describe("sticking to the end of the timeline", () => {
  it("counts a reader within the slack of the end as at the end", () => {
    expect(atEnd({ offset: 1400, viewport: 600, content: 2000 })).toBe(true);
    expect(atEnd({ offset: 1400 - PIN_SLACK, viewport: 600, content: 2000 })).toBe(true);
    expect(atEnd({ offset: 1300, viewport: 600, content: 2000 })).toBe(false);
    // Shorter than the screen: always at the end, and drawn from the top.
    expect(atEnd({ offset: 0, viewport: 600, content: 300 })).toBe(true);
  });

  it("follows new content from the start, and while the reader stays at the end", async () => {
    const scrollToEnd = jest.fn<() => void>();
    // The handlers set no state, so they are called as the list would call them.
    const { result } = await renderHook(() => useStickToEnd(scrollToEnd));
    result.current.onContentSizeChange();
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    result.current.onScroll(scroll(1400));
    result.current.onContentSizeChange();
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
  });

  it("leaves a reader who scrolled up where they are, until they come back down", async () => {
    const scrollToEnd = jest.fn<() => void>();
    const { result } = await renderHook(() => useStickToEnd(scrollToEnd));
    result.current.onScroll(scroll(200));
    expect(result.current.pinned()).toBe(false);
    result.current.onContentSizeChange();
    result.current.onContentSizeChange();
    expect(scrollToEnd).not.toHaveBeenCalled();
    result.current.onScroll(scroll(1400));
    result.current.onContentSizeChange();
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
  });
});
