/**
 * Settings, Connections on the phone: the list, connecting through the
 * system sheet, a connection's own page with Test, Reconnect, and Disconnect,
 * and the page the app's return link opens. No token is ever drawn.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ReactElement } from "react";
import type { OpenSheet } from "../../auth/connection-sign-in";
import { fakeApi, servicesWith, withServices } from "../screen-harness.test-helper";
import { ConnectionReturnScreen } from "./ConnectionReturnScreen";
import {
  ConnectionScreen,
  ConnectionsScreen,
  phoneReturnAddress,
  signInWords,
  systemSheet,
} from "./ConnectionsScreen";

const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };
let mockParams: Record<string, string> = {};

jest.mock("expo-router", () => {
  const { useEffect } = jest.requireActual<typeof import("react")>("react");
  return {
    useRouter: () => mockRouter,
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
  };
});

jest.mock("expo-linking", () => ({
  createURL: (path: string) => `oncue://${path}`,
}));

const mockOpenAuth = jest.fn(async (_url: string, _returnAddress: string) => ({
  type: "cancel",
}));
jest.mock("expo-web-browser", () => ({
  openAuthSessionAsync: (url: string, returnAddress: string) => mockOpenAuth(url, returnAddress),
}));

const NOTION = {
  id: "notion",
  name: "Notion",
  blurb: "Let a session read pages.",
  removeAccessHint: "In Notion, open Settings, then Connections, and remove OnCue.",
  tools: [
    { name: "read_page", kind: "read", description: "Read one page." },
    { name: "search", kind: "read", description: "Search the workspace." },
  ],
};

const ROW = {
  connectionId: "tc_1",
  provider: "notion",
  status: "active",
  available: true,
  outsideWorkspaceName: "Acme",
  connectedAt: "2026-12-03T09:00:00.000Z",
  reconnectBy: "2027-06-01T09:00:00.000Z",
};

const NOW = () => new Date("2026-12-03T10:00:00.000Z");
const listed = (connections: unknown[], providers: unknown[] = [NOTION]) => ({
  status: 200,
  body: { providers, connections },
});
const STARTED = { status: 200, body: { authorizeUrl: "https://mcp.notion.com/authorize?x" } };

async function show(replies: Parameters<typeof fakeApi>[0], node: ReactElement) {
  const { api, calls } = fakeApi(replies);
  await render(withServices(await servicesWith(api), node));
  return calls;
}

let flowCounter = 0;
const nextFlow = () => {
  flowCounter += 1;
  return `screen_flow_${flowCounter}`;
};

beforeEach(() => {
  mockRouter.push.mockClear();
  mockRouter.back.mockClear();
  mockRouter.replace.mockClear();
  mockOpenAuth.mockClear();
  mockParams = {};
});

describe("Connections list", () => {
  it("offers Connect with what the grant gives, and the read tools", async () => {
    await show({ "GET /api/connections": listed([]) }, <ConnectionsScreen now={NOW} />);
    expect(await screen.findByLabelText("Connect Notion")).toBeTruthy();
    expect(screen.getByText(/everything you can access in the workspace you choose/)).toBeTruthy();
    expect(screen.getByText("read page")).toBeTruthy();
    expect(screen.getByText("Not connected")).toBeTruthy();
  });

  it("connects through the sheet and shows the new connection", async () => {
    const flow = nextFlow();
    const openSheet = jest.fn<OpenSheet>(async () => ({
      type: "success",
      url: `oncue://connections/finished?flow=${flow}&finish=x`,
    }));
    const calls = await show(
      {
        "GET /api/connections": [listed([]), listed([ROW])],
        "POST /api/connections/notion/start": STARTED,
        "POST /api/connections/finish": { status: 200, body: { connection: ROW } },
      },
      <ConnectionsScreen now={NOW} openSheet={openSheet} returnAddress={() => "oncue://r"} />,
    );
    await fireEvent.press(await screen.findByLabelText("Connect Notion"));
    expect(await screen.findByText("Notion connected.")).toBeTruthy();
    expect(await screen.findByLabelText("Acme, Connected")).toBeTruthy();
    expect(calls.find((call) => call.path.endsWith("/start"))?.body).toEqual({
      returnTo: "phone",
      returnAddress: "oncue://r",
    });
    await fireEvent.press(screen.getByLabelText("Acme, Connected"));
    expect(mockRouter.push).toHaveBeenCalledWith("/settings/connections/tc_1");
  });

  it("uses the system sheet and the app's own address by default", async () => {
    await show(
      { "GET /api/connections": listed([]), "POST /api/connections/notion/start": STARTED },
      <ConnectionsScreen now={NOW} />,
    );
    await fireEvent.press(await screen.findByLabelText("Connect Notion"));
    await waitFor(() =>
      expect(mockOpenAuth).toHaveBeenCalledWith(
        "https://mcp.notion.com/authorize?x",
        "oncue://connections/finished",
      ),
    );
    expect(phoneReturnAddress()).toBe("oncue://connections/finished");
    expect(await systemSheet("https://a", "oncue://b")).toEqual({ type: "cancel" });
  });

  it("says why a start failed, and reads again when the sheet closes", async () => {
    const calls = await show(
      {
        "GET /api/connections": listed([]),
        "POST /api/connections/notion/start": [
          { status: 502, body: { error: "client_refused" } },
          STARTED,
        ],
      },
      <ConnectionsScreen now={NOW} openSheet={async () => ({ type: "dismiss" })} />,
    );
    await fireEvent.press(await screen.findByLabelText("Connect Notion"));
    expect(await screen.findByText(/did not accept this OnCue address/)).toBeTruthy();
    const reads = calls.filter((call) => call.method === "GET").length;
    await fireEvent.press(screen.getByLabelText("Connect Notion"));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "GET").length).toBeGreaterThan(reads),
    );
    expect(screen.queryByText(/did not accept/)).toBeNull();
  });

  it("marks a row that needs a reconnect, one near its limit, and one turned off", async () => {
    await show(
      {
        "GET /api/connections": listed([
          { ...ROW, status: "reauth_required" },
          {
            ...ROW,
            connectionId: "tc_2",
            outsideWorkspaceName: null,
            reconnectBy: "2026-12-10T00:00:00.000Z",
          },
          { ...ROW, connectionId: "tc_3", outsideWorkspaceName: "Old", available: false },
          { ...ROW, connectionId: "tc_4", provider: "retired" },
        ]),
      },
      <ConnectionsScreen now={NOW} />,
    );
    expect(await screen.findByLabelText("Acme, Reconnect Notion")).toBeTruthy();
    expect(screen.getByLabelText("Notion workspace, Reconnect soon")).toBeTruthy();
    expect(screen.getByLabelText("Old, Turned off")).toBeTruthy();
    expect(
      screen.getByText(
        "retired is turned off on this OnCue. Disconnect it, or ask the operator to turn it back on.",
      ),
    ).toBeTruthy();
    await fireEvent.press(screen.getByLabelText("retired"));
    expect(mockRouter.push).toHaveBeenCalledWith("/settings/connections/tc_4");
  });

  it("says when nothing is offered, when access is denied, and when the list cannot be read", async () => {
    await show({ "GET /api/connections": listed([], []) }, <ConnectionsScreen now={NOW} />);
    expect(await screen.findByText(/offers no connections/)).toBeTruthy();
    await show({ "GET /api/connections": { status: 403 } }, <ConnectionsScreen now={NOW} />);
    expect(await screen.findByText(/don't have access/)).toBeTruthy();
    await show({ "GET /api/connections": { status: 500 } }, <ConnectionsScreen />);
    expect(await screen.findByText(/couldn't read your connections/)).toBeTruthy();
  });
});

describe("A connection's page", () => {
  const page = (extra: Parameters<typeof fakeApi>[0] = {}, rows: unknown[] = [ROW]) =>
    show(
      { "GET /api/connections": listed(rows), ...extra },
      <ConnectionScreen
        connectionId="tc_1"
        now={NOW}
        confirm={async () => true}
        openSheet={async () => ({ type: "cancel" })}
      />,
    );

  it("shows the workspace, when it was connected, and when to reconnect", async () => {
    await page();
    expect(await screen.findByText("Acme")).toBeTruthy();
    expect(screen.getByText("Connected 2026-12-03 · Reconnect by 1 Jun 2027")).toBeTruthy();
  });

  it.each([
    [{ status: 200, body: { missing: [] } }, "Notion answered. Every tool OnCue uses is there."],
    [
      { status: 200, body: { missing: ["search"] } },
      "Notion answered, but no longer offers: search.",
    ],
    [{ status: 409 }, "Notion needs to be reconnected."],
    [
      { status: 503, body: { error: "unavailable" } },
      "Notion did not answer. Try again in a moment.",
    ],
    [{ status: 404 }, "This sign-in has ended. Start again."],
    [{ status: 401 }, "You don't have access to these connections."],
    [{ status: 500 }, "OnCue couldn't be reached. Try again in a moment."],
  ])("tests: %j", async (reply, words) => {
    await page({ "POST /api/connections/tc_1/test": reply });
    await fireEvent.press(await screen.findByLabelText("Test"));
    expect(await screen.findByText(words)).toBeTruthy();
  });

  it("reconnects through a new sign-in that names this connection", async () => {
    const calls = await page({ "POST /api/connections/notion/start": STARTED });
    await fireEvent.press(await screen.findByLabelText("Reconnect"));
    await waitFor(() => expect(calls.some((call) => call.path.endsWith("/start"))).toBe(true));
    expect(calls.find((call) => call.path.endsWith("/start"))?.body).toMatchObject({
      reconnects: "tc_1",
    });
  });

  it("offers Reconnect but no Test once the grant has ended", async () => {
    await page({}, [{ ...ROW, status: "reauth_required", connectedAt: null, reconnectBy: null }]);
    expect((await screen.findAllByText("Notion needs to be reconnected.")).length).toBeGreaterThan(
      0,
    );
    expect(screen.queryByLabelText("Test")).toBeNull();
    expect(screen.getByLabelText("Reconnect")).toBeTruthy();
  });

  it("offers only Disconnect when the provider is turned off or unknown", async () => {
    await page({}, [{ ...ROW, available: false }]);
    expect(await screen.findByText(/turned off on this OnCue/)).toBeTruthy();
    expect(screen.queryByLabelText("Reconnect")).toBeNull();
    await page({}, [{ ...ROW, provider: "retired" }]);
    expect(await screen.findByLabelText("Disconnect retired")).toBeTruthy();
  });

  it.each([
    [{ status: 200, body: { disconnected: true, vendor: "revoked" } }],
    [{ status: 200, body: { disconnected: true, vendor: "not_needed" } }],
    [{ status: 404 }],
  ])("disconnects and goes back: %j", async (reply) => {
    await page({ "DELETE /api/connections/tc_1": reply });
    await fireEvent.press(await screen.findByLabelText("Disconnect Notion"));
    await waitFor(() => expect(mockRouter.back).toHaveBeenCalled());
  });

  it("stays and says how to remove access when Notion did not confirm", async () => {
    await page({
      "DELETE /api/connections/tc_1": {
        status: 200,
        body: { disconnected: true, vendor: "unconfirmed" },
      },
    });
    await fireEvent.press(await screen.findByLabelText("Disconnect Notion"));
    expect(
      await screen.findByText(/open Settings, then Connections, and remove OnCue/),
    ).toBeTruthy();
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 403 }, "You don't have access to these connections."],
    [{ status: 500 }, "OnCue couldn't be reached. Try again in a moment."],
  ])("says why a disconnect failed: %j", async (reply, words) => {
    await page({ "DELETE /api/connections/tc_1": reply });
    await fireEvent.press(await screen.findByLabelText("Disconnect Notion"));
    expect(await screen.findByText(words)).toBeTruthy();
  });

  it("does nothing when the person keeps it", async () => {
    const calls = await show(
      { "GET /api/connections": listed([ROW]) },
      <ConnectionScreen connectionId="tc_1" now={NOW} confirm={async () => false} />,
    );
    await fireEvent.press(await screen.findByLabelText("Disconnect Notion"));
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("says when the connection is gone, or cannot be read", async () => {
    await page({}, []);
    expect(await screen.findByText("This connection was removed.")).toBeTruthy();
    await show(
      { "GET /api/connections": { status: 500 } },
      <ConnectionScreen connectionId="tc_1" />,
    );
    expect(await screen.findByText(/couldn't read this connection/)).toBeTruthy();
  });
});

describe("The return link's page", () => {
  it("finishes a sign-in the sheet did not receive, then opens Connections", async () => {
    const flow = nextFlow();
    mockParams = { flow, finish: "x" };
    const calls = await show(
      { "POST /api/connections/finish": { status: 200, body: { connection: ROW } } },
      <ConnectionReturnScreen />,
    );
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith("/settings/connections"));
    expect(calls.map((call) => call.body)).toEqual([{ flow, finish: "x" }]);
  });

  it("moves on without posting for a decline", async () => {
    mockParams = { result: "declined" };
    const calls = await show({}, <ConnectionReturnScreen />);
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalled());
    expect(calls).toHaveLength(0);
  });
});

describe("signInWords", () => {
  it("says nothing for a closed or already handled sign-in, and why for the rest", () => {
    expect(signInWords({ kind: "closed" }, "Notion")).toEqual({ note: null, problem: null });
    expect(signInWords({ kind: "already_handled" }, "Notion")).toEqual({
      note: null,
      problem: null,
    });
    expect(signInWords({ kind: "declined" }, "Notion").problem).toContain("was not connected");
    expect(signInWords({ kind: "ended" }, "Notion").problem).toContain("has ended");
    const finished = (kind: string) =>
      signInWords({ kind: "finished", result: { kind } as never }, "Notion").problem;
    expect(finished("ended")).toContain("has ended");
    expect(finished("refused")).toContain("did not accept the sign-in");
    expect(finished("vendor_unreachable")).toContain("did not answer");
    expect(finished("conflict")).toContain("finished first");
    expect(finished("denied")).toContain("don't have access");
    expect(finished("unreachable")).toContain("couldn't be reached");
    const start = (result: unknown) =>
      signInWords({ kind: "not_started", result: result as never }, "Notion").problem;
    expect(start({ kind: "failed", reason: "not_offered" })).toContain("not offered");
    expect(start({ kind: "failed", reason: "not_found" })).toContain("has ended");
    expect(start({ kind: "failed", reason: "bad_return" })).toContain("has ended");
    expect(start({ kind: "failed", reason: "vendor_unreachable" })).toContain("did not answer");
    expect(start({ kind: "denied" })).toContain("don't have access");
    expect(start({ kind: "unreachable" })).toContain("couldn't be reached");
    expect(start({ kind: "started", authorizeUrl: "https://x" })).toContain("couldn't be reached");
  });
});
