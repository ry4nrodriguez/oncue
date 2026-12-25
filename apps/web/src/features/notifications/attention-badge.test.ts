import type { SessionListRow } from "@oncue/client";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyBadge,
  attentionCount,
  BASE_ICON,
  badgeIcon,
  badgeTitle,
  useAttentionBadge,
} from "./attention-badge";

function row(overrides: Partial<SessionListRow>): SessionListRow {
  return {
    sessionId: "s1",
    title: null,
    state: "active",
    lastActivityAt: null,
    createdAt: "2026-11-21T00:00:00.000Z",
    repositoryFullName: null,
    taskBranch: null,
    waitingForUser: false,
    currentRunId: "run_1",
    currentRunState: "running",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  document.title = "OnCue";
  for (const link of document.querySelectorAll('link[rel="icon"]')) {
    link.remove();
  }
});

describe("attentionCount", () => {
  it("counts what needs the user, and a blocked or failed run not yet opened", () => {
    const rows = [
      row({ sessionId: "card", waitingForUser: true }),
      row({ sessionId: "paused", currentRunState: "paused" }),
      row({ sessionId: "working" }),
      row({ sessionId: "blocked", currentRunState: "blocked" }),
      row({ sessionId: "failed", currentRunState: "failed" }),
      row({ sessionId: "verified", currentRunState: "verified" }),
      row({ sessionId: "archived", state: "archived", waitingForUser: true }),
    ];
    expect(attentionCount(rows, new Map())).toBe(4);
    // Opened since it ended: no longer counted.
    expect(
      attentionCount(
        rows,
        new Map([
          ["blocked", "run_1"],
          ["failed", "run_1"],
        ]),
      ),
    ).toBe(2);
    expect(attentionCount([], new Map())).toBe(0);
  });
});

describe("the badge", () => {
  it("prefixes the title with the count and adds a dot to the icon", () => {
    expect(badgeTitle(0)).toBe("OnCue");
    expect(badgeTitle(2)).toBe("(2) OnCue");
    expect(badgeIcon(0)).toBe(BASE_ICON);
    // OnCue's mark, with a light dot that shows on its orange.
    expect(decodeURIComponent(badgeIcon(1))).toContain('fill="#F5520C"');
    expect(decodeURIComponent(badgeIcon(1))).toContain(
      '<circle cx="25" cy="7" r="6.5" fill="#fafafa"',
    );
  });

  it("sets the document's title and icon, creating the icon link when there is none", () => {
    applyBadge(document, 3);
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    expect(document.title).toBe("(3) OnCue");
    expect(link?.href.startsWith("data:image/svg+xml,")).toBe(true);
    expect(link?.dataset.attention).toBe("3");
    applyBadge(document, 0);
    expect(document.title).toBe("OnCue");
    expect(document.querySelectorAll('link[rel="icon"]')).toHaveLength(1);
    expect(link?.getAttribute("href")).toBe(BASE_ICON);
  });

  it("follows the count and clears when the shell goes away", () => {
    const { rerender, unmount } = renderHook(({ count }) => useAttentionBadge(count), {
      initialProps: { count: 1 },
    });
    expect(document.title).toBe("(1) OnCue");
    rerender({ count: 0 });
    expect(document.title).toBe("OnCue");
    rerender({ count: 2 });
    expect(document.title).toBe("(2) OnCue");
    unmount();
    expect(document.title).toBe("OnCue");
  });
});
