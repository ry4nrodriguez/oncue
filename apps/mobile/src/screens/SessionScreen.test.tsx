import { describe, expect, it, jest } from "@jest/globals";
import type { ClientSocket, SessionListRow } from "@oncue/client";
import type { CommittedEvent } from "@oncue/protocol";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";
import { StyleSheet } from "react-native";
import { createDraftStore } from "../actions/drafts";
import type { PhoneApi } from "../api/request";
import type { Auth } from "../auth/auth";
import { createEventCache, type EventCache } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { type Services, ServicesProvider } from "../services";
import { fixture, viewOf } from "../timeline/fixtures.test-helper";
import { fakeKeyboard } from "../ui/keyboard.test-helper";
import { contextPercentOf, SessionScreen } from "./SessionScreen";
import { listRow } from "./screen-harness.test-helper";
import { resetSessionLink, takeSideQuote } from "./session/session-link";

const pushed: unknown[] = [];
jest.mock("expo-router", () => ({
  useRouter: () => ({
    push: (to: unknown) => pushed.push(to),
    back: () => undefined,
    canGoBack: () => true,
    replace: () => undefined,
  }),
}));

class FakeSocket implements ClientSocket {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: string[] = [];

  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>> | undefined,
  ) {}

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }
}

const durable = (): CommittedEvent[] =>
  fixture("good-stream")
    .filter((fed) => fed.committed)
    .map((fed) => fed.event as CommittedEvent);

function signedIn(token: string): Auth {
  return {
    available: true,
    state: () => "signed_in",
    subscribe: () => () => undefined,
    restore: async () => undefined,
    signIn: async () => true,
    token: async () => token,
    refresh: async () => true,
    signOut: async () => undefined,
  };
}

async function harness(
  saved: readonly CommittedEvent[],
  sessionId = "sess_fixture",
  options: {
    /** The saved session list, which says where the session works and whether it is archived. */
    readonly rows?: readonly SessionListRow[];
    readonly request?: PhoneApi["request"];
    readonly auth?: Auth;
  } = {},
) {
  const cache: EventCache = await createEventCache(memoryDatabase());
  await cache.append(sessionId, saved);
  if (options.rows !== undefined) {
    await cache.writeSessions(options.rows);
  }
  const services: Services = {
    config: { origin: "http://localhost:6273", signIn: "stand-in" },
    auth: options.auth ?? signedIn("tok_secret"),
    api: {
      request: options.request ?? (async () => ({ kind: "unreachable" })),
      requestRaw: async () => ({ kind: "unreachable" }),
    },
    cache,
    network: { isOffline: () => false, subscribe: () => () => undefined },
  };
  const sockets: FakeSocket[] = [];
  const drafts = await createDraftStore(memoryDatabase());
  await render(
    <ServicesProvider value={services}>
      <SessionScreen
        sessionId={sessionId}
        drafts={drafts}
        title="Fix the failing unit test"
        place="acme/app · oncue/fix-test"
        createSocket={(url, headers) => {
          const socket = new FakeSocket(url, headers);
          sockets.push(socket);
          return socket;
        }}
      />
    </ServicesProvider>,
  );
  return { cache, sockets };
}

const deliver = (socket: FakeSocket, data: unknown) =>
  act(() => socket.onmessage?.({ data: JSON.stringify(data) }));

const committedOf = (name: string): CommittedEvent[] =>
  fixture(name)
    .filter((fed) => fed.committed)
    .map((fed) => fed.event as CommittedEvent);

/** Opens the socket and replays `events` to the end, as the object does on a connect. */
async function catchUp(socket: FakeSocket, events: readonly CommittedEvent[]) {
  socket.readyState = 1;
  await act(() => socket.onopen?.({}));
  const through = events.at(-1)?.sessionSequence ?? 0;
  await deliver(socket, { type: "replay_batch", through, events });
  await deliver(socket, { type: "caught_up", through });
}

describe("the session screen's answers", () => {
  it("answers the agent's permission ask over the socket, once", async () => {
    const events = committedOf("permission-flow");
    const { sockets } = await harness([]);
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    await catchUp(socket, events.slice(0, 9));
    expect(screen.getByTestId("permission-card")).toBeTruthy();
    expect(within(screen.getByTestId("permission-card")).getByText("/etc/hosts")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    const written = socket.sent
      .map((frame) => JSON.parse(frame))
      .filter((frame) => frame.type === "command" && frame.command.type === "approval.resolve");
    expect(written).toHaveLength(1);
    expect(written[0].command.payload).toEqual({
      approvalId: "apr_outside",
      decision: "approved",
      scope: "once",
    });
  });

  it("drops a card answered in the browser as soon as its event arrives", async () => {
    const events = committedOf("permission-flow");
    const { sockets } = await harness([]);
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    await catchUp(socket, events.slice(0, 9));
    expect(screen.getByTestId("permission-card")).toBeTruthy();
    // The browser's answer, broadcast to every socket of the session.
    await deliver(socket, events[9]);
    expect(screen.queryByTestId("permission-card")).toBeNull();
    expect(screen.getByText(/^Allowed for this session: read \/etc\/hosts/)).toBeTruthy();
    expect(socket.sent.some((frame) => frame.includes("approval.resolve"))).toBe(false);
  });

  it("answers a question, and a working run offers Stop", async () => {
    const events = committedOf("question-flow");
    const { sockets } = await harness([]);
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    await catchUp(socket, events.slice(0, 8));
    await fireEvent.press(screen.getByRole("radio", { name: "Postgres" }));
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(socket.sent.some((frame) => frame.includes("question.resolve"))).toBe(true);
    await deliver(socket, events[8]);
    expect(screen.queryByTestId("question-card")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop the run" })).toBeTruthy();
  });
});

describe("the session screen", () => {
  it("keeps the saved conversation off the screen until sign-in is confirmed", async () => {
    let state: ReturnType<Auth["state"]> = "loading";
    const listeners = new Set<() => void>();
    const { sockets } = await harness(durable(), "sess_fixture", {
      auth: {
        ...signedIn("tok_secret"),
        state: () => state,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    expect(screen.queryByText("Fix the failing unit test.")).toBeNull();
    expect(sockets).toHaveLength(0);

    state = "signed_in";
    await act(async () => {
      for (const listener of listeners) {
        listener();
      }
    });
    await waitFor(() => expect(screen.getByText("Fix the failing unit test.")).toBeTruthy());
    expect(sockets).toHaveLength(1);
  });

  it("shows every word of an answer that arrives in deltas, whole before its completed event", async () => {
    const events = durable();
    const start = events.findIndex(
      (event) => event.type === "message.started" && event.payload.role === "assistant",
    );
    const { sockets } = await harness(events.slice(0, start + 1));
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    socket.readyState = 1;
    await act(() => socket.onopen?.({}));
    await deliver(socket, { type: "caught_up", through: start + 1 });
    const answer = events[start] as Extract<CommittedEvent, { type: "message.started" }>;
    const { sessionSequence: _sequence, committedAt: _committedAt, ...shared } = answer;
    for (const [index, text] of ["One ", "two ", "three ", "four."].entries()) {
      await deliver(socket, {
        ...shared,
        eventId: `evt_delta_${index}`,
        runtimeSequence: 900 + index,
        type: "message.delta",
        payload: {
          messageId: answer.payload.messageId,
          partIndex: 0,
          part: { type: "text", text },
        },
      });
    }
    expect(screen.getByText(/^One/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText("One two three four.")).toBeTruthy());
  });

  it("draws the saved log first and resumes the socket after its last sequence, with the bearer", async () => {
    const events = durable();
    const { sockets } = await harness(events.slice(0, 5));
    expect(screen.getByText("Fix the failing unit test.")).toBeTruthy();
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    expect(socket.url).toBe("ws://localhost:6273/ws/sessions/sess_fixture/client?after=5");
    expect(socket.headers).toEqual({ Authorization: "Bearer tok_secret" });
    expect(socket.url).not.toContain("tok_secret");
  });

  it("saves each event once, however often the server sends it, and shows the three states", async () => {
    const events = durable();
    const { cache, sockets } = await harness(events.slice(0, 5));
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    socket.readyState = 1;
    await act(() => socket.onopen?.({}));
    // A batch that repeats what is held, then one that arrives out of order.
    await deliver(socket, { type: "replay_batch", through: 8, events: events.slice(3, 8) });
    await deliver(socket, {
      type: "replay_batch",
      through: events.length,
      events: [...events.slice(8)].reverse(),
    });
    await deliver(socket, { type: "caught_up", through: events.length });
    // A live link shows nothing; the pill appears only while the link is down.
    expect(screen.queryByLabelText(/^Connection:/)).toBeNull();
    expect(screen.getByLabelText("Session: Verified")).toBeTruthy();
    await waitFor(async () =>
      expect((await cache.readEvents("sess_fixture")).map((e) => e.sessionSequence)).toEqual(
        events.map((e) => e.sessionSequence),
      ),
    );

    // The link drops: the session's own status stays; only the connection changes.
    await act(() => socket.onclose?.({ code: 1006 }));
    expect(screen.getByLabelText(/^Connection: Reconnecting/)).toBeTruthy();
    expect(screen.getByLabelText("Session: Verified")).toBeTruthy();
  });

  it("steps over an event this build does not know, stays connected, and saves it for a newer build", async () => {
    const events = durable();
    const { cache, sockets } = await harness(events.slice(0, 3));
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    socket.readyState = 1;
    await act(() => socket.onopen?.({}));
    const newer = { ...(events[3] as CommittedEvent), type: "feature.from_a_newer_server" };
    await deliver(socket, {
      type: "replay_batch",
      through: events.length,
      events: [newer, ...events.slice(4)],
    });
    await deliver(socket, { type: "caught_up", through: events.length });
    expect(socket.readyState).toBe(1);
    expect(sockets).toHaveLength(1);
    expect(screen.getByLabelText("Session: Verified")).toBeTruthy();
    await waitFor(async () => expect(await cache.lastSequence("sess_fixture")).toBe(events.length));
    expect((await cache.readEvents("sess_fixture"))[3]).toEqual({
      kind: "unreadable",
      sessionSequence: 4,
      raw: newer,
    });
  });

  it("says once model spend passes the warning, until the limit pauses the run", async () => {
    const events = durable().slice(0, 6);
    const { sockets } = await harness([]);
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    const last = events.at(-1) as CommittedEvent;
    const warned = {
      ...last,
      eventId: "evt_spend_warned",
      type: "spend.limit",
      runId: null,
      runtimeSequence: null,
      sessionSequence: last.sessionSequence + 1,
      payload: { state: "warned", spentCents: 120, warnCents: 100, limitCents: 200 },
    } as unknown as CommittedEvent;
    await catchUp(socket, [...events, warned]);
    expect(screen.getByTestId("spending-notice")).toBeTruthy();
    expect(
      screen.getByText("Model spend passed $1.00 this session. The run pauses at $2.00."),
    ).toBeTruthy();
  });

  it("drops a frame that would leave a hole, saving nothing of it", async () => {
    const events = durable();
    const { cache, sockets } = await harness(events.slice(0, 3));
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    socket.readyState = 1;
    await act(() => socket.onopen?.({}));
    await deliver(socket, { type: "replay_batch", through: 6, events: events.slice(4, 6) });
    expect(socket.readyState).toBe(3);
    expect(await cache.lastSequence("sess_fixture")).toBe(3);
  });
});

describe("the session screen's card above the composer", () => {
  it("stays below the bar and scrolls when it is taller than the room left, and answers on the first tap", async () => {
    const events = committedOf("permission-flow");
    const { sockets } = await harness([]);
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0] as FakeSocket;
    await catchUp(socket, events.slice(0, 9));
    const dock = StyleSheet.flatten(screen.getByTestId("session-dock").props.style);
    expect(typeof dock.top).toBe("number");
    const scroll = screen.getByTestId("decision-scroll");
    expect(StyleSheet.flatten(scroll.props.style)).toMatchObject({ flexGrow: 0, flexShrink: 1 });
    expect(scroll.props.keyboardShouldPersistTaps).toBe("handled");
    expect(within(scroll).getByTestId("permission-card")).toBeTruthy();
  });
});

describe("an archived session", () => {
  const archivedRow = () =>
    [listRow("sess_fixture", { state: "archived" })] as unknown as SessionListRow[];

  it("draws no card that answers the agent and no composer, and says it is archived", async () => {
    const events = committedOf("permission-flow");
    const { sockets } = await harness([], "sess_fixture", { rows: archivedRow() });
    await waitFor(() => expect(sockets).toHaveLength(1));
    await catchUp(sockets[0] as FakeSocket, events.slice(0, 9));
    await screen.findByTestId("archived-notice");
    expect(screen.getByText("This session is archived.")).toBeTruthy();
    expect(screen.queryByTestId("permission-card")).toBeNull();
    expect(screen.queryByTestId("decision-scroll")).toBeNull();
    expect(screen.queryByTestId("composer")).toBeNull();
  });

  it("takes messages and answers again once unarchived, and says why it was not", async () => {
    const events = committedOf("permission-flow");
    const calls: { path: string; method: string | undefined }[] = [];
    let answer: "refused" | "active" = "refused";
    const request = (async (path: string, init?: { method?: string }) => {
      if (!path.endsWith("/unarchive")) {
        return { kind: "unreachable" };
      }
      calls.push({ path, method: init?.method });
      return answer === "active"
        ? { kind: "answered", status: 200, body: { state: "active" } }
        : { kind: "answered", status: 500, body: { error: "failed" } };
    }) as PhoneApi["request"];
    const { sockets } = await harness([], "sess_fixture", { rows: archivedRow(), request });
    await waitFor(() => expect(sockets).toHaveLength(1));
    await catchUp(sockets[0] as FakeSocket, events.slice(0, 9));
    await fireEvent.press(await screen.findByTestId("unarchive-session"));
    expect(await screen.findByTestId("unarchive-problem")).toBeTruthy();
    expect(screen.queryByTestId("composer")).toBeNull();
    answer = "active";
    await fireEvent.press(screen.getByTestId("unarchive-session"));
    await screen.findByTestId("composer");
    expect(screen.queryByTestId("archived-notice")).toBeNull();
    expect(screen.getByTestId("permission-card")).toBeTruthy();
    expect(calls).toEqual([
      { path: "/api/sessions/sess_fixture/unarchive", method: "POST" },
      { path: "/api/sessions/sess_fixture/unarchive", method: "POST" },
    ]);
  });

  it("is an ordinary session when the list has it active", async () => {
    const events = committedOf("permission-flow");
    const { sockets } = await harness([], "sess_fixture", {
      rows: [listRow("sess_fixture")] as unknown as SessionListRow[],
    });
    await waitFor(() => expect(sockets).toHaveLength(1));
    await catchUp(sockets[0] as FakeSocket, events.slice(0, 9));
    expect(await screen.findByTestId("permission-card")).toBeTruthy();
    expect(screen.getByTestId("composer")).toBeTruthy();
    expect(screen.queryByTestId("archived-notice")).toBeNull();
  });
});

describe("the session screen with the keyboard up", () => {
  it("rides the dock just above the keyboard, and a row's tap is not spent closing it", async () => {
    const keyboard = fakeKeyboard();
    try {
      const { sockets } = await harness(durable());
      await waitFor(() => expect(sockets).toHaveLength(1));
      const timeline = screen.getByTestId("timeline");
      // "never" would spend the first tap on a fold, a copy, or the changes card closing the keyboard.
      expect(timeline.props.keyboardShouldPersistTaps).toBe("handled");
      const dockBottom = () =>
        StyleSheet.flatten(screen.getByTestId("session-dock").props.style).bottom;
      const before = dockBottom();
      await keyboard.show(336);
      expect(dockBottom()).toBe(336 + 10);
      await keyboard.hide();
      expect(dockBottom()).toBe(before);
    } finally {
      keyboard.restore();
    }
  });
});

describe("the session screen's bar", () => {
  it("names the session and its repository, offers the way back, and shows the context ring", async () => {
    const { sockets } = await harness(durable());
    await waitFor(() => expect(sockets).toHaveLength(1));
    expect(screen.getByText("Fix the failing unit test")).toBeTruthy();
    expect(screen.getByText("acme/app · oncue/fix-test")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to sessions" })).toBeTruthy();
    const percent = contextPercentOf(viewOf(fixture("good-stream")));
    expect(percent === null || (percent >= 0 && percent <= 100)).toBe(true);
  });
});

describe("asking about an answer", () => {
  it("quotes the answer and opens the session's side chat", async () => {
    const events = committedOf("good-stream");
    const { sockets } = await harness([]);
    await catchUp(sockets[0] as FakeSocket, events);
    const ask = await screen.findAllByRole("button", { name: "Ask about this in a side chat" });
    await fireEvent.press(ask.at(-1) as never);
    expect(pushed.at(-1)).toEqual({
      pathname: "/sessions/[id]/side-chat",
      params: { id: "sess_fixture" },
    });
    expect(takeSideQuote("sess_fixture")).toContain("The test passes");
    resetSessionLink();
  });
});
