/**
 * A running session's Connections in its Add sheet: the workspace's list with
 * a switch each, the session's own choice read from the Worker, and each
 * switch sending the whole list, with the Worker's answer shown.
 */
import { describe, expect, it } from "@jest/globals";
import { SESSION_CONNECTION_COPY } from "@oncue/client";
import { CONNECTION_LIMITS } from "@oncue/protocol";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { SessionActions } from "../../actions/use-session-actions";
import { fixture, viewOf } from "../../timeline/fixtures.test-helper";
import type { Pickers } from "../new-session/pickers";
import { fakeApi, type Reply } from "../screen-harness.test-helper";
import type { Attachments } from "./Attachments";
import { SessionAddMenu } from "./SessionAddMenu";

const NOTION = { id: "notion", name: "Notion", blurb: "", removeAccessHint: "", tools: [] };

function row(connectionId: string, overrides: Record<string, unknown> = {}) {
  return {
    connectionId,
    provider: "notion",
    status: "active",
    available: true,
    outsideWorkspaceName: "Acme",
    connectedAt: null,
    reconnectBy: null,
    ...overrides,
  };
}

const LIST = "GET /api/connections";
const READ = "GET /api/sessions/sess_1/connections";
const WRITE = "PUT /api/sessions/sess_1/connections";

const listed = (rows: unknown[]): Reply => ({
  status: 200,
  body: { providers: [NOTION], connections: rows },
});
const chosen = (ids: string[]): Reply => ({
  status: 200,
  body: { connections: ids.map((connectionId) => ({ connectionId, access: "read" })) },
});
/** The Worker keeping what it was sent. */
const keeps = (body: unknown): Reply => ({ status: 200, body });

const PICKERS: Pickers = {
  camera: async () => ({ kind: "none" }),
  photos: async () => ({ kind: "none" }),
  files: async () => ({ kind: "none" }),
};

async function show(replies: Parameters<typeof fakeApi>[0]) {
  const { api, calls } = fakeApi({
    "GET /api/approval-settings": { status: 200, body: { defaultMode: "ask", rules: [] } },
    ...replies,
  });
  await render(
    <SessionAddMenu
      open
      onClose={() => undefined}
      composerTop={700}
      sessionId="sess_1"
      view={viewOf(fixture("good-stream", 16))}
      actions={{ send: () => undefined } as unknown as SessionActions}
      api={api}
      runtime="opencode"
      attachments={{ list: [], room: 5, ready: true, refs: [] } as unknown as Attachments}
      pickers={PICKERS}
      onProblem={() => undefined}
    />,
  );
  return calls;
}

async function openConnections(tail: string) {
  const entry = await screen.findByRole("menuitem", { name: `Connections, ${tail}` });
  await fireEvent.press(entry);
}

function switchOf(label: string) {
  return screen.getByLabelText(label);
}

describe("a session's connections", () => {
  it("lists each connection with its switch, its access, and a note to reconnect", async () => {
    await show({
      [LIST]: listed([
        row("tc_1"),
        row("tc_2", { outsideWorkspaceName: null, status: "reauth_required" }),
        row("tc_off", { outsideWorkspaceName: "Hidden", available: false }),
      ]),
      [READ]: chosen(["tc_1"]),
    });
    await openConnections("1 on");
    expect(await screen.findByText(SESSION_CONNECTION_COPY.hint)).toBeTruthy();
    expect(switchOf("Notion · Acme").props.value).toBe(true);
    expect(switchOf("Notion").props.value).toBe(false);
    expect(screen.getByText(SESSION_CONNECTION_COPY.readOnly)).toBeTruthy();
    expect(screen.getByText(SESSION_CONNECTION_COPY.needsReconnect)).toBeTruthy();
    // One turned off in Settings is not offered.
    expect(screen.queryByLabelText("Notion · Hidden")).toBeNull();
    // A running session's choice has no repository default to keep.
    expect(screen.queryByTestId("connections-repository-default")).toBeNull();
  });

  it("says there are none, and where to connect one", async () => {
    await show({ [LIST]: listed([]), [READ]: chosen([]) });
    await openConnections("Off");
    expect(await screen.findByText(SESSION_CONNECTION_COPY.none)).toBeTruthy();
  });

  it("sends the whole list on each switch and shows what the Worker kept", async () => {
    const calls = await show({
      [LIST]: listed([row("tc_1"), row("tc_2", { outsideWorkspaceName: "Beta" })]),
      [READ]: chosen(["tc_1"]),
      [WRITE]: keeps,
    });
    await openConnections("1 on");
    await waitFor(() => expect(switchOf("Notion · Beta").props.disabled).toBeFalsy());
    await act(async () => {
      await fireEvent(switchOf("Notion · Beta"), "valueChange", true);
    });
    await waitFor(() => expect(switchOf("Notion · Beta").props.value).toBe(true));
    expect(calls.filter((call) => call.method === "PUT")).toEqual([
      {
        method: "PUT",
        path: "/api/sessions/sess_1/connections",
        body: {
          connections: [
            { connectionId: "tc_1", access: "read" },
            { connectionId: "tc_2", access: "read" },
          ],
        },
      },
    ]);
    await act(async () => {
      await fireEvent(switchOf("Notion · Acme"), "valueChange", false);
    });
    await waitFor(() => expect(switchOf("Notion · Acme").props.value).toBe(false));
    expect(calls.filter((call) => call.method === "PUT").at(-1)?.body).toEqual({
      connections: [{ connectionId: "tc_2", access: "read" }],
    });
  });

  it("keeps the choice it had when the Worker refuses, says so, and reads the list again", async () => {
    const calls = await show({
      [LIST]: listed([row("tc_1")]),
      [READ]: chosen([]),
      [WRITE]: { status: 400, body: { error: "invalid_request", reason: "connections" } },
    });
    await openConnections("Off");
    await waitFor(() => expect(switchOf("Notion · Acme").props.disabled).toBeFalsy());
    await act(async () => {
      await fireEvent(switchOf("Notion · Acme"), "valueChange", true);
    });
    expect(await screen.findByText(SESSION_CONNECTION_COPY.refused)).toBeTruthy();
    expect(switchOf("Notion · Acme").props.value).toBe(false);
    await waitFor(() =>
      expect(calls.filter((call) => call.path === "/api/connections")).toHaveLength(2),
    );
  });

  it("keeps the choice it had when the Worker cannot be reached", async () => {
    await show({
      [LIST]: listed([row("tc_1")]),
      [READ]: chosen(["tc_1"]),
      [WRITE]: { status: 503, body: {} },
    });
    await openConnections("1 on");
    await waitFor(() => expect(switchOf("Notion · Acme").props.disabled).toBeFalsy());
    await act(async () => {
      await fireEvent(switchOf("Notion · Acme"), "valueChange", false);
    });
    expect(await screen.findByText(SESSION_CONNECTION_COPY.unreachable)).toBeTruthy();
    expect(switchOf("Notion · Acme").props.value).toBe(true);
  });

  it("says when the session's choice cannot be read, and moves nothing", async () => {
    const calls = await show({ [LIST]: listed([row("tc_1")]), [READ]: { status: 502 } });
    await fireEvent.press(await screen.findByRole("menuitem", { name: "Connections" }));
    expect(await screen.findByText(SESSION_CONNECTION_COPY.unreachable)).toBeTruthy();
    expect(switchOf("Notion · Acme").props.disabled).toBe(true);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("says when the list cannot be read", async () => {
    await show({ [LIST]: { status: 503, body: {} }, [READ]: chosen([]) });
    await openConnections("Off");
    expect(await screen.findByText(SESSION_CONNECTION_COPY.unreachable)).toBeTruthy();
  });

  it("refuses one past the limit without asking the Worker", async () => {
    const ids = Array.from({ length: CONNECTION_LIMITS.maxChosen }, (_, index) => `tc_${index}`);
    const calls = await show({
      [LIST]: listed([...ids, "tc_extra"].map((id) => row(id, { outsideWorkspaceName: id }))),
      [READ]: chosen(ids),
    });
    await openConnections(`${ids.length} on`);
    await waitFor(() => expect(switchOf("Notion · tc_extra").props.disabled).toBeFalsy());
    await act(async () => {
      await fireEvent(switchOf("Notion · tc_extra"), "valueChange", true);
    });
    expect(await screen.findByText(SESSION_CONNECTION_COPY.tooMany)).toBeTruthy();
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });
});
