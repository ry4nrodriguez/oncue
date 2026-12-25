import { describe, expect, it } from "@jest/globals";
import type { ClientSocket, ForegroundSignal, SessionListRow, Timers } from "@oncue/client";
import { encodeWorkspaceFrame } from "@oncue/protocol";
import { act, renderHook as renderBare, waitFor } from "@testing-library/react-native";
import type { ReactNode } from "react";
import type { Api, ApiAnswer } from "../api/request";
import { createEventCache } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { fakeApi, servicesWith, withServices } from "../screens/screen-harness.test-helper";
import type { Services } from "../services";
import {
  FALLBACK_POLL_MS,
  IDLE_POLL_MS,
  useSessionList,
  WORKING_POLL_MS,
} from "./use-session-list";

function row(sessionId: string, working = false): SessionListRow {
  return {
    sessionId,
    title: sessionId,
    state: "active",
    lastActivityAt: null,
    createdAt: "2026-11-30T10:00:00.000Z",
    repositoryFullName: "acme/app",
    taskBranch: null,
    waitingForUser: false,
    currentRunId: working ? "run_1" : null,
    currentRunState: working ? "running" : null,
  };
}

class ManualTimers implements Timers {
  pending = new Map<number, { run: () => void; ms: number }>();
  private next = 1;
  setTimer = (run: () => void, ms: number) => {
    this.pending.set(this.next, { run, ms });
    return this.next++;
  };
  clearTimer = (timer: unknown) => {
    this.pending.delete(timer as number);
  };
  fireAll() {
    const due = [...this.pending.values()];
    this.pending.clear();
    for (const timer of due) {
      timer.run();
    }
  }
}

class Foreground implements ForegroundSignal {
  listeners: [() => void, () => void] | null = null;
  isBackground = () => false;
  subscribe = (onForeground: () => void, onBackground: () => void) => {
    this.listeners = [onForeground, onBackground];
    return () => {
      this.listeners = null;
    };
  };
}

/** Answers `/api/sessions` with whatever `rows` holds now, and counts the reads. */
function api(state: { rows: SessionListRow[] | "down"; reads: number }): Api {
  return {
    request: async (path): Promise<ApiAnswer> => {
      if (path !== "/api/sessions") {
        return { kind: "answered", status: 404, body: null };
      }
      state.reads += 1;
      return state.rows === "down"
        ? { kind: "unreachable" }
        : { kind: "answered", status: 200, body: { sessions: state.rows } };
    },
  };
}

/** The hook as the screen runs it: under the app's services, whose sign-in the socket uses. */
async function renderHook<Result, Props>(
  callback: (props: Props) => Result,
  options: { readonly initialProps?: Props; readonly services?: Services } = {},
) {
  const services = options.services ?? (await servicesWith(fakeApi({}).api));
  return renderBare(callback, {
    ...(options.initialProps === undefined ? {} : { initialProps: options.initialProps }),
    wrapper: ({ children }: { children: ReactNode }) => withServices(services, children),
  });
}

/** The workspace socket; a control plane without one never answers it. */
class FakeSocket implements ClientSocket {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  closed = false;
  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>> | undefined,
  ) {}
  send() {}
  close() {
    this.closed = true;
  }
  async say(frame: Parameters<typeof encodeWorkspaceFrame>[0]) {
    this.readyState = 1;
    await act(async () => this.onmessage?.({ data: encodeWorkspaceFrame(frame) }));
  }
}

const unanswered = (url: string) => new FakeSocket(url, undefined);

/** The list's own timer among the socket's: the one poll delay pending, or none. */
function pollOf(timers: ManualTimers): number | undefined {
  return [...timers.pending.values()]
    .map((timer) => timer.ms)
    .find((ms) => [WORKING_POLL_MS, IDLE_POLL_MS, FALLBACK_POLL_MS].includes(ms));
}

describe("the live session list", () => {
  it("shows the saved list when OnCue cannot be reached", async () => {
    const cache = await createEventCache(memoryDatabase());
    await cache.writeSessions([row("saved")]);
    const state = { rows: "down" as const, reads: 0 };
    const hook = await renderHook(() =>
      useSessionList({
        api: api(state),
        cache,
        foreground: new Foreground(),
        timers: new ManualTimers(),
        isOffline: () => true,
        visible: true,
        createSocket: unanswered,
      }),
    );
    await waitFor(() => expect(hook.result.current.problem).toBe("offline"));
    expect(hook.result.current.rows?.map((r) => r.sessionId)).toEqual(["saved"]);
  });

  it("reads again every few seconds while a run works, slowly while none does, and stops in the background", async () => {
    const cache = await createEventCache(memoryDatabase());
    const state: { rows: SessionListRow[]; reads: number } = { rows: [row("a", true)], reads: 0 };
    const timers = new ManualTimers();
    const foreground = new Foreground();
    const hook = await renderHook(() =>
      useSessionList({
        api: api(state),
        cache,
        foreground,
        timers,
        isOffline: () => false,
        visible: true,
        createSocket: unanswered,
      }),
    );
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(1));
    expect(pollOf(timers)).toBe(WORKING_POLL_MS);
    expect(await cache.readSessions()).toHaveLength(1);

    await act(async () => timers.fireAll());
    await waitFor(() => expect(state.reads).toBe(2));

    await act(async () => foreground.listeners?.[1]());
    expect(timers.pending.size).toBe(0);

    // Back in the foreground it reads at once; with nothing working it reads at the slower pace.
    state.rows = [row("a")];
    await act(async () => foreground.listeners?.[0]());
    await waitFor(() => expect(hook.result.current.rows?.[0]?.currentRunState).toBeNull());
    expect(pollOf(timers)).toBe(IDLE_POLL_MS);

    // A session started elsewhere shows up on the next slow read, with no gesture.
    state.rows = [row("new"), row("a")];
    await act(async () => timers.fireAll());
    await waitFor(() =>
      expect(hook.result.current.rows?.map((r) => r.sessionId)).toEqual(["new", "a"]),
    );
  });

  it("reads nothing while a session screen covers the list, and reads at once on return", async () => {
    const cache = await createEventCache(memoryDatabase());
    const state: { rows: SessionListRow[]; reads: number } = { rows: [row("a", true)], reads: 0 };
    const timers = new ManualTimers();
    const foreground = new Foreground();
    const hook = await renderHook(
      ({ visible }: { visible: boolean }) =>
        useSessionList({
          api: api(state),
          cache,
          foreground,
          timers,
          isOffline: () => false,
          visible,
          createSocket: unanswered,
        }),
      { initialProps: { visible: true } },
    );
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(1));
    await hook.rerender({ visible: false });
    expect(timers.pending.size).toBe(0);
    // Coming back to the foreground under a session screen reads nothing either.
    await act(async () => foreground.listeners?.[0]());
    expect(state.reads).toBe(1);
    await hook.rerender({ visible: true });
    expect(pollOf(timers)).toBe(WORKING_POLL_MS);
  });

  it("hears a change made elsewhere while nothing works, and slows its own timer to the fallback", async () => {
    const cache = await createEventCache(memoryDatabase());
    const state: { rows: SessionListRow[]; reads: number } = { rows: [row("a")], reads: 0 };
    const timers = new ManualTimers();
    const sockets: FakeSocket[] = [];
    const hook = await renderHook(
      ({ visible }: { visible: boolean }) =>
        useSessionList({
          api: api(state),
          cache,
          foreground: new Foreground(),
          timers,
          isOffline: () => false,
          visible,
          createSocket: (url, headers) => {
            const socket = new FakeSocket(url, headers);
            sockets.push(socket);
            return socket;
          },
        }),
      { initialProps: { visible: true } },
    );
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(1));
    await waitFor(() => expect(sockets).toHaveLength(1));
    expect(sockets[0]?.url).toBe("ws://localhost:6273/ws/workspace");
    expect(sockets[0]?.headers).toEqual({ Authorization: "Bearer tok_test" });

    await sockets[0]?.say({ type: "workspace.connected" });
    await waitFor(() => expect(state.reads).toBe(2));
    await waitFor(() => expect(pollOf(timers)).toBe(FALLBACK_POLL_MS));

    state.rows = [row("new"), row("a")];
    await sockets[0]?.say({ type: "workspace.list_changed", pace: "now" });
    await act(async () => timers.fireAll());
    await waitFor(() =>
      expect(hook.result.current.rows?.map((r) => r.sessionId)).toEqual(["new", "a"]),
    );

    // A session screen over the list closes the socket; returning opens another.
    await hook.rerender({ visible: false });
    expect(sockets.every((socket) => socket.closed)).toBe(true);
    const before = sockets.length;
    await hook.rerender({ visible: true });
    await waitFor(() => expect(sockets.length).toBe(before + 1));
    await hook.unmount();
    expect(sockets.at(-1)?.closed).toBe(true);
  });

  it("keeps polling as before when the control plane has no such socket", async () => {
    const cache = await createEventCache(memoryDatabase());
    const state: { rows: SessionListRow[]; reads: number } = { rows: [row("a")], reads: 0 };
    const timers = new ManualTimers();
    const sockets: FakeSocket[] = [];
    const hook = await renderHook(() =>
      useSessionList({
        api: api(state),
        cache,
        foreground: new Foreground(),
        timers,
        isOffline: () => false,
        visible: true,
        createSocket: (url, headers) => {
          const socket = new FakeSocket(url, headers);
          sockets.push(socket);
          return socket;
        },
      }),
    );
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(1));
    await waitFor(() => expect(sockets).toHaveLength(1));
    await act(async () => sockets[0]?.onerror?.({}));
    expect(pollOf(timers)).toBe(IDLE_POLL_MS);
  });
});
