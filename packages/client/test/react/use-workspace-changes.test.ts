// @vitest-environment jsdom
/**
 * The session list's socket: one read on every connect, spaced reads on every
 * change, the shared backoff with a slow end, the keepalive, and who closes it.
 */
import { encodeWorkspaceFrame, KEEPALIVE_REPLY, KEEPALIVE_REQUEST } from "@oncue/protocol";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backoffDelay,
  CONNECT_TIMEOUT_MS,
  FAST_RETRIES,
  LIST_READ_SPACING_MS,
  OFFLINE_RETRY_MS,
  SLOW_RETRY_MS,
  STABLE_AFTER_MS,
  type WorkspaceSocketPlatform,
} from "../../src";
import type { ClientSocket } from "../../src/ports";
import { useWorkspaceChanges } from "../../src/react";

class FakeSocket implements ClientSocket {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;
  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>> | undefined,
  ) {}
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  connect() {
    this.readyState = 1;
    this.deliver(encodeWorkspaceFrame({ type: "workspace.connected" }));
  }
  changed(pace: "now" | "soon") {
    this.deliver(encodeWorkspaceFrame({ type: "workspace.list_changed", pace }));
  }
  deliver(data: unknown) {
    act(() => this.onmessage?.({ data }));
  }
  hangUp(code: number) {
    this.readyState = 3;
    act(() => this.onclose?.({ code }));
  }
}

const KEEPALIVE = { intervalMs: 25_000, timeoutMs: 7_000 };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function harness(
  extra: Partial<WorkspaceSocketPlatform> = {},
  options: { wantsSoon?: () => boolean } = {},
) {
  const sockets: FakeSocket[] = [];
  const network = { offline: false, online: () => {} };
  const onRead = vi.fn();
  const platform: WorkspaceSocketPlatform = {
    createSocket: (url, headers) => {
      const socket = new FakeSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
    origin: "https://oncue.test",
    timers: {
      setTimer: (run, ms) => setTimeout(run, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout> | undefined),
    },
    network: {
      isOffline: () => network.offline,
      subscribe: (onOnline, onOffline) => {
        network.online = onOnline;
        onOffline();
        return () => {
          network.online = () => {};
        };
      },
    },
    keepalive: KEEPALIVE,
    ...extra,
  };
  const hook = renderHook(
    (props: { key: string; enabled: boolean }) =>
      useWorkspaceChanges({ ...props, platform, onRead, ...options }),
    { initialProps: { key: "ws_a", enabled: true } },
  );
  return { sockets, network, onRead, hook, last: () => sockets.at(-1) as FakeSocket };
}

describe("the list's socket", () => {
  it("is live once the object says so, and reads then, so nothing between two sockets is missed", async () => {
    const { hook, last, onRead } = harness();
    expect(last().url).toBe("wss://oncue.test/ws/workspace");
    expect(last().headers).toBeUndefined();
    expect(hook.result.current.live).toBe(false);
    last().connect();
    expect(hook.result.current.live).toBe(true);
    expect(onRead).toHaveBeenCalledTimes(1);
    last().deliver("not a frame");
    expect(onRead).toHaveBeenCalledTimes(1);
  });

  it("reads once for a burst and once at its end, sooner for a status than for an activity", async () => {
    const { last, onRead } = harness();
    last().connect();
    await pass(LIST_READ_SPACING_MS.soon);
    last().changed("now");
    expect(onRead).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 20; i += 1) {
      last().changed("now");
    }
    await pass(LIST_READ_SPACING_MS.now);
    expect(onRead).toHaveBeenCalledTimes(3);

    last().changed("soon");
    last().changed("soon");
    await pass(LIST_READ_SPACING_MS.soon - 1);
    expect(onRead).toHaveBeenCalledTimes(3);
    await pass(1);
    expect(onRead).toHaveBeenCalledTimes(4);

    // A status does not wait behind an activity already held.
    last().changed("soon");
    await pass(LIST_READ_SPACING_MS.now);
    last().changed("now");
    expect(onRead).toHaveBeenCalledTimes(5);
    await pass(LIST_READ_SPACING_MS.soon);
    expect(onRead).toHaveBeenCalledTimes(5);
  });

  it("passes over an activity nobody is looking at, never a status", async () => {
    const { last, onRead } = harness({}, { wantsSoon: () => false });
    last().connect();
    await pass(LIST_READ_SPACING_MS.soon);
    last().changed("soon");
    await pass(LIST_READ_SPACING_MS.soon);
    expect(onRead).toHaveBeenCalledTimes(1);
    last().changed("now");
    expect(onRead).toHaveBeenCalledTimes(2);
  });

  it("reconnects on the shared backoff, then slows to once a minute, and starts over once stable", async () => {
    const { sockets, hook, last } = harness();
    for (let failure = 1; failure <= FAST_RETRIES; failure += 1) {
      last().hangUp(1006);
      await pass(backoffDelay(failure) - 1);
      expect(sockets).toHaveLength(failure);
      await pass(1);
      expect(sockets).toHaveLength(failure + 1);
    }
    act(() => last().onerror?.({}));
    await pass(SLOW_RETRY_MS - 1);
    expect(sockets).toHaveLength(FAST_RETRIES + 1);
    await pass(1);
    expect(sockets).toHaveLength(FAST_RETRIES + 2);
    last().connect();
    await pass(STABLE_AFTER_MS);
    last().hangUp(1001);
    expect(hook.result.current.live).toBe(false);
    await pass(backoffDelay(1));
    expect(sockets).toHaveLength(FAST_RETRIES + 3);
  });

  it("abandons a handshake that never finishes", async () => {
    const { sockets } = harness();
    await pass(CONNECT_TIMEOUT_MS + backoffDelay(1));
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.closed).toBe(true);
  });

  it("sends a keepalive and replaces a socket that does not answer it", async () => {
    const { sockets, last } = harness();
    last().connect();
    await pass(KEEPALIVE.intervalMs);
    expect(last().sent).toEqual([KEEPALIVE_REQUEST]);
    last().deliver(KEEPALIVE_REPLY);
    await pass(KEEPALIVE.intervalMs);
    expect(sockets).toHaveLength(1);
    expect(last().sent).toHaveLength(2);
    await pass(KEEPALIVE.timeoutMs + backoffDelay(1));
    expect(sockets).toHaveLength(2);
  });

  it("probes an open socket and replaces a waiting one at once, as when the network returns", async () => {
    const { sockets, hook, network, last } = harness();
    last().connect();
    act(() => hook.result.current.probe());
    expect(last().sent).toEqual([KEEPALIVE_REQUEST]);
    last().hangUp(1006);
    act(() => network.online());
    expect(sockets).toHaveLength(2);
  });

  it("waits while offline, and tries anyway after a while", async () => {
    const { sockets, network, last } = harness();
    network.offline = true;
    last().hangUp(1006);
    await pass(backoffDelay(1));
    expect(sockets).toHaveLength(1);
    await pass(OFFLINE_RETRY_MS);
    expect(sockets).toHaveLength(2);
  });

  it("retries a browser's stale cookie, and stops for an account that is not allowed", async () => {
    const { sockets, last } = harness();
    last().hangUp(4401);
    await pass(backoffDelay(1));
    expect(sockets).toHaveLength(2);
    last().hangUp(4403);
    await pass(SLOW_RETRY_MS * 2);
    expect(sockets).toHaveLength(2);
  });

  it("closes on sign-out, when disabled, and for another workspace's list", async () => {
    const { sockets, hook, last, onRead } = harness();
    last().connect();
    last().changed("now");
    hook.rerender({ key: "ws_a", enabled: false });
    expect(last().closed).toBe(true);
    expect(hook.result.current.live).toBe(false);
    await pass(SLOW_RETRY_MS);
    // Neither the read held for the spacing nor a retry outlives the socket.
    expect(onRead).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    act(() => hook.result.current.probe());
    hook.rerender({ key: "ws_b", enabled: true });
    expect(sockets).toHaveLength(2);
    hook.rerender({ key: "ws_c", enabled: true });
    expect(sockets[1]?.closed).toBe(true);
    expect(sockets).toHaveLength(3);
    hook.unmount();
    expect(sockets[2]?.closed).toBe(true);
  });
});

describe("a client that sends its own credentials", () => {
  it("reads them before each socket, and replaces a refused token once", async () => {
    let token = "old";
    const refresh = vi.fn(async () => {
      token = "fresh";
      return true;
    });
    const { sockets, last } = harness({
      credentials: { headers: async () => ({ Authorization: `Bearer ${token}` }), refresh },
    });
    await pass(0);
    expect(last().headers).toEqual({ Authorization: "Bearer old" });
    last().hangUp(4401);
    await pass(0);
    expect(sockets).toHaveLength(2);
    expect(last().headers).toEqual({ Authorization: "Bearer fresh" });
    last().hangUp(4401);
    await pass(SLOW_RETRY_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
  });

  it("opens nothing when no fresh token can be had", async () => {
    for (const refresh of [async () => false, () => Promise.reject(new Error("gone"))]) {
      const { sockets, last } = harness({ credentials: { headers: async () => ({}), refresh } });
      await pass(0);
      last().hangUp(4401);
      await pass(SLOW_RETRY_MS);
      expect(sockets).toHaveLength(1);
      cleanup();
    }
  });

  it("retries a credential read that failed, and ignores one its socket did not wait for", async () => {
    const reads: Array<{
      resolve: (h: Record<string, string>) => void;
      reject: (e: Error) => void;
    }> = [];
    const { sockets, hook } = harness({
      credentials: {
        headers: () =>
          new Promise((resolve, reject) => {
            reads.push({ resolve, reject });
          }),
        refresh: async () => true,
      },
    });
    reads[0]?.reject(new Error("signed out"));
    await pass(backoffDelay(1));
    expect(reads).toHaveLength(2);
    hook.rerender({ key: "ws_a", enabled: false });
    reads[1]?.resolve({});
    await pass(0);
    expect(sockets).toHaveLength(0);
    hook.rerender({ key: "ws_a", enabled: true });
    hook.rerender({ key: "ws_a", enabled: false });
    reads[2]?.reject(new Error("late"));
    await pass(SLOW_RETRY_MS);
    expect(reads).toHaveLength(3);
  });
});
