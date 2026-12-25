import { describe, expect, it, jest } from "@jest/globals";
import type { SessionListRow } from "@oncue/client";
import { fireEvent, render, screen } from "@testing-library/react-native";
import {
  markOf,
  rowExtrasOf,
  SessionListView,
  type SessionListViewProps,
  shortAgo,
} from "./SessionListView";
import { setupSteps, stepsLeftTitle } from "./SetupPanel";
import { IDLE_POLL_MS, pollDelayFor, WORKING_POLL_MS } from "./use-session-list";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");

function row(sessionId: string, overrides: Partial<SessionListRow> = {}): SessionListRow {
  return {
    sessionId,
    title: `Title ${sessionId}`,
    state: "active",
    lastActivityAt: "2026-11-30T11:55:00.000Z",
    createdAt: "2026-11-30T10:00:00.000Z",
    repositoryFullName: "acme/app",
    taskBranch: null,
    waitingForUser: false,
    currentRunId: null,
    currentRunState: null,
    ...overrides,
  };
}

async function show(props: Partial<SessionListViewProps>) {
  const onOpen = jest.fn<(sessionId: string) => void>();
  const onOpenWeb = jest.fn<() => void>();
  await render(
    <SessionListView
      rows={[]}
      setup={null}
      problem={null}
      refreshing={false}
      now={NOW}
      onRefresh={() => undefined}
      onOpen={onOpen}
      onOpenWeb={onOpenWeb}
      {...props}
    />,
  );
  return { onOpen, onOpenWeb };
}

describe("the session list", () => {
  it("groups as the web sidebar does: Working, then one folder per repository, and leaves Archived to search", async () => {
    await show({
      rows: [
        row("busy", { currentRunId: "run_1", currentRunState: "running" }),
        row("other", { repositoryFullName: "acme/site" }),
        row("loose", { repositoryFullName: null }),
        row("old", { state: "archived" }),
      ],
    });
    expect(screen.getByRole("header", { name: "Working" })).toBeTruthy();
    const folders = screen
      .getAllByRole("button")
      .map((button) => button.props.accessibilityLabel)
      .filter((label): label is string => typeof label === "string");
    expect(folders).toEqual(["acme/app", "acme/site", "No repository"]);
    // A working session sits in Working and in its folder, as on the web.
    expect(screen.getAllByText("Title busy")).toHaveLength(2);
    // Archived sessions are found through search and the menu, not on the home list.
    expect(screen.queryByText("Title old")).toBeNull();
    expect(screen.queryByText("Archived")).toBeNull();
    // A folder folds on a tap, and says how many it holds.
    await fireEvent.press(screen.getByLabelText("acme/site"));
    expect(screen.queryByText("Title other")).toBeNull();
    expect(screen.getByLabelText("acme/site, 1 hidden")).toBeTruthy();
  });

  it("marks each row's status in words as well as a glyph", async () => {
    await show({
      rows: [
        row("busy", { currentRunId: "run_1", currentRunState: "running" }),
        row("waiting", { waitingForUser: true, currentRunId: "run_2", currentRunState: "running" }),
        row("done", { currentRunId: "run_3", currentRunState: "failed" }),
        row("quiet"),
      ],
      seen: new Map(),
    });
    expect(screen.getAllByLabelText("Working").length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText("Needs you").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("Failed, not opened yet")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
    // A finished run already seen shows no mark.
    await show({
      rows: [row("done", { currentRunId: "run_3", currentRunState: "failed" })],
      seen: new Map([["done", "run_3"]]),
    });
    expect(screen.queryByLabelText("Failed, not opened yet")).toBeNull();
  });

  it("shows a settled session as its title and when it was last worked on, and opens it on tap", async () => {
    const { onOpen } = await show({ rows: [row("one")] });
    expect(screen.getByText("5m")).toBeTruthy();
    expect(screen.getByText("acme/app")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("session-row-one"));
    expect(onOpen).toHaveBeenCalledWith("one");
  });

  it("says so, centred, when there are no sessions", async () => {
    await show({ rows: [] });
    expect(screen.getByText("No sessions yet")).toBeTruthy();
    expect(screen.getByText("Ask OnCue to build something below.")).toBeTruthy();
  });

  it("says setup is unfinished and offers the web app", async () => {
    const { onOpenWeb } = await show({
      rows: [],
      setup: { kind: "connect_modal", modelConnections: [] },
    });
    expect(screen.getByText("Two steps left")).toBeTruthy();
    expect(screen.queryByText("No sessions yet")).toBeNull();
    await fireEvent.press(screen.getByText("Open in browser"));
    expect(onOpenWeb).toHaveBeenCalledTimes(1);
  });

  it("keeps the saved list when OnCue cannot be reached, and says it", async () => {
    await show({ rows: [row("saved")], problem: "unreachable" });
    expect(screen.getByText("Can't reach OnCue")).toBeTruthy();
    expect(screen.getByText("Title saved")).toBeTruthy();
    await show({ rows: null, problem: "offline" });
    expect(screen.getByText("You're offline")).toBeTruthy();
  });

  it("tells a blocked account why it sees nothing", async () => {
    await show({ rows: null, problem: "blocked" });
    expect(screen.getByText("This account isn't enabled")).toBeTruthy();
  });
});

describe("the list's pace", () => {
  it("reads every few seconds while some run works, and more slowly otherwise", () => {
    expect(pollDelayFor(null)).toBe(IDLE_POLL_MS);
    expect(pollDelayFor([row("a")])).toBe(IDLE_POLL_MS);
    expect(IDLE_POLL_MS).toBeGreaterThan(WORKING_POLL_MS);
    expect(pollDelayFor([row("a", { currentRunId: "r", currentRunState: "running" })])).toBe(
      WORKING_POLL_MS,
    );
  });
});

describe("the list's filters and second lines", () => {
  it("filters to what needs the person and what works, with counts", async () => {
    await show({
      rows: [
        row("busy", { currentRunId: "run_1", currentRunState: "running" }),
        row("waiting", { waitingForUser: true, currentRunId: "run_2", currentRunState: "running" }),
        row("quiet"),
      ],
    });
    await fireEvent.press(screen.getByRole("tab", { name: "Needs you, 1" }));
    expect(screen.getByText("Title waiting")).toBeTruthy();
    expect(screen.queryByText("Title busy")).toBeNull();
    expect(screen.queryByText("Title quiet")).toBeNull();
    await fireEvent.press(screen.getByRole("tab", { name: "Working, 1" }));
    expect(screen.getByText("Title busy")).toBeTruthy();
    expect(screen.queryByText("Title waiting")).toBeNull();
    await fireEvent.press(screen.getByRole("tab", { name: "All" }));
    expect(screen.getByText("Title quiet")).toBeTruthy();
  });

  it("says what a session needs, is doing, or changed, when the list reports it", async () => {
    await show({
      rows: [
        row("waiting", {
          waitingForUser: true,
          currentRunId: "run_2",
          currentRunState: "waiting_for_approval",
          waitingReason: "Run npm install?",
        } as Partial<SessionListRow>),
        row("busy", {
          currentRunId: "run_1",
          currentRunState: "running",
          activity: "Running npm test",
        } as Partial<SessionListRow>),
        row("done", {
          currentRunId: "run_3",
          currentRunState: "verified",
          changes: { files: 2, added: 12, removed: 4 },
        } as Partial<SessionListRow>),
      ],
      seen: new Map(),
    });
    expect(screen.getAllByText("Run npm install?").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Running npm test").length).toBeGreaterThan(0);
    expect(screen.getByText("+12 −4 · 2 files")).toBeTruthy();
  });

  it("shows a session with a waiting reason as needing the person, even when its run has ended", async () => {
    await show({
      rows: [
        // A push ask after the run ended: the run is over and nothing is waiting on a card.
        row("asks", {
          currentRunId: "run_9",
          currentRunState: "completed",
          waitingReason: "Push and open a draft PR?",
        } as Partial<SessionListRow>),
        row("quiet"),
      ],
      seen: new Map([["asks", "run_9"]]),
    });
    expect(screen.getAllByText("Push and open a draft PR?").length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText("Needs you").length).toBeGreaterThan(0);
    await fireEvent.press(screen.getByRole("tab", { name: "Needs you, 1" }));
    expect(screen.getByText("Title asks")).toBeTruthy();
    expect(screen.queryByText("Title quiet")).toBeNull();
  });

  it("reads the extra fields loosely and falls back to nothing", () => {
    expect(rowExtrasOf(row("plain"))).toEqual({
      waitingReason: null,
      activity: null,
      changes: null,
    });
    expect(
      rowExtrasOf({
        ...row("odd"),
        waitingReason: "  ",
        activity: 3,
        changes: { files: 0, additions: 1, deletions: 1 },
      } as unknown as SessionListRow),
    ).toEqual({ waitingReason: null, activity: null, changes: null });
    expect(markOf({ kind: "finished", outcome: "blocked" })).toBe("failed");
    expect(markOf({ kind: "finished", outcome: "cancelled" })).toBe("new");
    expect(shortAgo(NOW - 30_000, NOW)).toBe("now");
    expect(shortAgo(NOW - 3 * 3_600_000, NOW)).toBe("3h");
  });
});

describe("the setup steps", () => {
  it("checks what is connected and names the model key's provider", () => {
    const steps = setupSteps({
      kind: "connect_modal",
      modelConnections: [{ modelConnectionId: "m1", label: "Work key", provider: "openai" }],
    });
    expect(steps.map((step) => [step.key, step.state])).toEqual([
      ["github", "done"],
      ["model", "done"],
      ["modal", "not_yet"],
    ]);
    expect(steps[1]).toMatchObject({ logo: "openai", detail: "OpenAI" });
    // A later provider's key draws the plain disc and its name.
    const meta = setupSteps({
      kind: "connect_modal",
      modelConnections: [{ modelConnectionId: "m2", label: "Muse key", provider: "meta" }],
    });
    expect(meta[1]).toMatchObject({ logo: "meta", detail: "Meta" });
    expect(stepsLeftTitle(steps)).toBe("One step left");
    const stuck = setupSteps({ kind: "github_stuck", reason: "pending_approval" });
    expect(stuck[0]).toMatchObject({
      state: "attention",
      detail: "Waiting for an owner's approval",
    });
    expect(stepsLeftTitle(setupSteps({ kind: "connect_github", installUrl: null }))).toBe(
      "Three steps left",
    );
  });
});
