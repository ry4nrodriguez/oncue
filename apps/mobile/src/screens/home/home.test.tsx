/**
 * Home: the list's filters and counts, where each control leads, and a
 * row's own actions with the browser's confirmations, each sent once.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { takeDictationRequest } from "../../dictation/home-request";
import { SessionsScreen } from "../SessionsScreen";
import {
  type Call,
  fakeApi,
  listRow,
  NO_PREFERENCES,
  servicesWith,
  withServices,
} from "../screen-harness.test-helper";
import { setHomeFilter } from "./home-filter";
import type { ConfirmInput } from "./row-actions";

const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };

jest.mock("expo-router", () => {
  const { useEffect } = jest.requireActual<typeof import("react")>("react");
  return {
    useRouter: () => mockRouter,
    useIsFocused: () => true,
    useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
  };
});

const READY = {
  setup: {
    kind: "ready",
    repositories: [{ repositoryConnectionId: "rc_1", fullName: "acme/app" }],
    modelConnections: [],
  },
};

function rows() {
  return [
    listRow("busy", { currentRunId: "run_1", currentRunState: "running" }),
    listRow("waiting", {
      waitingForUser: true,
      currentRunId: "run_2",
      currentRunState: "waiting_for_approval",
    }),
    listRow("quiet"),
  ];
}

async function showHome(
  extra: Record<string, { status: number; body?: unknown }> = {},
  answers: { confirm?: boolean; me?: unknown } = {},
) {
  const { api, calls } = fakeApi({
    "GET /api/sessions": { status: 200, body: { sessions: rows() } },
    "GET /api/me": { status: 200, body: answers.me ?? READY },
    "GET /api/sidebar-preferences": { status: 200, body: NO_PREFERENCES },
    ...extra,
  });
  const services = await servicesWith(api);
  const asked: ConfirmInput[] = [];
  const told: string[] = [];
  await render(
    withServices(
      services,
      <SessionsScreen
        confirm={async (input) => {
          asked.push(input);
          return answers.confirm ?? true;
        }}
        tell={(title) => told.push(title)}
      />,
    ),
  );
  await screen.findByText("Title quiet");
  return { calls, asked, told };
}

function writes(calls: readonly Call[]) {
  return calls.filter((call) => call.method !== "GET");
}

beforeEach(() => {
  mockRouter.push.mockClear();
  setHomeFilter("all");
});

afterEach(() => {
  setHomeFilter("all");
});

describe("home", () => {
  it("filters to what needs the person and what works, with their counts", async () => {
    await showHome();
    await fireEvent.press(screen.getByRole("tab", { name: "Needs you, 1" }));
    expect(screen.getByText("Title waiting")).toBeTruthy();
    expect(screen.queryByText("Title quiet")).toBeNull();
    await fireEvent.press(screen.getByRole("tab", { name: "Working, 1" }));
    expect(screen.getByText("Title busy")).toBeTruthy();
    expect(screen.queryByText("Title waiting")).toBeNull();
  });

  it("follows a filter the menu chose", async () => {
    await showHome();
    await act(async () => setHomeFilter("needs_you"));
    expect(screen.queryByText("Title quiet")).toBeNull();
    expect(screen.getByText("Title waiting")).toBeTruthy();
  });

  it("opens the menu, search, a new session, one in a repository, and a session", async () => {
    await showHome();
    await fireEvent.press(screen.getByLabelText("Menu"));
    await fireEvent.press(screen.getByLabelText("Search sessions"));
    await fireEvent.press(screen.getByLabelText("Start a new session"));
    await fireEvent.press(screen.getByLabelText("New session in acme/app"));
    await fireEvent.press(screen.getByTestId("session-row-quiet"));
    expect(mockRouter.push.mock.calls.map((call) => call[0])).toEqual([
      "/menu",
      "/search",
      "/new",
      { pathname: "/new", params: { repository: "acme/app" } },
      {
        pathname: "/sessions/[id]",
        params: { id: "quiet", title: "Title quiet", place: "acme/app" },
      },
    ]);
  });

  it("asks for dictation from the microphone alone; the rest of the composer opens without it", async () => {
    await showHome();
    await fireEvent.press(screen.getByLabelText("Dictate a new session"));
    expect(mockRouter.push.mock.calls).toEqual([["/new"]]);
    expect(takeDictationRequest()).toBe(true);
    // A request no screen took is not left for an ordinary opening.
    await fireEvent.press(screen.getByLabelText("Dictate a new session"));
    await fireEvent.press(screen.getByLabelText("Start a new session"));
    expect(takeDictationRequest()).toBe(false);
  });

  it("pins from a row's menu through the account's preferences", async () => {
    const { calls } = await showHome({
      "PUT /api/sidebar-preferences": {
        status: 200,
        body: { preferences: { ...NO_PREFERENCES.preferences, pins: ["quiet"] } },
      },
    });
    await fireEvent(screen.getByTestId("session-row-quiet"), "longPress", {
      nativeEvent: { pageY: 300 },
    });
    await fireEvent.press(screen.getByRole("menuitem", { name: "Pin" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: "PUT",
      path: "/api/sidebar-preferences",
      body: { preferences: { pins: ["quiet"] } },
    });
  });

  it("asks before archiving a session whose run is open, and archives with the run cancelled", async () => {
    const { calls, asked } = await showHome({
      "POST /api/sessions/busy/archive": { status: 200, body: { state: "archived" } },
    });
    await fireEvent(screen.getAllByTestId("session-row-busy")[0] as never, "longPress", {
      nativeEvent: { pageY: 300 },
    });
    await fireEvent.press(screen.getByRole("menuitem", { name: "Archive" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(asked[0]?.title).toBe("Archive while a run is working?");
    expect(writes(calls)[0]).toMatchObject({
      path: "/api/sessions/busy/archive",
      body: { cancelOpenRun: true },
    });
  });

  it("asks when the Worker says a run is open after all, and sends nothing more on a no", async () => {
    const { calls, asked } = await showHome(
      { "POST /api/sessions/quiet/archive": { status: 409, body: { error: "run_open" } } },
      { confirm: false },
    );
    await fireEvent(screen.getByTestId("session-row-quiet"), "longPress", {
      nativeEvent: { pageY: 300 },
    });
    await fireEvent.press(screen.getByRole("menuitem", { name: "Archive" }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(writes(calls)).toEqual([
      { method: "POST", path: "/api/sessions/quiet/archive", body: { cancelOpenRun: false } },
    ]);
  });

  it("deletes only after the person confirms, and says when it could not", async () => {
    const refused = await showHome({}, { confirm: false });
    await fireEvent(screen.getByTestId("session-row-quiet"), "longPress", {
      nativeEvent: { pageY: 300 },
    });
    await fireEvent.press(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(refused.asked).toHaveLength(1));
    expect(refused.asked[0]).toMatchObject({
      title: "Delete “Title quiet”?",
      confirm: "Delete session",
      destructive: true,
    });
    expect(writes(refused.calls)).toEqual([]);

    const failing = await showHome({ "DELETE /api/sessions/quiet": { status: 502, body: {} } });
    await fireEvent(screen.getByTestId("session-row-quiet"), "longPress", {
      nativeEvent: { pageY: 300 },
    });
    await fireEvent.press(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(failing.told).toEqual(["Couldn't delete this session"]));
    expect(writes(failing.calls)).toEqual([
      { method: "DELETE", path: "/api/sessions/quiet", body: undefined },
    ]);
  });

  it("shows unfinished setup with no composer, and finishes a step on the phone", async () => {
    await showHome({}, { me: { setup: { kind: "connect_modal", modelConnections: [] } } });
    expect(await screen.findByText("Two steps left")).toBeTruthy();
    expect(screen.queryByLabelText("Start a new session")).toBeNull();
    await fireEvent.press(screen.getByTestId("setup-step-modal"));
    await fireEvent.press(screen.getByTestId("setup-step-model"));
    expect(mockRouter.push.mock.calls.map((call) => call[0])).toEqual([
      "/settings/modal",
      "/settings/providers",
    ]);
    // A step already done is not a button.
    expect(screen.getByTestId("setup-done-github", { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByTestId("setup-step-github").props.accessibilityRole).toBeUndefined();
  });
});
