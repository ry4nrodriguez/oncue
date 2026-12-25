// @vitest-environment jsdom
/**
 * The session hook's use of its ports: every socket, timer, and network word
 * comes from the platform object, so a phone can supply its own. The web
 * app's suite (`apps/web/src/features/session/use-session.test.tsx`) covers
 * the reconnect behaviour itself through the browser's implementations.
 */
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { backoffDelay, CONNECT_TIMEOUT_MS, OFFLINE_RETRY_MS, STABLE_AFTER_MS } from "../../src";
import type { ClientSocket, NetworkSignal, Timers } from "../../src/ports";
import { type SessionPlatform, useSession } from "../../src/react";

afterEach(cleanup);

class FakeSocket implements ClientSocket {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor(readonly url: string) {}

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    act(() => this.onopen?.({}));
  }

  deliver(data: unknown) {
    act(() => this.onmessage?.({ data }));
  }

  hangUp(code: number) {
    this.readyState = 3;
    act(() => this.onclose?.({ code }));
  }
}

/** Timers the test runs by hand: nothing fires until `fire` names its delay. */
class FakeTimers implements Timers {
  private next = 1;
  readonly pending = new Map<number, { readonly run: () => void; readonly ms: number }>();

  setTimer = (run: () => void, ms: number) => {
    const handle = this.next;
    this.next += 1;
    this.pending.set(handle, { run, ms });
    return handle;
  };

  clearTimer = (timer: unknown) => {
    this.pending.delete(timer as number);
  };

  delays(): number[] {
    return [...this.pending.values()].map((timer) => timer.ms).sort((a, b) => a - b);
  }

  fire(ms: number) {
    const entry = [...this.pending.entries()].find(([, timer]) => timer.ms === ms);
    if (entry === undefined) {
      throw new Error(`no timer of ${ms} ms`);
    }
    this.pending.delete(entry[0]);
    act(() => entry[1].run());
  }
}

class FakeNetwork implements NetworkSignal {
  offline = false;
  listeners: { online: () => void; offline: () => void } | null = null;

  isOffline = () => this.offline;

  subscribe = (onOnline: () => void, onOffline: () => void) => {
    this.listeners = { online: onOnline, offline: onOffline };
    return () => {
      this.listeners = null;
    };
  };
}

function harness(options: { offline?: boolean } = {}) {
  const sockets: FakeSocket[] = [];
  const timers = new FakeTimers();
  const network = new FakeNetwork();
  network.offline = options.offline ?? false;
  const platform: SessionPlatform = {
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    origin: "https://oncue.test",
    timers,
    network,
  };
  const hook = renderHook(() => useSession("sess_1", platform));
  return { sockets, timers, network, hook, last: () => sockets.at(-1) as FakeSocket };
}

describe("useSession through its ports", () => {
  it("dials the platform's socket at the origin's wss form and gives up a handshake on the platform's timer", () => {
    const { sockets, timers, hook } = harness();
    expect(sockets.map((socket) => socket.url)).toEqual([
      "wss://oncue.test/ws/sessions/sess_1/client?after=0",
    ]);
    expect(hook.result.current.connection).toBe("connecting");
    expect(timers.delays()).toEqual([CONNECT_TIMEOUT_MS]);

    timers.fire(CONNECT_TIMEOUT_MS);
    expect(sockets[0]?.closed).toBe(true);
    expect(hook.result.current.connection).toBe("reconnecting");
    expect(timers.delays()).toEqual([backoffDelay(1)]);
  });

  it("resumes after the last applied sequence on the next socket", () => {
    const { sockets, timers, last } = harness();
    last().open();
    last().deliver(
      JSON.stringify(makeCommittedEvent("message.started", {}, { sessionSequence: 1 })),
    );
    last().hangUp(1006);
    timers.fire(backoffDelay(1));
    expect(sockets.at(-1)?.url).toBe("wss://oncue.test/ws/sessions/sess_1/client?after=1");
  });

  it("starts the backoff over only once a socket has stayed open on the platform's timer", () => {
    const { timers, last } = harness();
    last().open();
    expect(timers.delays()).toEqual([STABLE_AFTER_MS]);
    last().hangUp(1006);
    expect(timers.delays()).toEqual([backoffDelay(1)]);
  });

  it("waits while the platform says it is offline, tries anyway on the offline timer, and redials when it comes back", () => {
    const { sockets, timers, network, hook } = harness({ offline: true });
    expect(sockets).toHaveLength(0);
    expect(hook.result.current.connection).toBe("offline");
    expect(timers.delays()).toEqual([OFFLINE_RETRY_MS]);

    timers.fire(OFFLINE_RETRY_MS);
    expect(sockets).toHaveLength(1);
    expect(hook.result.current.connection).toBe("offline");

    network.offline = false;
    act(() => network.listeners?.online());
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.closed).toBe(true);

    act(() => network.listeners?.offline());
    expect(hook.result.current.connection).toBe("offline");
  });

  it("keeps an open socket when the platform says the network is back", () => {
    const { sockets, network, last } = harness();
    last().open();
    act(() => network.listeners?.online());
    expect(sockets).toHaveLength(1);
  });

  it("treats a refusal as final, with no timer left to retry it", () => {
    const { sockets, timers, hook, last } = harness();
    last().hangUp(4403);
    expect(hook.result.current.denied).toBe(true);
    expect(timers.delays()).toEqual([]);
    expect(sockets).toHaveLength(1);
  });

  it("sends only on a socket the platform reports open, and holds a queued command until one opens", () => {
    const { last, hook } = harness();
    const command = {
      type: "git.push" as const,
      commandId: "cmd_1" as never,
      runId: null,
      expected: { scope: "session" as const, state: "active" as const },
      payload: {},
    };
    let sent = 0;
    expect(hook.result.current.sendCommand(command)).toBe("not_sent");
    expect(
      hook.result.current.sendCommand(command, { queue: true, onSent: () => (sent += 1) }),
    ).toBe("queued");
    expect(last().sent).toEqual([]);

    last().open();
    expect(sent).toBe(1);
    expect(last().sent.map((frame) => JSON.parse(frame).command.commandId)).toEqual(["cmd_1"]);
    expect(hook.result.current.sendCommand(command)).toBe("sent");
    expect(hook.result.current.terminal.send("\u0000frame")).toBe(true);
  });

  it("drops its network subscription and its timers when it unmounts", () => {
    const { timers, network, hook } = harness();
    expect(network.listeners).not.toBeNull();
    hook.unmount();
    expect(network.listeners).toBeNull();
    expect(timers.delays()).toEqual([]);
  });
});

describe("useSession: the messages waiting for the next run", () => {
  const frame = (ids: string[]) =>
    JSON.stringify({
      type: "queue.state",
      messages: ids.map((messageId) => ({
        messageId,
        text: `Words of ${messageId}`,
        attachments: [],
        heldAt: "2026-12-03T00:00:00.000Z",
      })),
    });

  it("starts empty, takes each list whole, and keeps it out of the event store", () => {
    const { hook, last } = harness();
    expect(hook.result.current.held).toEqual([]);
    last().open();
    last().deliver(frame(["m1", "m2"]));
    expect(hook.result.current.held.map((message) => message.messageId)).toEqual(["m1", "m2"]);
    last().deliver(frame(["m2"]));
    expect(hook.result.current.held.map((message) => message.messageId)).toEqual(["m2"]);
    expect(hook.result.current.view.timeline).toEqual([]);
  });

  it("ignores a malformed queue frame and keeps the last list", () => {
    const { hook, last } = harness();
    last().open();
    last().deliver(frame(["m1"]));
    last().deliver('{"type":"queue.state","messages":"no"}');
    last().deliver('{"type":"queue.');
    expect(hook.result.current.held.map((message) => message.messageId)).toEqual(["m1"]);
    expect(hook.result.current.connection).not.toBe("reconnecting");
  });
});

describe("useSession: side-chat frames", () => {
  const delta = JSON.stringify({
    type: "side.delta",
    chatId: 1,
    messageId: "side_1",
    offset: 0,
    text: "Hel",
  });

  it("hands each well-formed side frame to its listeners, and none to the event store", () => {
    const { hook, last } = harness();
    const heard: unknown[] = [];
    const unsubscribe = hook.result.current.side.subscribe((frame) => heard.push(frame));
    const epoch = hook.result.current.side.epoch;
    last().open();
    expect(hook.result.current.side.epoch).toBe(epoch + 1);
    last().deliver(delta);
    last().deliver('{"type":"side.delta","chatId":"no"}');
    last().deliver('{"type":"side.');
    expect(heard).toEqual([JSON.parse(delta)]);
    expect(hook.result.current.view.timeline).toEqual([]);
    expect(hook.result.current.connection).not.toBe("reconnecting");
    unsubscribe();
    last().deliver(delta);
    expect(heard).toHaveLength(1);
  });
});
