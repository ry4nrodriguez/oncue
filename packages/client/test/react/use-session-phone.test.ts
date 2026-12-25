// @vitest-environment jsdom
/**
 * The session hook's options for a phone: the foreground signal, a keepalive,
 * credentials read before every connect, and a history the hook keeps with no
 * gap and no duplicate. The browser passes none of them, which
 * `use-session.test.ts` and the web app's suite cover.
 */
import { type CommittedEvent, KEEPALIVE_REPLY, KEEPALIVE_REQUEST } from "@oncue/protocol";
import { makeCommittedEvent, makeEvent } from "@oncue/protocol/testing";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { backoffDelay, CONNECT_TIMEOUT_MS, type HeldEvent, STABLE_AFTER_MS } from "../../src";
import type { ClientSocket, ForegroundSignal, NetworkSignal, Timers } from "../../src/ports";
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
  isOffline = () => false;
  subscribe = () => () => undefined;
}

class FakeForeground implements ForegroundSignal {
  background = false;
  listeners: { foreground: () => void; background: () => void } | null = null;

  isBackground = () => this.background;

  subscribe = (onForeground: () => void, onBackground: () => void) => {
    this.listeners = { foreground: onForeground, background: onBackground };
    return () => {
      this.listeners = null;
    };
  };

  enter(state: "foreground" | "background") {
    this.background = state === "background";
    act(() =>
      state === "background" ? this.listeners?.background() : this.listeners?.foreground(),
    );
  }
}

/** Distinct from the connect and stable timers' 10 seconds, so a test can fire each by its delay. */
const KEEPALIVE = { intervalMs: 25_000, timeoutMs: 7_000 };

/** Lets a credential read's promise settle inside React's `act`. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function harness(extra: Partial<SessionPlatform> = {}) {
  const sockets: FakeSocket[] = [];
  const timers = new FakeTimers();
  const platform: SessionPlatform = {
    createSocket: (url, headers) => {
      const socket = new FakeSocket(url, headers);
      sockets.push(socket);
      return socket;
    },
    origin: "https://oncue.test",
    timers,
    network: new FakeNetwork(),
    ...extra,
  };
  const hook = renderHook(() => useSession("sess_1", platform));
  return { sockets, timers, hook, last: () => sockets.at(-1) as FakeSocket };
}

const event = (sessionSequence: number): CommittedEvent =>
  makeCommittedEvent("message.started", {}, { sessionSequence });
const batch = (...sequences: number[]) =>
  JSON.stringify({
    type: "replay_batch",
    through: Math.max(0, ...sequences),
    events: sequences.map(event),
  });
const caughtUp = (through: number) => JSON.stringify({ type: "caught_up", through });

describe("the foreground signal", () => {
  it("closes the socket in the background, retries nothing there, and redials at once in the foreground", () => {
    const foreground = new FakeForeground();
    const { sockets, timers, hook, last } = harness({ foreground });
    last().open();
    last().hangUp(1006);
    expect(timers.delays()).toEqual([backoffDelay(1)]);

    foreground.enter("background");
    expect(timers.delays()).toEqual([]);
    expect(hook.result.current.connection).toBe("reconnecting");
    expect(sockets).toHaveLength(1);

    foreground.enter("foreground");
    expect(sockets).toHaveLength(2);
    // The backoff starts again from its first step.
    last().hangUp(1006);
    expect(timers.delays()).toContain(backoffDelay(1));
  });

  it("closes an open socket when the app leaves the foreground", () => {
    const foreground = new FakeForeground();
    const { sockets, last } = harness({ foreground });
    last().open();
    foreground.enter("background");
    expect(sockets[0]?.closed).toBe(true);
  });

  it("opens nothing while the app starts in the background", () => {
    const foreground = new FakeForeground();
    foreground.background = true;
    const { sockets } = harness({ foreground });
    expect(sockets).toHaveLength(0);
    foreground.enter("foreground");
    expect(sockets).toHaveLength(1);
  });

  it("asks a socket still open on return whether it works, when a keepalive is set", () => {
    const foreground = new FakeForeground();
    const { sockets, last } = harness({ foreground, keepalive: KEEPALIVE });
    last().open();
    act(() => foreground.listeners?.foreground());
    expect(sockets).toHaveLength(1);
    expect(last().sent).toEqual([KEEPALIVE_REQUEST]);
  });

  it("drops its subscription when the hook unmounts", () => {
    const foreground = new FakeForeground();
    const { hook } = harness({ foreground });
    expect(foreground.listeners).not.toBeNull();
    hook.unmount();
    expect(foreground.listeners).toBeNull();
  });
});

describe("batched live frames", () => {
  const BATCH_MS = 100;
  const started = makeCommittedEvent("message.started", {}, { sessionSequence: 1 });
  const { messageId } = started.payload;
  const delta = (text: string) =>
    JSON.stringify(
      makeEvent("message.delta", {
        payload: { messageId, partIndex: 0, part: { type: "text", text } },
      }),
    );

  function streaming(extra: Partial<SessionPlatform> = { liveBatchMs: BATCH_MS }) {
    const made = harness(extra);
    made.last().open();
    made.last().deliver(JSON.stringify(started));
    const said = () =>
      (made.hook.result.current.view.live.messages.get(messageId) ?? [])
        .map((part) => part.text)
        .join("");
    return { ...made, said };
  }

  it("applies the first delta at once and the rest together, then again while more arrive", () => {
    const { timers, last, said } = streaming();
    last().deliver(delta("a"));
    expect(said()).toBe("a");
    last().deliver(delta("b"));
    last().deliver(delta("c"));
    expect(said()).toBe("a");
    timers.fire(BATCH_MS);
    expect(said()).toBe("abc");
    last().deliver(delta("d"));
    expect(said()).toBe("abc");
    timers.fire(BATCH_MS);
    expect(said()).toBe("abcd");

    // Nothing arrived in this wait, so it ends, and the next delta is the first again.
    timers.fire(BATCH_MS);
    expect(timers.delays()).not.toContain(BATCH_MS);
    last().deliver(delta("e"));
    expect(said()).toBe("abcde");
  });

  it("applies every delta at once when no batch is asked for, as the browser does", () => {
    const { timers, last, said } = streaming({});
    last().deliver(delta("a"));
    last().deliver(delta("b"));
    expect(said()).toBe("ab");
    expect(timers.delays()).not.toContain(BATCH_MS);
  });

  it("applies what waits before a committed event, which itself never waits", () => {
    const { last, hook, said } = streaming();
    last().deliver(delta("a"));
    last().deliver(delta("b"));
    last().deliver(JSON.stringify(makeCommittedEvent("run.queued", {}, { sessionSequence: 2 })));
    expect(said()).toBe("ab");
    expect(hook.result.current.view.appliedThrough).toBe(2);
  });

  it("keeps the words that waited when the link drops, and stops the wait", () => {
    const foreground = new FakeForeground();
    const { timers, last, said } = streaming({ liveBatchMs: BATCH_MS, foreground });
    last().deliver(delta("a"));
    last().deliver(delta("b"));
    foreground.enter("background");
    expect(said()).toBe("ab");
    expect(timers.delays()).toEqual([]);
  });

  it("leaves no timer behind when the hook unmounts", () => {
    const { timers, last, hook } = streaming();
    last().deliver(delta("a"));
    last().deliver(delta("b"));
    hook.unmount();
    expect(timers.delays()).toEqual([]);
  });
});

describe("the keepalive", () => {
  it("sends nothing before the socket opens", () => {
    const { timers, last } = harness({ keepalive: KEEPALIVE });
    expect(timers.delays()).toEqual([CONNECT_TIMEOUT_MS]);
    expect(last().sent).toEqual([]);
  });

  it("pings each interval while open, and any frame back keeps the socket", () => {
    const { sockets, timers, last } = harness({ keepalive: KEEPALIVE });
    last().open();
    expect(timers.delays()).toEqual([STABLE_AFTER_MS, KEEPALIVE.intervalMs]);

    timers.fire(KEEPALIVE.intervalMs);
    expect(last().sent).toEqual([KEEPALIVE_REQUEST]);
    expect(timers.delays()).toContain(KEEPALIVE.timeoutMs);

    last().deliver(KEEPALIVE_REPLY);
    expect(timers.delays()).not.toContain(KEEPALIVE.timeoutMs);

    timers.fire(KEEPALIVE.intervalMs);
    last().deliver(caughtUp(0));
    expect(timers.delays()).not.toContain(KEEPALIVE.timeoutMs);
    expect(last().sent).toEqual([KEEPALIVE_REQUEST, KEEPALIVE_REQUEST]);
    expect(sockets).toHaveLength(1);
  });

  it("closes a socket that answers nothing in time and reconnects", () => {
    const { sockets, timers, hook, last } = harness({ keepalive: KEEPALIVE });
    last().open();
    timers.fire(KEEPALIVE.intervalMs);
    timers.fire(KEEPALIVE.timeoutMs);

    expect(sockets[0]?.closed).toBe(true);
    expect(hook.result.current.connection).toBe("reconnecting");
    expect(timers.delays()).toEqual([backoffDelay(1)]);

    timers.fire(backoffDelay(1));
    expect(sockets).toHaveLength(2);
  });

  it("leaves no keepalive timer behind a closed socket or an unmounted hook", () => {
    const { timers, hook, last } = harness({ keepalive: KEEPALIVE });
    last().open();
    last().hangUp(1006);
    expect(timers.delays()).toEqual([backoffDelay(1)]);
    hook.unmount();
    expect(timers.delays()).toEqual([]);
  });
});

describe("credentials", () => {
  it("reads them before every connect, so a token that changed is the one sent", async () => {
    let token = "first";
    let reads = 0;
    const { sockets, timers, last } = harness({
      credentials: {
        headers: async () => {
          reads += 1;
          return { Authorization: `Bearer ${token}` };
        },
        refresh: async () => true,
      },
    });
    await settle();
    expect(sockets).toHaveLength(1);
    expect(last().headers).toEqual({ Authorization: "Bearer first" });
    expect(last().url).toBe("wss://oncue.test/ws/sessions/sess_1/client?after=0");

    token = "second";
    last().hangUp(1006);
    timers.fire(backoffDelay(1));
    await settle();
    expect(reads).toBe(2);
    expect(last().headers).toEqual({ Authorization: "Bearer second" });
    for (const socket of sockets) {
      expect(socket.url).not.toContain("first");
      expect(socket.url).not.toContain("second");
    }
  });

  it("answers a 4401 with one fresh credential, and lets a second 4401 stand", async () => {
    let refreshes = 0;
    const { sockets, timers, hook, last } = harness({
      credentials: {
        headers: async () => ({ Authorization: "Bearer t" }),
        refresh: async () => {
          refreshes += 1;
          return true;
        },
      },
    });
    await settle();
    last().open();
    last().hangUp(4401);
    expect(hook.result.current.connection).toBe("reconnecting");
    await settle();
    expect(refreshes).toBe(1);
    expect(sockets).toHaveLength(2);

    last().open();
    last().hangUp(4401);
    await settle();
    expect(refreshes).toBe(1);
    expect(hook.result.current.denied).toBe(true);
    expect(timers.delays()).toEqual([]);
  });

  it("refreshes again once a socket was answered in between", async () => {
    let refreshes = 0;
    const { sockets, last } = harness({
      credentials: {
        headers: async () => ({ Authorization: "Bearer t" }),
        refresh: async () => {
          refreshes += 1;
          return true;
        },
      },
    });
    await settle();
    last().open();
    last().hangUp(4401);
    await settle();
    last().open();
    last().deliver(caughtUp(0));
    last().hangUp(4401);
    await settle();
    expect(refreshes).toBe(2);
    expect(sockets).toHaveLength(3);
  });

  it("lets the refusal stand when no fresh credential can be had", async () => {
    const { sockets, hook, last } = harness({
      credentials: {
        headers: async () => ({ Authorization: "Bearer t" }),
        refresh: async () => false,
      },
    });
    await settle();
    last().hangUp(4401);
    await settle();
    expect(hook.result.current.denied).toBe(true);
    expect(sockets).toHaveLength(1);
  });

  it("takes a refresh that throws as no credential", async () => {
    const { hook, last } = harness({
      credentials: {
        headers: async () => ({ Authorization: "Bearer t" }),
        refresh: async () => {
          throw new Error("offline");
        },
      },
    });
    await settle();
    last().hangUp(4401);
    await settle();
    expect(hook.result.current.denied).toBe(true);
  });

  it("never refreshes on a 4403", async () => {
    let refreshes = 0;
    const { hook, last } = harness({
      credentials: {
        headers: async () => ({ Authorization: "Bearer t" }),
        refresh: async () => {
          refreshes += 1;
          return true;
        },
      },
    });
    await settle();
    last().hangUp(4403);
    await settle();
    expect(refreshes).toBe(0);
    expect(hook.result.current.denied).toBe(true);
  });

  it("backs off when the credential cannot be read, and abandons a read that never finishes", async () => {
    let fail = true;
    const { sockets, timers, hook } = harness({
      credentials: {
        headers: () =>
          fail ? Promise.reject(new Error("no network")) : new Promise<never>(() => undefined),
        refresh: async () => true,
      },
    });
    await settle();
    expect(sockets).toHaveLength(0);
    expect(hook.result.current.connection).toBe("reconnecting");
    expect(timers.delays()).toEqual([backoffDelay(1)]);

    fail = false;
    timers.fire(backoffDelay(1));
    await settle();
    expect(timers.delays()).toEqual([CONNECT_TIMEOUT_MS]);
    timers.fire(CONNECT_TIMEOUT_MS);
    expect(timers.delays()).toEqual([backoffDelay(2)]);
    expect(sockets).toHaveLength(0);
  });
});

describe("a kept history", () => {
  function recorder() {
    const reported: number[] = [];
    return {
      reported,
      onCommitted: (events: readonly HeldEvent[]) => {
        reported.push(...events.map((committed) => committed.sessionSequence));
      },
    };
  }

  it("shows the held events first and resumes after the last of them", () => {
    const { reported, onCommitted } = recorder();
    const { hook, last } = harness({
      history: { seed: [event(1), event(2), event(3)], onCommitted },
    });
    expect(hook.result.current.view.appliedThrough).toBe(3);
    expect(last().url).toBe("wss://oncue.test/ws/sessions/sess_1/client?after=3");
    expect(reported).toEqual([]);
  });

  it("keeps only the unbroken start of a seed", () => {
    const { onCommitted } = recorder();
    const { last } = harness({ history: { seed: [event(2), event(1), event(4)], onCommitted } });
    expect(last().url).toBe("wss://oncue.test/ws/sessions/sess_1/client?after=0");
  });

  it("reports each event once when a batch is replayed twice or arrives out of order", () => {
    const { reported, onCommitted } = recorder();
    const { sockets, hook, last } = harness({ history: { seed: [event(1)], onCommitted } });
    last().open();
    last().deliver(batch(3, 2));
    last().deliver(batch(2, 3));
    last().deliver(JSON.stringify(event(3)));
    last().deliver(JSON.stringify(event(4)));
    last().deliver(caughtUp(4));

    expect(reported).toEqual([2, 3, 4]);
    expect(hook.result.current.view.appliedThrough).toBe(4);
    expect(hook.result.current.connection).toBe("caught_up");
    expect(sockets).toHaveLength(1);
  });

  it("drops a frame that would leave a hole and asks again from the last event held", () => {
    const { reported, onCommitted } = recorder();
    const { sockets, timers, hook, last } = harness({ history: { seed: [event(1)], onCommitted } });
    last().open();
    last().deliver(batch(2));
    last().deliver(JSON.stringify(event(4)));

    expect(sockets[0]?.closed).toBe(true);
    expect(hook.result.current.connection).toBe("reconnecting");
    timers.fire(backoffDelay(1));
    expect(last().url).toBe("wss://oncue.test/ws/sessions/sess_1/client?after=2");

    last().open();
    last().deliver(batch(3, 4));
    last().deliver(caughtUp(4));
    expect(reported).toEqual([2, 3, 4]);
    expect(hook.result.current.view.appliedThrough).toBe(4);
  });

  it("steps over an event type this build does not know, keeps it in the history, and stays connected", () => {
    const { reported, onCommitted } = recorder();
    const kept: HeldEvent[] = [];
    const { sockets, hook, last } = harness({
      history: {
        seed: [event(1)],
        onCommitted: (events) => {
          kept.push(...events);
          onCommitted(events);
        },
      },
    });
    last().open();
    const future = { ...event(2), type: "feature.from_a_newer_server", payload: { anything: 1 } };
    last().deliver(
      JSON.stringify({ type: "replay_batch", through: 3, events: [future, event(3)] }),
    );
    last().deliver(JSON.stringify({ ...event(4), type: "another.new_type" }));
    last().deliver(JSON.stringify(event(5)));
    last().deliver(caughtUp(5));

    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.closed).toBe(false);
    expect(hook.result.current.connection).toBe("caught_up");
    expect(hook.result.current.view.appliedThrough).toBe(5);
    expect(reported).toEqual([2, 3, 4, 5]);
    // The unread ones are kept as they came, for a newer build to read.
    expect(kept[0]).toEqual({ kind: "unreadable", sessionSequence: 2, raw: future });
  });

  it("folds a seed that holds an entry this build cannot read, and resumes after it", () => {
    const { onCommitted } = recorder();
    const { hook, last } = harness({
      history: {
        seed: [event(1), { kind: "unreadable", sessionSequence: 2, raw: {} }, event(3)],
        onCommitted,
      },
    });
    expect(hook.result.current.view.appliedThrough).toBe(3);
    expect(last().url).toBe("wss://oncue.test/ws/sessions/sess_1/client?after=3");
  });

  it("asks again when the server says it is caught up past what arrived", () => {
    const { onCommitted } = recorder();
    const { sockets, timers, last } = harness({ history: { seed: [], onCommitted } });
    last().open();
    last().deliver(batch(1));
    last().deliver(caughtUp(3));
    expect(sockets[0]?.closed).toBe(true);
    timers.fire(backoffDelay(1));
    expect(last().url).toBe("wss://oncue.test/ws/sessions/sess_1/client?after=1");
  });
});
