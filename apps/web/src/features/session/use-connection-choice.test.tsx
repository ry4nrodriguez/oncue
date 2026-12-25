import { SESSION_CONNECTION_COPY } from "@oncue/client";
import { CONNECTION_LIMITS } from "@oncue/protocol";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  choiceFailureCopy,
  useHomeConnections,
  useSessionConnections,
} from "./use-connection-choice";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function row(connectionId: string, overrides: Record<string, unknown> = {}) {
  return {
    connectionId,
    provider: "notion",
    status: "active",
    available: true,
    outsideWorkspaceName: `Space ${connectionId}`,
    connectedAt: "2026-12-01T00:00:00.000Z",
    reconnectBy: null,
    ...overrides,
  };
}

const LIST = {
  providers: [{ id: "notion", name: "Notion", blurb: "", removeAccessHint: "", tools: [] }],
  connections: [
    row("tc_1"),
    row("tc_2", { status: "reauth_required" }),
    row("tc_off", { available: false }),
  ],
};

type Answer = { status: number; body: unknown } | "offline";

/** A fetch that answers each path from the table and records every request. */
function stubFetch(answers: Record<string, Answer | ((init?: RequestInit) => Answer)>) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    calls.push({
      path,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const entry = answers[path];
    const answer = typeof entry === "function" ? entry(init) : entry;
    if (answer === undefined || answer === "offline") {
      throw new TypeError("offline");
    }
    return Response.json(answer.body, { status: answer.status });
  });
  vi.stubGlobal("fetch", fetchImpl);
  return calls;
}

const READ = (connections: unknown[]): Answer => ({ status: 200, body: { connections } });

describe("choiceFailureCopy", () => {
  it("names a refusal apart from every other failure", () => {
    expect(choiceFailureCopy({ kind: "refused" })).toBe(SESSION_CONNECTION_COPY.refused);
    expect(choiceFailureCopy({ kind: "denied" })).toBe(SESSION_CONNECTION_COPY.unreachable);
    expect(choiceFailureCopy({ kind: "unreachable" })).toBe(SESSION_CONNECTION_COPY.unreachable);
  });
});

describe("useHomeConnections", () => {
  it("shows no menu while the list is unread or cannot be read, and sends nothing", async () => {
    const calls = stubFetch({ "/api/connections": { status: 500, body: null } });
    const { result } = renderHook(() => useHomeConnections(undefined));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(result.current.menu).toBeUndefined();
    expect(result.current.choices).toEqual([]);
  });

  it("offers only pickable connections, named, with reconnecting flagged, all off", async () => {
    stubFetch({ "/api/connections": { status: 200, body: LIST } });
    const { result } = renderHook(() => useHomeConnections(undefined));
    await waitFor(() => expect(result.current.menu).toBeDefined());
    expect(result.current.menu?.rows).toEqual([
      { connectionId: "tc_1", label: "Notion · Space tc_1", needsReconnect: false },
      { connectionId: "tc_2", label: "Notion · Space tc_2", needsReconnect: true },
    ]);
    expect(result.current.menu?.chosen.size).toBe(0);
    // No repository, so nothing to default.
    expect(result.current.menu?.repositoryDefault).toBeUndefined();
    expect(result.current.choices).toEqual([]);
  });

  it("preselects the repository's default, minus a connection no longer listed", async () => {
    stubFetch({
      "/api/connections": { status: 200, body: LIST },
      "/api/repositories/rc_1/connection-defaults": READ([
        { connectionId: "tc_1", access: "read" },
        { connectionId: "tc_off", access: "read" },
      ]),
    });
    const { result } = renderHook(() => useHomeConnections("rc_1"));
    await waitFor(() => expect(result.current.choices).toHaveLength(1));
    expect(result.current.choices).toEqual([{ connectionId: "tc_1", access: "read" }]);
    expect(result.current.menu?.chosen.has("tc_1")).toBe(true);
    // The saved default names a connection that is gone, so it no longer matches the choice.
    expect(result.current.menu?.repositoryDefault?.on).toBe(false);
  });

  it("keeps a person's own choice per repository, and another repository starts from its default", async () => {
    stubFetch({
      "/api/connections": { status: 200, body: LIST },
      "/api/repositories/rc_1/connection-defaults": READ([]),
      "/api/repositories/rc_2/connection-defaults": READ([
        { connectionId: "tc_2", access: "read" },
      ]),
    });
    const { result, rerender } = renderHook(({ repo }) => useHomeConnections(repo), {
      initialProps: { repo: "rc_1" as string | undefined },
    });
    await waitFor(() => expect(result.current.menu?.repositoryDefault).toBeDefined());
    act(() => result.current.menu?.onToggle("tc_1", true));
    expect(result.current.choices).toEqual([{ connectionId: "tc_1", access: "read" }]);
    expect(result.current.menu?.repositoryDefault?.on).toBe(false);

    rerender({ repo: "rc_2" });
    await waitFor(() =>
      expect(result.current.choices).toEqual([{ connectionId: "tc_2", access: "read" }]),
    );
    expect(result.current.menu?.repositoryDefault?.on).toBe(true);

    act(() => result.current.menu?.onToggle("tc_2", false));
    expect(result.current.choices).toEqual([]);
  });

  it("says so when the limit stops another connection, and keeps the choice", async () => {
    const many = Array.from({ length: CONNECTION_LIMITS.maxChosen + 1 }, (_, index) =>
      row(`tc_${index}`),
    );
    stubFetch({ "/api/connections": { status: 200, body: { ...LIST, connections: many } } });
    const { result } = renderHook(() => useHomeConnections(undefined));
    await waitFor(() => expect(result.current.menu).toBeDefined());
    for (let index = 0; index < CONNECTION_LIMITS.maxChosen; index += 1) {
      act(() => result.current.menu?.onToggle(`tc_${index}`, true));
    }
    expect(result.current.menu?.notice).toBeNull();
    act(() => result.current.menu?.onToggle(`tc_${CONNECTION_LIMITS.maxChosen}`, true));
    expect(result.current.menu?.notice).toBe(SESSION_CONNECTION_COPY.tooMany);
    expect(result.current.choices).toHaveLength(CONNECTION_LIMITS.maxChosen);
    act(() => result.current.menu?.onToggle("tc_0", false));
    expect(result.current.menu?.notice).toBeNull();
  });

  it("saves the current choice as the default, clears it, and names a failed save", async () => {
    let saveAnswer: Answer = READ([{ connectionId: "tc_1", access: "read" }]);
    const calls = stubFetch({
      "/api/connections": { status: 200, body: LIST },
      "/api/repositories/rc_1/connection-defaults": (init) =>
        init?.method === "PUT" ? saveAnswer : READ([]),
    });
    const { result } = renderHook(() => useHomeConnections("rc_1"));
    await waitFor(() => expect(result.current.menu?.repositoryDefault).toBeDefined());
    act(() => result.current.menu?.onToggle("tc_1", true));

    act(() => result.current.menu?.repositoryDefault?.onChange(true));
    await waitFor(() => expect(result.current.menu?.repositoryDefault?.on).toBe(true));
    expect(calls.at(-1)).toEqual({
      path: "/api/repositories/rc_1/connection-defaults",
      method: "PUT",
      body: { connections: [{ connectionId: "tc_1", access: "read" }] },
    });

    saveAnswer = READ([]);
    act(() => result.current.menu?.repositoryDefault?.onChange(false));
    await waitFor(() => expect(result.current.menu?.repositoryDefault?.on).toBe(false));
    expect(calls.at(-1)?.body).toEqual({ connections: [] });
    // Clearing the default leaves this session's choice alone.
    expect(result.current.choices).toEqual([{ connectionId: "tc_1", access: "read" }]);

    saveAnswer = { status: 400, body: { error: "invalid_request" } };
    act(() => result.current.menu?.repositoryDefault?.onChange(true));
    await waitFor(() => expect(result.current.menu?.notice).toBe(SESSION_CONNECTION_COPY.refused));
    expect(result.current.menu?.repositoryDefault?.on).toBe(false);

    saveAnswer = "offline";
    act(() => result.current.menu?.repositoryDefault?.onChange(true));
    await waitFor(() =>
      expect(result.current.menu?.notice).toBe(SESSION_CONNECTION_COPY.unreachable),
    );
  });

  it("offers no default toggle when the repository's default cannot be read", async () => {
    stubFetch({
      "/api/connections": { status: 200, body: LIST },
      "/api/repositories/rc_1/connection-defaults": { status: 404, body: {} },
    });
    const { result } = renderHook(() => useHomeConnections("rc_1"));
    await waitFor(() => expect(result.current.menu).toBeDefined());
    expect(result.current.menu?.repositoryDefault).toBeUndefined();
    expect(result.current.choices).toEqual([]);
  });
});

describe("useSessionConnections", () => {
  it("reads nothing for a missing session id", async () => {
    const calls = stubFetch({ "/api/connections": { status: 200, body: LIST } });
    const { result } = renderHook(() => useSessionConnections(undefined));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(result.current).toBeUndefined();
  });

  it("shows the object's choice and saves a change through it", async () => {
    const calls = stubFetch({
      "/api/connections": { status: 200, body: LIST },
      "/api/sessions/s1/connections": (init) =>
        init?.method === "PUT"
          ? READ((JSON.parse(String(init.body)) as { connections: unknown[] }).connections)
          : READ([{ connectionId: "tc_2", access: "read" }]),
    });
    const { result } = renderHook(() => useSessionConnections("s1"));
    await waitFor(() => expect(result.current?.chosen.has("tc_2")).toBe(true));

    act(() => result.current?.onToggle("tc_1", true));
    // Shown at once, before the answer.
    expect(result.current?.chosen.has("tc_1")).toBe(true);
    await waitFor(() => expect(calls.at(-1)?.method).toBe("PUT"));
    expect(calls.at(-1)?.body).toEqual({
      connections: [
        { connectionId: "tc_2", access: "read" },
        { connectionId: "tc_1", access: "read" },
      ],
    });
    await waitFor(() => expect(result.current?.chosen.size).toBe(2));
    expect(result.current?.notice).toBeNull();
  });

  it("goes back to what the object holds when a change is refused or unsent", async () => {
    let putAnswer: Answer = { status: 400, body: { error: "invalid_request" } };
    stubFetch({
      "/api/connections": { status: 200, body: LIST },
      "/api/sessions/s1/connections": (init) =>
        init?.method === "PUT" ? putAnswer : READ([{ connectionId: "tc_1", access: "read" }]),
    });
    const { result } = renderHook(() => useSessionConnections("s1"));
    await waitFor(() => expect(result.current?.chosen.has("tc_1")).toBe(true));

    act(() => result.current?.onToggle("tc_1", false));
    expect(result.current?.chosen.size).toBe(0);
    await waitFor(() => expect(result.current?.notice).toBe(SESSION_CONNECTION_COPY.refused));
    expect(result.current?.chosen.has("tc_1")).toBe(true);

    putAnswer = "offline";
    act(() => result.current?.onToggle("tc_2", true));
    await waitFor(() => expect(result.current?.notice).toBe(SESSION_CONNECTION_COPY.unreachable));
    expect([...(result.current?.chosen ?? [])]).toEqual(["tc_1"]);
  });

  it("refuses past the limit without a request", async () => {
    const many = Array.from({ length: CONNECTION_LIMITS.maxChosen + 1 }, (_, index) =>
      row(`tc_${index}`),
    );
    const held = [
      ...many.slice(0, CONNECTION_LIMITS.maxChosen).map((entry) => ({
        connectionId: entry.connectionId,
        access: "read",
      })),
    ];
    const calls = stubFetch({
      "/api/connections": { status: 200, body: { ...LIST, connections: many } },
      "/api/sessions/s1/connections": READ(held),
    });
    const { result } = renderHook(() => useSessionConnections("s1"));
    await waitFor(() => expect(result.current?.chosen.size).toBe(CONNECTION_LIMITS.maxChosen));
    const before = calls.length;
    act(() => result.current?.onToggle(`tc_${CONNECTION_LIMITS.maxChosen}`, true));
    expect(result.current?.notice).toBe(SESSION_CONNECTION_COPY.tooMany);
    expect(calls).toHaveLength(before);
  });

  it("does nothing until both the list and the choice are read", async () => {
    const calls = stubFetch({
      "/api/connections": { status: 200, body: LIST },
      "/api/sessions/s1/connections": { status: 404, body: {} },
    });
    const { result } = renderHook(() => useSessionConnections("s1"));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(result.current).toBeUndefined();
  });
});
