import {
  DEFAULT_SIDEBAR_PREFERENCES,
  parseSidebarPreferences,
  parseSidebarPreferencesResponse,
  SIDEBAR_LIMITS,
  type SidebarPreferences,
  type SidebarPreferencesResult,
} from "@oncue/client";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSidebarPreferences, putSidebarPreferences } from "@/lib/api/sidebar-preferences";
import { writePins } from "./pins";
import {
  joinPreferences,
  readCachedPreferences,
  SAVE_DELAY_MS,
  type SidebarPreferencesApi,
  startingPreferences,
  toggled,
  useSidebarPreferences,
  writeCachedPreferences,
} from "./sidebar-preferences";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SAVED: SidebarPreferences = {
  folderOrder: ["acme/api", "acme/widgets"],
  collapsedFolders: ["acme/api"],
  folderSort: "manual",
  sessionSort: "newest",
  showWorking: false,
  showArchived: true,
  pins: ["s1"],
};

describe("parseSidebarPreferences", () => {
  it("reads a complete object as it is", () => {
    expect(parseSidebarPreferences(SAVED)).toEqual(SAVED);
  });

  it("gives every missing or unreadable part its default, and never throws", () => {
    for (const value of [null, undefined, 7, "x", []]) {
      expect(parseSidebarPreferences(value)).toEqual(DEFAULT_SIDEBAR_PREFERENCES);
    }
    expect(
      parseSidebarPreferences({
        folderOrder: "acme/api",
        collapsedFolders: [
          1,
          "",
          "acme/api",
          "acme/api",
          "x".repeat(SIDEBAR_LIMITS.folderChars + 1),
        ],
        folderSort: "sideways",
        sessionSort: 3,
        showWorking: "yes",
        showArchived: 1,
        pins: null,
        somethingNewer: true,
      }),
    ).toEqual({ ...DEFAULT_SIDEBAR_PREFERENCES, collapsedFolders: ["acme/api"] });
  });

  it("keeps a list within the Worker's bound", () => {
    const many = Array.from({ length: SIDEBAR_LIMITS.pins + 20 }, (_, index) => `s${index}`);
    expect(parseSidebarPreferences({ pins: many }).pins).toHaveLength(SIDEBAR_LIMITS.pins);
  });
});

describe("the account's answer", () => {
  it("is read only from a 200 that holds preferences", () => {
    expect(parseSidebarPreferencesResponse(200, { preferences: SAVED })).toEqual({
      kind: "read",
      preferences: SAVED,
    });
    for (const [status, body] of [
      [401, { error: "unauthenticated" }],
      [404, null],
      [500, { preferences: SAVED }],
      [200, null],
      [200, { preferences: "x" }],
    ] as const) {
      expect(parseSidebarPreferencesResponse(status, body)).toEqual({ kind: "unavailable" });
    }
  });

  it("is asked for and replaced over the same path, and a failed request reads as unavailable", async () => {
    const fetchMock = vi.fn(async () => Response.json({ preferences: SAVED }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await getSidebarPreferences()).toEqual({ kind: "read", preferences: SAVED });
    expect(fetchMock.mock.calls[0]).toEqual([
      "/api/sidebar-preferences",
      { credentials: "same-origin" },
    ]);
    expect(await putSidebarPreferences(SAVED)).toEqual({ kind: "read", preferences: SAVED });
    const [, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ preferences: SAVED });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>", { status: 200 })),
    );
    expect(await getSidebarPreferences()).toEqual({ kind: "unavailable" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await getSidebarPreferences()).toEqual({ kind: "unavailable" });
  });
});

describe("this browser's copy", () => {
  it("round-trips per workspace, and reads as none when missing, unreadable, or without a workspace", () => {
    expect(readCachedPreferences("ws_1")).toBeNull();
    writeCachedPreferences("ws_1", SAVED);
    expect(readCachedPreferences("ws_1")).toEqual(SAVED);
    expect(readCachedPreferences("ws_2")).toBeNull();
    expect(readCachedPreferences(null)).toBeNull();
    window.localStorage.setItem("oncue.sidebar.ws_1", "{not json");
    expect(readCachedPreferences("ws_1")).toBeNull();
  });

  it("is only a convenience: blocked storage loses nothing but the copy", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => writeCachedPreferences("ws_1", SAVED)).not.toThrow();
  });

  it("starts from the copy, else the defaults with the pins this browser kept before", () => {
    writePins("ws_1", new Set(["old-pin"]));
    expect(startingPreferences("ws_1")).toEqual({
      ...DEFAULT_SIDEBAR_PREFERENCES,
      pins: ["old-pin"],
    });
    writeCachedPreferences("ws_1", SAVED);
    expect(startingPreferences("ws_1")).toEqual(SAVED);
    expect(startingPreferences(null)).toEqual(DEFAULT_SIDEBAR_PREFERENCES);
  });
});

describe("joinPreferences", () => {
  const local = { ...DEFAULT_SIDEBAR_PREFERENCES, pins: ["old-pin"], showWorking: false };

  it("takes the account's arrangement over this browser's", () => {
    expect(joinPreferences(SAVED, local)).toEqual({ preferences: SAVED, save: false });
  });

  it("hands an account with nothing saved the pins this browser held, and saves them", () => {
    expect(joinPreferences(DEFAULT_SIDEBAR_PREFERENCES, local)).toEqual({
      preferences: { ...DEFAULT_SIDEBAR_PREFERENCES, pins: ["old-pin"] },
      save: true,
    });
    expect(joinPreferences(DEFAULT_SIDEBAR_PREFERENCES, DEFAULT_SIDEBAR_PREFERENCES)).toEqual({
      preferences: DEFAULT_SIDEBAR_PREFERENCES,
      save: false,
    });
  });
});

describe("toggled", () => {
  it("adds an entry at the end, or takes it out, keeping the others in order", () => {
    expect(toggled(["a", "b"], "c")).toEqual(["a", "b", "c"]);
    expect(toggled(["a", "b", "c"], "b")).toEqual(["a", "c"]);
  });
});

describe("useSidebarPreferences", () => {
  function account(answer: SidebarPreferencesResult) {
    return {
      read: vi.fn(async () => answer),
      write: vi.fn(
        async (preferences: SidebarPreferences): Promise<SidebarPreferencesResult> => ({
          kind: "read",
          preferences,
        }),
      ),
    } satisfies SidebarPreferencesApi;
  }

  it("paints from this browser's copy, then takes the account's arrangement", async () => {
    writeCachedPreferences("ws_1", { ...DEFAULT_SIDEBAR_PREFERENCES, showWorking: false });
    const api = account({ kind: "read", preferences: SAVED });
    const { result } = renderHook(() => useSidebarPreferences("ws_1", api));
    expect(result.current.preferences.showWorking).toBe(false);
    await waitFor(() => expect(result.current.preferences).toEqual(SAVED));
    expect(readCachedPreferences("ws_1")).toEqual(SAVED);
    expect(api.write).not.toHaveBeenCalled();
  });

  it("keeps this browser's copy when the account cannot be reached", async () => {
    writeCachedPreferences("ws_1", SAVED);
    const api = account({ kind: "unavailable" });
    const { result } = renderHook(() => useSidebarPreferences("ws_1", api));
    await waitFor(() => expect(api.read).toHaveBeenCalled());
    expect(result.current.preferences).toEqual(SAVED);
  });

  it("moves this browser's old pins to an account that has nothing saved", async () => {
    vi.useFakeTimers();
    writePins("ws_1", new Set(["old-pin"]));
    const api = account({ kind: "read", preferences: DEFAULT_SIDEBAR_PREFERENCES });
    const { result } = renderHook(() => useSidebarPreferences("ws_1", api));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.preferences.pins).toEqual(["old-pin"]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    });
    expect(api.write).toHaveBeenCalledWith({ ...DEFAULT_SIDEBAR_PREFERENCES, pins: ["old-pin"] });
  });

  it("applies a change at once and writes several quick ones to the account once", async () => {
    vi.useFakeTimers();
    const api = account({ kind: "read", preferences: DEFAULT_SIDEBAR_PREFERENCES });
    const { result } = renderHook(() => useSidebarPreferences("ws_1", api));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    act(() => {
      result.current.update((current) => ({ ...current, showArchived: true }));
      result.current.update((current) => ({ ...current, pins: toggled(current.pins, "s9") }));
    });
    const expected = { ...DEFAULT_SIDEBAR_PREFERENCES, showArchived: true, pins: ["s9"] };
    expect(result.current.preferences).toEqual(expected);
    expect(readCachedPreferences("ws_1")).toEqual(expected);
    expect(api.write).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    });
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(api.write).toHaveBeenCalledWith(expected);
  });

  it("does not let a slow read undo a change made while it was out", async () => {
    vi.useFakeTimers();
    let answer: (value: SidebarPreferencesResult) => void = () => {};
    const api: SidebarPreferencesApi = {
      read: vi.fn(
        () =>
          new Promise<SidebarPreferencesResult>((resolve) => {
            answer = resolve;
          }),
      ),
      write: vi.fn(async (preferences) => ({ kind: "read" as const, preferences })),
    };
    const { result } = renderHook(() => useSidebarPreferences("ws_1", api));
    act(() => {
      result.current.update((current) => ({ ...current, showWorking: false }));
    });
    await act(async () => {
      answer({ kind: "read", preferences: SAVED });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.preferences).toEqual({
      ...DEFAULT_SIDEBAR_PREFERENCES,
      showWorking: false,
    });
  });

  it("sends a pending change when the page goes away, and nothing when there is none", async () => {
    vi.useFakeTimers();
    const api = account({ kind: "unavailable" });
    const { result, unmount } = renderHook(() => useSidebarPreferences("ws_1", api));
    act(() => {
      result.current.update((current) => ({ ...current, showArchived: true }));
    });
    unmount();
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(api.write).toHaveBeenCalledWith({ ...DEFAULT_SIDEBAR_PREFERENCES, showArchived: true });
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
    expect(api.write).toHaveBeenCalledTimes(1);

    const quiet = account({ kind: "unavailable" });
    renderHook(() => useSidebarPreferences("ws_1", quiet)).unmount();
    expect(quiet.write).not.toHaveBeenCalled();
  });

  it("with no workspace, changes for now and asks the account nothing", async () => {
    vi.useFakeTimers();
    const api = account({ kind: "read", preferences: SAVED });
    const { result } = renderHook(() => useSidebarPreferences(null, api));
    act(() => {
      result.current.update((current) => ({ ...current, showArchived: true }));
    });
    expect(result.current.preferences.showArchived).toBe(true);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS * 2);
    expect(api.read).not.toHaveBeenCalled();
    expect(api.write).not.toHaveBeenCalled();
  });

  it("drops an answer that arrives after the workspace changed", async () => {
    let answer: (value: SidebarPreferencesResult) => void = () => {};
    const api: SidebarPreferencesApi = {
      read: vi.fn(
        () =>
          new Promise<SidebarPreferencesResult>((resolve) => {
            answer = resolve;
          }),
      ),
      write: vi.fn(async (preferences) => ({ kind: "read" as const, preferences })),
    };
    const { result, rerender } = renderHook(
      ({ workspace }: { workspace: string | null }) => useSidebarPreferences(workspace, api),
      { initialProps: { workspace: "ws_1" as string | null } },
    );
    const first = answer;
    rerender({ workspace: null });
    await act(async () => {
      first({ kind: "read", preferences: SAVED });
    });
    expect(result.current.preferences).toEqual(DEFAULT_SIDEBAR_PREFERENCES);
  });
});
