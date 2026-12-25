/**
 * Search (title, repository, archived, and the archived list alone) and the
 * side menu (counts from the saved list, and where each entry leads).
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { SessionListRow } from "@oncue/client";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import {
  fakeApi,
  listRow,
  NO_PREFERENCES,
  servicesWith,
  withServices,
} from "../screen-harness.test-helper";
import { homeFilter, setHomeFilter } from "./home-filter";
import { MenuScreen, menuCounts } from "./MenuScreen";
import { matchParts, SearchScreen, searchSessions } from "./SearchScreen";

const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };

jest.mock("expo-router", () => ({
  useRouter: () => mockRouter,
}));

const ROWS = [
  listRow("a", { title: "Add a retry helper", lastActivityAt: "2026-11-30T11:00:00.000Z" }),
  listRow("b", {
    title: "Retry failed webhooks",
    repositoryFullName: "acme/widgets",
    lastActivityAt: "2026-11-30T10:00:00.000Z",
  }),
  listRow("c", {
    title: "Drop the old retry wrapper",
    state: "archived",
    lastActivityAt: "2026-11-29T10:00:00.000Z",
  }),
  listRow("d", {
    title: "Tidy the README",
    waitingForUser: true,
    currentRunId: "r",
    currentRunState: "running",
  }),
] as unknown as SessionListRow[];

beforeEach(() => {
  mockRouter.push.mockClear();
  mockRouter.back.mockClear();
});

describe("searching", () => {
  it("finds by title, narrows to a repository, and adds archived sessions only when asked", () => {
    const ids = (options: Parameters<typeof searchSessions>[1]) =>
      searchSessions(ROWS, options).map((session) => session.sessionId);
    const base = { query: "retry", repository: null, includeArchived: false, archivedOnly: false };
    expect(ids(base)).toEqual(["a", "b"]);
    expect(ids({ ...base, repository: "acme/widgets" })).toEqual(["b"]);
    expect(ids({ ...base, includeArchived: true })).toEqual(["a", "b", "c"]);
    expect(ids({ ...base, query: "", archivedOnly: true })).toEqual(["c"]);
  });

  it("marks every match in a title, whatever its case", () => {
    expect(matchParts("Retry the retry", "retry")).toEqual([
      { text: "Retry", match: true },
      { text: " the ", match: false },
      { text: "retry", match: true },
    ]);
    expect(matchParts("Plain", "  ")).toEqual([{ text: "Plain", match: false }]);
  });

  it("searches as the person types, with repository pills and the archived switch", async () => {
    const { api } = fakeApi({
      "GET /api/sessions": { status: 200, body: { sessions: ROWS } },
      "GET /api/sidebar-preferences": { status: 200, body: NO_PREFERENCES },
    });
    const services = await servicesWith(api);
    await render(withServices(services, <SearchScreen repository={null} />));
    await screen.findByText("3 sessions");
    await fireEvent.changeText(screen.getByTestId("search-field"), "retry");
    expect(screen.getByText("2 sessions")).toBeTruthy();
    await fireEvent.press(screen.getByRole("tab", { name: "acme/widgets" }));
    expect(screen.getByText("1 session")).toBeTruthy();
    expect(screen.getByTestId("search-row-b")).toBeTruthy();
    await fireEvent.press(screen.getByRole("tab", { name: "All repositories" }));
    await fireEvent(screen.getByLabelText("Include archived sessions"), "valueChange", true);
    expect(screen.getByText("3 sessions")).toBeTruthy();
    expect(screen.getByText("acme/app · Archived")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("search-row-b"));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: "/sessions/[id]",
      params: { id: "b", title: "Retry failed webhooks", place: "acme/widgets" },
    });
    await fireEvent.press(screen.getByLabelText("Cancel search"));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it("lists archived sessions alone when the menu opens it so, and offers Unarchive", async () => {
    const { api, calls } = fakeApi({
      "GET /api/sessions": { status: 200, body: { sessions: ROWS } },
      "GET /api/sidebar-preferences": { status: 200, body: NO_PREFERENCES },
      "POST /api/sessions/c/unarchive": { status: 200, body: { state: "active" } },
    });
    const services = await servicesWith(api);
    await render(
      withServices(
        services,
        <SearchScreen
          repository={null}
          archivedOnly
          confirm={async () => true}
          tell={() => undefined}
        />,
      ),
    );
    expect(await screen.findByText("1 archived session")).toBeTruthy();
    expect(screen.queryByLabelText("Include archived sessions")).toBeNull();
    await fireEvent(screen.getByTestId("search-row-c"), "longPress", {
      nativeEvent: { pageY: 200 },
    });
    expect(screen.queryByRole("menuitem", { name: "Pin" })).toBeNull();
    await fireEvent.press(screen.getByRole("menuitem", { name: "Unarchive" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual([
        "/api/sessions/c/unarchive",
      ]),
    );
  });

  it("starts in the repository it was opened for", async () => {
    const { api } = fakeApi({
      "GET /api/sessions": { status: 200, body: { sessions: ROWS } },
      "GET /api/sidebar-preferences": { status: 200, body: NO_PREFERENCES },
    });
    await render(withServices(await servicesWith(api), <SearchScreen repository="acme/widgets" />));
    expect(await screen.findByText("1 session")).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "acme/widgets" }).props.accessibilityState,
    ).toMatchObject({
      selected: true,
    });
  });
});

describe("the side menu", () => {
  it("counts what needs the person and each repository's open sessions", () => {
    expect(menuCounts(ROWS)).toEqual({
      needsYou: 1,
      repositories: [
        { name: "acme/app", count: 2 },
        { name: "acme/widgets", count: 1 },
      ],
    });
    expect(menuCounts(null)).toEqual({ needsYou: 0, repositories: [] });
  });

  it("reads its counts from the saved list without a request, and leads where each entry says", async () => {
    const { api, calls } = fakeApi({});
    const services = await servicesWith(api);
    await services.cache.writeSessions(ROWS);
    setHomeFilter("all");
    await render(withServices(services, <MenuScreen />));
    expect(await screen.findByText("acme/widgets")).toBeTruthy();
    expect(screen.getByLabelText("Needs you")).toBeTruthy();

    await fireEvent.press(screen.getByLabelText("Needs you"));
    await waitFor(() => expect(mockRouter.back).toHaveBeenCalledTimes(1));
    expect(homeFilter()).toBe("needs_you");
    expect(calls).toEqual([]);
    setHomeFilter("all");
  });

  it("opens Settings, the archived list, a repository's sessions, the profile, and a new session", async () => {
    for (const [label, href] of [
      ["Settings", "/settings"],
      ["Archived", { pathname: "/search", params: { archived: "only" } }],
      ["acme/app", { pathname: "/search", params: { repo: "acme/app" } }],
      ["Profile and settings", "/settings"],
      ["New Session", "/new"],
    ] as const) {
      mockRouter.push.mockClear();
      const { api } = fakeApi({});
      const services = await servicesWith(api);
      await services.cache.writeSessions(ROWS);
      const view = await render(withServices(services, <MenuScreen />));
      await screen.findByText("acme/app");
      await fireEvent.press(screen.getByLabelText(label));
      await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith(href));
      await view.unmount();
    }
  });

  it("keeps the foot to the profile and New Session, with no workspace line", async () => {
    const { api } = fakeApi({});
    const services = await servicesWith(api);
    await services.cache.writeSessions(ROWS);
    await render(withServices(services, <MenuScreen />));
    await screen.findByText("acme/app");
    expect(screen.queryByText("Your workspace")).toBeNull();
    expect(screen.queryByText(/localhost/)).toBeNull();
    expect(screen.getByLabelText("New Session")).toBeTruthy();
    expect(screen.getByLabelText("OnCue")).toBeTruthy();
  });
});
