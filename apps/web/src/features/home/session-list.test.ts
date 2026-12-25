import type { ListSessionsResult, SessionListRow } from "@oncue/client";
import { encodeWorkspaceFrame } from "@oncue/protocol";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyLocalChanges,
  FALLBACK_POLL_MS,
  HIDDEN_POLL_MS,
  pollDelayFor,
  settleLocalChanges,
  useSessionList,
  useSessionListActions,
  WORKING_POLL_MS,
} from "./session-list";

const listSessions = vi.fn<() => Promise<ListSessionsResult>>();

vi.mock("@/lib/api/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/sessions")>()),
  listSessions: () => listSessions(),
}));

function row(overrides: Partial<SessionListRow> = {}): SessionListRow {
  return {
    sessionId: "s1",
    title: null,
    state: "active",
    lastActivityAt: null,
    createdAt: "2026-09-03T10:00:00.000Z",
    repositoryFullName: null,
    taskBranch: null,
    waitingForUser: false,
    currentRunId: "run_1",
    currentRunState: "verified",
    ...overrides,
  };
}

const WORKING = row({ currentRunState: "running" });
const ENDED = row({ currentRunState: "verified" });

function listed(...sessions: SessionListRow[]): ListSessionsResult {
  return { kind: "listed", sessions };
}

let visibility: DocumentVisibilityState = "visible";

/** The list's socket, which stays unanswered unless a test connects it. */
class FakeListSocket {
  static all: FakeListSocket[] = [];
  readyState = 0;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  closed = false;
  readonly sent: string[] = [];
  constructor(readonly url: string) {
    FakeListSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  async say(frame: Parameters<typeof encodeWorkspaceFrame>[0]) {
    this.readyState = 1;
    await act(async () => this.onmessage?.({ data: encodeWorkspaceFrame(frame) }));
    await flush();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  listSessions.mockReset();
  FakeListSocket.all = [];
  vi.stubGlobal("WebSocket", FakeListSocket);
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("pollDelayFor", () => {
  it("polls fast only while some session is working, and at the fallback pace otherwise", () => {
    expect(pollDelayFor(null)).toBeNull();
    expect(pollDelayFor([])).toBe(FALLBACK_POLL_MS);
    expect(pollDelayFor([ENDED, row({ currentRunState: "paused" })])).toBe(FALLBACK_POLL_MS);
    expect(pollDelayFor([ENDED, WORKING])).toBe(WORKING_POLL_MS);
  });

  it("falls back to the slow pace while the socket tells of changes, working or not", () => {
    expect(pollDelayFor(null, false, true)).toBeNull();
    expect(pollDelayFor([ENDED, WORKING], false, true)).toBe(FALLBACK_POLL_MS);
    expect(pollDelayFor([ENDED, WORKING], true, true)).toBe(FALLBACK_POLL_MS);
    expect(pollDelayFor([ENDED], true, true)).toBeNull();
  });

  it("polls a hidden tab at the slower pace, still only while some session is working", () => {
    expect(pollDelayFor([ENDED, WORKING], true)).toBe(HIDDEN_POLL_MS);
    expect(pollDelayFor([ENDED], true)).toBeNull();
    expect(HIDDEN_POLL_MS).toBeGreaterThan(WORKING_POLL_MS);
  });
});

describe("useSessionList", () => {
  it("reads once on mount and has no rows until the answer arrives", async () => {
    listSessions.mockResolvedValue(listed(ENDED));
    const { result } = renderHook(() => useSessionList("ws#1", "/"));
    expect(result.current.rows).toBeNull();
    await flush();
    expect(result.current.rows).toEqual([ENDED]);
    expect(listSessions).toHaveBeenCalledTimes(1);
  });

  it("polls while a run works and stops once none does", async () => {
    listSessions.mockResolvedValue(listed(WORKING));
    const { result } = renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    expect(listSessions).toHaveBeenCalledTimes(1);

    await flush(WORKING_POLL_MS);
    expect(listSessions).toHaveBeenCalledTimes(2);

    listSessions.mockResolvedValue(listed(ENDED));
    await flush(WORKING_POLL_MS);
    expect(listSessions).toHaveBeenCalledTimes(3);
    expect(result.current.rows).toEqual([ENDED]);

    await flush(WORKING_POLL_MS * 5);
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it("keeps polling after a failed read while the last list still showed work", async () => {
    listSessions.mockResolvedValueOnce(listed(WORKING));
    listSessions.mockResolvedValueOnce({ kind: "unreachable" });
    listSessions.mockResolvedValue(listed(WORKING));
    renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    await flush(WORKING_POLL_MS);
    expect(listSessions).toHaveBeenCalledTimes(2);
    await flush(WORKING_POLL_MS);
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it("reads at the slower pace while the tab is hidden, and at once when it is shown", async () => {
    listSessions.mockResolvedValue(listed(WORKING));
    renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    visibility = "hidden";
    await flush(WORKING_POLL_MS * 3);
    expect(listSessions).toHaveBeenCalledTimes(1);
    await flush(HIDDEN_POLL_MS);
    expect(listSessions).toHaveBeenCalledTimes(2);

    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it("reads nothing from a hidden tab once no run is working", async () => {
    listSessions.mockResolvedValue(listed(ENDED));
    renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush(HIDDEN_POLL_MS * 4);
    expect(listSessions).toHaveBeenCalledTimes(1);
  });

  it("reads again on a route change and when the window regains focus", async () => {
    listSessions.mockResolvedValue(listed(ENDED));
    const { rerender } = renderHook(({ path }) => useSessionList("ws#1", path), {
      initialProps: { path: "/" },
    });
    await flush();
    rerender({ path: "/sessions/s1" });
    await flush();
    expect(listSessions).toHaveBeenCalledTimes(2);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it("runs a read asked for mid-flight once, after the one in flight", async () => {
    let answer: (value: ListSessionsResult) => void = () => {};
    listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    listSessions.mockResolvedValue(listed(ENDED));
    const { result } = renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(listSessions).toHaveBeenCalledTimes(1);

    await act(async () => {
      answer(listed(WORKING));
    });
    await flush();
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(result.current.rows).toEqual([ENDED]);
  });

  it("drops an answer that arrives after the workspace changed", async () => {
    let answer: (value: ListSessionsResult) => void = () => {};
    listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    listSessions.mockResolvedValue(listed(ENDED));
    const { result, rerender } = renderHook(({ key }) => useSessionList(key, "/"), {
      initialProps: { key: "ws_a#1" },
    });
    await flush();
    rerender({ key: "ws_b#1" });
    await act(async () => {
      answer(listed(WORKING));
    });
    await flush();
    // The stale answer never showed; the new key's own read did.
    expect(result.current.rows).toEqual([ENDED]);
  });

  it("reads after the delay a refresh asks for, once however often it is asked", async () => {
    listSessions.mockResolvedValue(listed(ENDED));
    const { result } = renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    act(() => {
      result.current.refresh(1000);
      result.current.refresh(1000);
    });
    await flush(999);
    expect(listSessions).toHaveBeenCalledTimes(1);
    await flush(1);
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it("ignores an answer that lands after unmount", async () => {
    let answer: (value: ListSessionsResult) => void = () => {};
    listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const { result, unmount } = renderHook(() => useSessionList("ws#1", "/"));
    act(() => result.current.refresh(500));
    unmount();
    await act(async () => {
      answer(listed(WORKING));
    });
    await flush(WORKING_POLL_MS);
    expect(listSessions).toHaveBeenCalledTimes(1);
  });
});

describe("the workspace socket", () => {
  const changed = (pace: "now" | "soon") => ({ type: "workspace.list_changed", pace }) as const;
  const socket = () => FakeListSocket.all.at(-1) as FakeListSocket;

  it("shows a change made elsewhere with nothing working, no focus, and no reload", async () => {
    listSessions.mockResolvedValue(listed(ENDED));
    const { result } = renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    expect(socket().url).toBe(`${window.location.origin.replace("http", "ws")}/ws/workspace`);
    await socket().say({ type: "workspace.connected" });
    expect(listSessions).toHaveBeenCalledTimes(2);

    await flush(60_000);
    expect(listSessions).toHaveBeenCalledTimes(2);
    listSessions.mockResolvedValue(listed(row({ sessionId: "s2" }), ENDED));
    await socket().say(changed("now"));
    expect(result.current.rows?.map((r) => r.sessionId)).toEqual(["s2", "s1"]);
  });

  it("stops the working poll while it is live, and takes it up again when it drops", async () => {
    listSessions.mockResolvedValue(listed(WORKING));
    renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    await socket().say({ type: "workspace.connected" });
    await flush(WORKING_POLL_MS * 3);
    expect(listSessions).toHaveBeenCalledTimes(2);
    await act(async () => socket().onclose?.({ code: 1006 }));
    await flush(WORKING_POLL_MS);
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it("reads on its own every few minutes, in case a signal was lost", async () => {
    listSessions.mockResolvedValue(listed(ENDED));
    renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    await socket().say({ type: "workspace.connected" });
    // The keepalive is answered throughout, so the socket stays.
    const until = Date.now() + FALLBACK_POLL_MS;
    while (Date.now() < until) {
      await flush(5_000);
      await act(async () => socket().onmessage?.({ data: "pong" }));
    }
    expect(FakeListSocket.all).toHaveLength(1);
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it("reads a status in a hidden tab for its badge, but not an activity line", async () => {
    listSessions.mockResolvedValue(listed(WORKING));
    renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    await socket().say({ type: "workspace.connected" });
    visibility = "hidden";
    await flush(5_000);
    await socket().say(changed("soon"));
    await flush(10_000);
    expect(listSessions).toHaveBeenCalledTimes(2);
    await socket().say(changed("now"));
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  it("checks the socket when the window regains focus, and closes it on sign-out", async () => {
    listSessions.mockResolvedValue(listed(ENDED));
    const { unmount } = renderHook(() => useSessionList("ws#1", "/"));
    await flush();
    await socket().say({ type: "workspace.connected" });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(socket().sent).toHaveLength(1);
    // Signing out takes the shell, and so this hook, off the page.
    unmount();
    expect(socket().closed).toBe(true);
  });
});

describe("local changes before the next read", () => {
  const rows = [row({ sessionId: "a" }), row({ sessionId: "b" }), row({ sessionId: "c" })];

  it("hides a session deleted here and shows an archive or restore made here", () => {
    const shown = applyLocalChanges(
      rows,
      new Set(["b"]),
      new Map([
        ["c", "archived"],
        ["a", "active"],
      ]),
    );
    expect(shown.map((r) => [r.sessionId, r.state])).toEqual([
      ["a", "active"],
      ["c", "archived"],
    ]);
    // The row that already said so is the same object.
    expect(shown[0]).toBe(rows[0]);
  });

  it("returns the rows themselves when nothing changed here", () => {
    expect(applyLocalChanges(rows, new Set(), new Map())).toBe(rows);
  });

  it("lets each override lapse once the server agrees, keeping the ones it does not yet", () => {
    const removed = new Set(["b", "gone"]);
    const states = new Map<string, SessionListRow["state"]>([
      ["a", "active"],
      ["c", "archived"],
    ]);
    const settled = settleLocalChanges(rows, removed, states);
    expect([...settled.removed]).toEqual(["b"]);
    expect([...settled.states]).toEqual([["c", "archived"]]);

    const unchanged = settleLocalChanges(rows, new Set(["b"]), new Map([["c", "archived"]]));
    expect(unchanged.removed).toEqual(new Set(["b"]));
    const same = new Set(["b"]);
    const sameStates = new Map<string, SessionListRow["state"]>([["c", "archived"]]);
    const kept = settleLocalChanges(rows, same, sameStates);
    expect(kept.removed).toBe(same);
    expect(kept.states).toBe(sameStates);
  });

  it("refuses every change outside a shell that can make one", async () => {
    const { result } = renderHook(() => useSessionListActions());
    expect(await result.current.archive("a", false)).toEqual({
      kind: "error",
      message: "This screen can't change sessions.",
    });
    expect(await result.current.unarchive("a")).toBe("This screen can't change sessions.");
    expect(await result.current.remove("a")).toBe("This screen can't change sessions.");
    result.current.runChanged("a", null);
  });
});
