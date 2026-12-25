/**
 * The session-details sheets: what each draws from a session's view, which
 * command or route each button sends, and what each says when it is off or
 * refused. The views are the protocol's and the client package's fixtures.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { catalogWithRetired } from "@oncue/client";
import { reviewFixtureEvents, subagentFixtureEvents } from "@oncue/client/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { Alert } from "react-native";
import { SESSION_MENU_OPTIONS } from "../../navigation/Routes";
import { AgentsBody, runningMeta } from "./AgentsScreen";
import { ChangesBody } from "./ChangesScreen";
import { CommandsBody } from "./CommandsScreen";
import { breakdownNote, ContextBody, ContextWithCost, costNote, modelLine } from "./ContextScreen";
import {
  answered,
  fakeDetail,
  fakeServices,
  fixtureView,
  ROW,
  textAnswer,
  viewFrom,
  withServices,
} from "./details.test-helper";
import { diffRowsOf, FileDiffBody, lineNumber } from "./FileDiffScreen";
import { liveView } from "./live-view.test-helper";
import { PreviewBody, previewWords } from "./PreviewScreen";
import { PullRequestBody } from "./PullRequestScreen";
import { SandboxBody, STOP_COPY, sandboxSentence, sandboxWords } from "./SandboxScreen";
import {
  ARCHIVE_RUN_OPEN_COPY,
  archiveFlow,
  branchToCopy,
  DELETE_COPY,
  menuTails,
  SessionMenuBody,
} from "./SessionMenuScreen";

jest.mock("expo-clipboard", () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock("expo-web-browser", () => ({
  openBrowserAsync: jest.fn(async () => ({ type: "opened" })),
  WebBrowserPresentationStyle: { PAGE_SHEET: "pageSheet" },
}));

/** Presses the button an `Alert.alert` offered under `label`. */
function pressAlert(label: string) {
  const call = (Alert.alert as jest.Mock).mock.calls.at(-1) as unknown[];
  const buttons = call[2] as { text: string; onPress?: () => void }[];
  buttons.find((button) => button.text === label)?.onPress?.();
}

beforeEach(() => {
  jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});

const review = () => viewFrom(reviewFixtureEvents({ sessionTree: true }));

describe("the session menu", () => {
  const prefs = answered(200, { preferences: { pins: [], folders: {}, collapsed: [], order: [] } });

  it("lists every view with its tails, and opens a view by its route", async () => {
    const services = fakeServices({ "GET /api/sidebar-preferences": prefs });
    const onOpen = jest.fn();
    const view = fixtureView("good-stream");
    await render(
      withServices(
        services,
        <SessionMenuBody
          detail={fakeDetail(view)}
          onClose={() => undefined}
          onOpen={onOpen}
          onGone={() => undefined}
        />,
      ),
    );
    for (const name of [
      "Changes",
      "Side chat",
      "Pull request",
      "Sandbox",
      "Commands",
      "Terminal",
      "Agents",
      "Preview",
      "Copy branch",
      "Archive",
      "Delete",
    ]) {
      expect(screen.getByRole("menuitem", { name })).toBeTruthy();
    }
    expect(screen.getByText("Draft")).toBeTruthy();
    expect(screen.getByText("Off")).toBeTruthy();
    await fireEvent.press(screen.getByRole("menuitem", { name: "Terminal" }));
    expect(onOpen).toHaveBeenCalledWith("terminal");
    await fireEvent.press(screen.getByRole("menuitem", { name: "Side chat" }));
    expect(onOpen).toHaveBeenCalledWith("side-chat");
    expect(menuTails(view)).toEqual({
      changes: { additions: view.git.additions, deletions: view.git.deletions },
      pullRequest: "Draft",
      sandbox: "Off",
      agents: null,
    });
  });

  it("fades itself in over a route the system presents without a fade, so a quick tap reaches a row", async () => {
    // The system's fade ignores every tap until it ends; the menu's own fade does not.
    expect(SESSION_MENU_OPTIONS).toMatchObject({
      presentation: "transparentModal",
      animation: "none",
    });
    const services = fakeServices({ "GET /api/sidebar-preferences": prefs });
    const onOpen = jest.fn();
    await render(
      withServices(
        services,
        <SessionMenuBody
          detail={fakeDetail(fixtureView("good-stream"))}
          onClose={() => undefined}
          onOpen={onOpen}
          onGone={() => undefined}
        />,
      ),
    );
    expect(screen.getByTestId("session-menu")).toBeTruthy();
    await fireEvent.press(screen.getByRole("menuitem", { name: "Terminal" }));
    expect(onOpen).toHaveBeenCalledWith("terminal");
  });

  it("pins through the sidebar preferences and copies the branch the session named", async () => {
    const saved: unknown[] = [];
    const services = fakeServices({
      "GET /api/sidebar-preferences": prefs,
      "PUT /api/sidebar-preferences": (call) => {
        saved.push(call.body);
        return prefs;
      },
    });
    const onClose = jest.fn();
    await render(
      withServices(
        services,
        <SessionMenuBody
          detail={fakeDetail(fixtureView("good-stream"))}
          onClose={onClose}
          onOpen={() => undefined}
          onGone={() => undefined}
        />,
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Pin" }).props.accessibilityState.disabled).toBe(
        false,
      ),
    );
    await fireEvent.press(screen.getByRole("menuitem", { name: "Pin" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(saved).toHaveLength(1);
    expect((saved[0] as { preferences: { pins: string[] } }).preferences.pins).toEqual([
      "sess_fixture",
    ]);
    expect(branchToCopy(fakeDetail(fixtureView("good-stream")))).toBe("oncue/session-1");
    expect(branchToCopy(fakeDetail(review(), { row: { ...ROW, taskBranch: null } }))).toBeNull();
  });

  it("asks before deleting, says what it erases, and sends nothing on Cancel", async () => {
    const services = fakeServices({
      "GET /api/sidebar-preferences": prefs,
      "DELETE /api/sessions/sess_fixture": answered(202),
    });
    const onGone = jest.fn();
    await render(
      withServices(
        services,
        <SessionMenuBody
          detail={fakeDetail(fixtureView("good-stream"))}
          onClose={() => undefined}
          onOpen={() => undefined}
          onGone={onGone}
        />,
      ),
    );
    await fireEvent.press(screen.getByRole("menuitem", { name: "Delete" }));
    expect(Alert.alert).toHaveBeenCalledWith(
      "Delete this session?",
      DELETE_COPY,
      expect.any(Array),
    );
    pressAlert("Cancel");
    await waitFor(() => expect(services.calls.some((c) => c.method === "DELETE")).toBe(false));
    await fireEvent.press(screen.getByRole("menuitem", { name: "Delete" }));
    pressAlert("Delete");
    await waitFor(() => expect(onGone).toHaveBeenCalled());
    expect(services.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
  });

  it("says so when the delete is refused", async () => {
    const services = fakeServices({
      "GET /api/sidebar-preferences": prefs,
      "DELETE /api/sessions/sess_fixture": answered(502),
    });
    const onGone = jest.fn();
    await render(
      withServices(
        services,
        <SessionMenuBody
          detail={fakeDetail(fixtureView("good-stream"))}
          onClose={() => undefined}
          onOpen={() => undefined}
          onGone={onGone}
        />,
      ),
    );
    await fireEvent.press(screen.getByRole("menuitem", { name: "Delete" }));
    pressAlert("Delete");
    expect(await screen.findByText("OnCue couldn't delete the session. Try again.")).toBeTruthy();
    expect(onGone).not.toHaveBeenCalled();
  });

  it("archives at once, asks first when a run is open, and sends cancelOpenRun only on yes", async () => {
    const bodies: unknown[] = [];
    let first = true;
    const services = fakeServices({
      "POST /api/sessions/sess_fixture/archive": (call) => {
        bodies.push(call.body);
        const answer = first
          ? answered(409, { error: "run_open" })
          : answered(200, { state: "archived" });
        first = false;
        return answer;
      },
    });
    expect(await archiveFlow(services, "sess_fixture", async () => false)).toBe("asked");
    expect(bodies).toEqual([{ cancelOpenRun: false }]);
    first = true;
    expect(await archiveFlow(services, "sess_fixture", async () => true)).toBe("done");
    expect(bodies.slice(1)).toEqual([{ cancelOpenRun: false }, { cancelOpenRun: true }]);
    const plain = fakeServices({
      "POST /api/sessions/sess_fixture/archive": answered(200, { state: "archived" }),
    });
    const ask = jest.fn(async () => true);
    expect(await archiveFlow(plain, "sess_fixture", ask)).toBe("done");
    expect(ask).not.toHaveBeenCalled();
    const down = fakeServices();
    expect(await archiveFlow(down, "sess_fixture", ask)).toBe("failed");
  });

  it("asks in the browser's words when the Worker says a run is open", async () => {
    const services = fakeServices({
      "GET /api/sidebar-preferences": prefs,
      "POST /api/sessions/sess_fixture/archive": answered(409, { error: "run_open" }),
    });
    await render(
      withServices(
        services,
        <SessionMenuBody
          detail={fakeDetail(fixtureView("good-stream"))}
          onClose={() => undefined}
          onOpen={() => undefined}
          onGone={() => undefined}
        />,
      ),
    );
    await fireEvent.press(screen.getByRole("menuitem", { name: "Archive" }));
    await waitFor(() =>
      expect(Alert.alert).toHaveBeenCalledWith(
        "Archive while it works?",
        ARCHIVE_RUN_OPEN_COPY,
        expect.any(Array),
      ),
    );
  });
});

describe("Changes", () => {
  it("lists the changed files with their counts, the checks, and the buttons' reasons", async () => {
    const services = fakeServices();
    const detail = fakeDetail(review());
    await render(
      withServices(services, <ChangesBody detail={detail} onOpenFile={() => undefined} />),
    );
    expect(screen.getByText("page.tsx")).toBeTruthy();
    expect(screen.getByText("NEW")).toBeTruthy();
    expect(screen.getByText("DELETED")).toBeTruthy();
    expect(screen.getByLabelText("lib/retry.ts, added, 4 added, 0 removed")).toBeTruthy();
    expect(screen.getByText("Checks passed on the latest change")).toBeTruthy();
    // The review fixture's sandbox never started, so Push says why it is off.
    expect(screen.getByTestId("push-off").props.children).toBe(
      "The sandbox has stopped. Send a message to start it, then push.",
    );
  });

  it("opens a file, sends Run checks once the run ended, and retries one not sent", async () => {
    const services = fakeServices();
    const onOpenFile = jest.fn();
    const states = new Map();
    const detail = fakeDetail(review(), { states });
    const { rerender } = await render(
      withServices(services, <ChangesBody detail={detail} onOpenFile={onOpenFile} />),
    );
    await fireEvent.press(screen.getByLabelText(/^README\.md,/));
    expect(onOpenFile).toHaveBeenCalledWith("README.md");
    await fireEvent.press(screen.getByRole("button", { name: "Run checks" }));
    expect(detail.sent.map((action) => action.key)).toEqual(["checks:run_2"]);
    expect(detail.sent[0]?.build("cmd_x")).toMatchObject({ type: "run.start" });
    states.set("checks:run_2", { kind: "not_sent", commandId: "cmd_x", why: "no_connection" });
    await rerender(
      withServices(services, <ChangesBody detail={{ ...detail }} onOpenFile={onOpenFile} />),
    );
    expect(screen.getByText("Not sent: OnCue is reconnecting. Tap to try again.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Run checks" }));
    expect(detail.retried).toEqual(["checks:run_2"]);
  });

  it("lists every file of the repository from the tree listing, the changed ones marked", async () => {
    const services = fakeServices(
      {},
      {
        "/api/sessions/sess_fixture/artifacts/art_session_tree": textAnswer(
          "app/page.tsx\nlib/retry.ts\nsrc/untouched.ts\n",
        ),
      },
    );
    await render(
      withServices(
        services,
        <ChangesBody detail={fakeDetail(review())} onOpenFile={() => undefined} />,
      ),
    );
    await fireEvent.press(screen.getByRole("tab", { name: "All files" }));
    expect(await screen.findByLabelText("src/untouched.ts, unchanged")).toBeTruthy();
    expect(screen.queryByText("README.md")).toBeNull();
  });

  it("says when nothing changed yet", async () => {
    await render(
      withServices(
        fakeServices(),
        <ChangesBody detail={fakeDetail(viewFrom([]))} onOpenFile={() => undefined} />,
      ),
    );
    expect(screen.getByText("No changes yet")).toBeTruthy();
  });
});

describe("a file's diff", () => {
  it("draws hunks with line numbers and signs, and moves to the neighbouring files", async () => {
    const onOpenFile = jest.fn();
    await render(
      withServices(
        fakeServices(),
        <FileDiffBody detail={fakeDetail(review())} path="lib/retry.ts" onOpenFile={onOpenFile} />,
      ),
    );
    expect(screen.getByText("retry.ts")).toBeTruthy();
    expect(screen.getByTestId("diff-lines")).toBeTruthy();
    expect(screen.getAllByText(/^\+ /).length).toBeGreaterThan(0);
    await fireEvent.press(screen.getByRole("button", { name: "Previous file" }));
    expect(onOpenFile).toHaveBeenLastCalledWith("app/page.tsx");
    await fireEvent.press(screen.getByRole("button", { name: "Next file" }));
    expect(onOpenFile).toHaveBeenLastCalledWith("lib/old.ts");
  });

  it("numbers a removed line by the old file, and every other by the new", () => {
    const view = review();
    const patch =
      view.git.sessionDiff?.body.kind === "inline" ? view.git.sessionDiff.body.patch : "";
    expect(patch.length).toBeGreaterThan(0);
    const rows = diffRowsOf(
      // The first file of the session diff.
      require("@oncue/client").parseUnifiedDiff(patch)[0],
    );
    expect(rows[0]).toMatchObject({ kind: "hunk" });
    for (const row of rows) {
      if (row.kind === "line") {
        expect(lineNumber(row.line)).toBe(
          row.line.kind === "removed" ? row.line.oldNumber : row.line.newNumber,
        );
      }
    }
  });

  it("shows a file the session left alone as the base commit has it", async () => {
    const services = fakeServices(
      {},
      {
        "/api/sessions/sess_fixture/files?path=src%2Funtouched.ts": textAnswer("one\ntwo\n", {
          "x-oncue-file-kind": "text",
        }),
      },
    );
    await render(
      withServices(
        services,
        <FileDiffBody
          detail={fakeDetail(review())}
          path="src/untouched.ts"
          onOpenFile={() => undefined}
        />,
      ),
    );
    expect(await screen.findByText("two")).toBeTruthy();
    expect(
      screen.getByText("Unchanged in this session. Shown as the base commit has it."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Next file" })).toBeNull();
  });

  it("says when the base file can't be read", async () => {
    await render(
      withServices(
        fakeServices(),
        <FileDiffBody
          detail={fakeDetail(review())}
          path="src/gone.ts"
          onOpenFile={() => undefined}
        />,
      ),
    );
    expect(
      await screen.findByLabelText(
        "Can't show this file. OnCue couldn't be reached. Check the connection and try again.",
      ),
    ).toBeTruthy();
  });
});

describe("Pull request", () => {
  it("shows the branch, the pull request, and opens it on GitHub", async () => {
    const open = jest.fn();
    await render(
      withServices(
        fakeServices(),
        <PullRequestBody detail={fakeDetail(fixtureView("good-stream"))} open={open} />,
      ),
    );
    expect(screen.getByText("oncue/session-1 → main")).toBeTruthy();
    expect(screen.getByText("Draft")).toBeTruthy();
    expect(screen.getByText("#42")).toBeTruthy();
    expect(screen.getByText("Fix the failing unit test")).toBeTruthy();
    expect(screen.getByText("No comments yet")).toBeTruthy();
    await fireEvent.press(screen.getByRole("link", { name: "Open pull request 42 on GitHub" }));
    expect(open).toHaveBeenCalledWith("https://github.com/example/repo/pull/42");
    // A pull request exists, so Create draft PR is not offered; the stopped sandbox holds Push.
    expect(screen.queryByRole("button", { name: "Create draft PR" })).toBeNull();
    expect(screen.getByTestId("git-off").props.children).toBe(
      "The sandbox has stopped. Send a message to start it, then push.",
    );
  });

  it("sends Push and Create draft PR with a live sandbox, and shows the object's refusal", async () => {
    const states = new Map();
    const detail = fakeDetail(liveView(), { states });
    const view = detail.view;
    // Without a pull request, both buttons are offered.
    const noPr = { ...detail, view: { ...view, git: { ...view.git, pullRequest: null } } };
    await render(withServices(fakeServices(), <PullRequestBody detail={noPr} />));
    await fireEvent.press(screen.getByRole("button", { name: "Push" }));
    await fireEvent.press(screen.getByRole("button", { name: "Create draft PR" }));
    expect(detail.sent.map((action) => action.key)).toEqual(["git:push:plain", "git:pull_request"]);
    expect(detail.sent[1]?.build("cmd_pr")).toMatchObject({ type: "pull_request.open" });
    states.set("git:push:plain", {
      kind: "failed",
      commandId: "cmd_1",
      reason: "policy",
      detail: "pushing is off for this session",
    });
    await render(withServices(fakeServices(), <PullRequestBody detail={{ ...noPr }} />));
    expect(screen.getByText("Not accepted: pushing is off for this session.")).toBeTruthy();
  });
});

describe("Sandbox", () => {
  it("says how a stopped sandbox ended and offers no controls", async () => {
    const view = fixtureView("good-stream");
    await render(withServices(fakeServices(), <SandboxBody detail={fakeDetail(view)} />));
    expect(screen.getByTestId("sandbox-state").props.children).toBe("Stopped after going idle");
    expect(screen.queryByRole("button", { name: "Stop sandbox" })).toBeNull();
    expect(sandboxWords(view)).toBe("Stopped after going idle");
  });

  it("keeps a live sandbox running for an hour, and stops it only after asking", async () => {
    const services = fakeServices({
      "POST /api/sessions/sess_fixture/sandbox/keep-alive": answered(200, {
        expiresAt: "2026-09-02T01:00:00.000Z",
      }),
      "POST /api/sessions/sess_fixture/sandbox/stop": answered(202, { state: "stopping" }),
    });
    const view = liveView({ connect: false });
    await render(withServices(services, <SandboxBody detail={fakeDetail(view)} />));
    expect(sandboxWords(view)).toBe("Idle");
    expect(sandboxSentence(view, Date.parse("2026-09-02T00:05:00.000Z"))).toBe(
      "Stops after 20 idle minutes. Work is saved first.",
    );
    await fireEvent.press(screen.getByRole("button", { name: "Keep running for an hour" }));
    expect(await screen.findByText(/^Kept running until/)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Stop sandbox" }));
    expect(Alert.alert).toHaveBeenCalledWith("Stop this sandbox?", STOP_COPY, expect.any(Array));
    expect(services.calls.some((call) => call.path.endsWith("/sandbox/stop"))).toBe(false);
    pressAlert("Stop sandbox");
    await waitFor(() =>
      expect(services.calls.filter((call) => call.path.endsWith("/sandbox/stop"))).toHaveLength(1),
    );
  });

  it("shows the network preset and changes the repository's", async () => {
    const repository = {
      repositoryConnectionId: "repo_1",
      fullName: "acme/api",
      defaultBranch: "main",
      status: "verified",
      removedAt: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      egress: { preset: "all_public_https", extraHosts: [], updatedAt: null },
    };
    const services = fakeServices({
      "GET /api/repositories": answered(200, { repositories: [repository] }),
      "PUT /api/repositories/repo_1/egress": answered(200, {
        repository: { ...repository, egress: { preset: "none", extraHosts: [], updatedAt: null } },
      }),
    });
    await render(withServices(services, <SandboxBody detail={fakeDetail(liveView())} />));
    const row = await screen.findByLabelText(
      "Network: All public HTTPS. Change for this repository",
    );
    await waitFor(() => expect(row.props.accessibilityState?.disabled ?? false).toBe(false));
    await fireEvent.press(row);
    pressAlert("None");
    await waitFor(() =>
      expect(services.calls.find((call) => call.method === "PUT")?.body).toEqual({
        preset: "none",
        extraHosts: [],
      }),
    );
  });

  it("keeps the repository's listed hosts when the preset changes away and back", async () => {
    const hosts = ["api.example.com", "*.cdn.example.com"];
    const repository = {
      repositoryConnectionId: "repo_1",
      fullName: "acme/api",
      defaultBranch: "main",
      status: "verified",
      removedAt: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      egress: { preset: "package_managers", extraHosts: hosts, updatedAt: null },
    };
    const services = fakeServices({
      "GET /api/repositories": answered(200, { repositories: [repository] }),
      "PUT /api/repositories/repo_1/egress": answered(200, {
        repository: {
          ...repository,
          egress: { preset: "none", extraHosts: hosts, updatedAt: "t" },
        },
      }),
    });
    await render(withServices(services, <SandboxBody detail={fakeDetail(liveView())} />));
    const row = await screen.findByLabelText(/^Network: .* Change for this repository$/);
    await waitFor(() => expect(row.props.accessibilityState?.disabled ?? false).toBe(false));
    await fireEvent.press(row);
    pressAlert("None");
    const puts = () => services.calls.filter((call) => call.method === "PUT");
    await waitFor(() => expect(puts()).toHaveLength(1));
    await waitFor(() => expect(row.props.accessibilityState?.disabled ?? false).toBe(false));
    await fireEvent.press(row);
    pressAlert("Package managers");
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts().map((call) => call.body)).toEqual([
      { preset: "none", extraHosts: hosts },
      { preset: "package_managers", extraHosts: hosts },
    ]);
  });
});

describe("Commands", () => {
  it("lists what ran with how it ended, and opens to its output", async () => {
    await render(<CommandsBody detail={fakeDetail(fixtureView("good-stream"))} />);
    expect(screen.getByText("pnpm test")).toBeTruthy();
    expect(screen.getByText("unit tests")).toBeTruthy();
    expect(screen.getByText("Passed · 4s")).toBeTruthy();
    const line = () =>
      screen.getAllByTestId("command-line").find((node) => node.props.children === "unit tests");
    expect(line()?.props.numberOfLines).toBe(1);
    await fireEvent.press(screen.getByRole("button", { name: /^unit tests,/ }));
    expect(screen.getByTestId("command-output")).toBeTruthy();
    // Opened, the whole command shows, not only its first line.
    expect(line()?.props.numberOfLines).toBeUndefined();
  });

  it("says when nothing has run", async () => {
    await render(<CommandsBody detail={fakeDetail(viewFrom([]))} />);
    expect(screen.getByText("Nothing has run yet")).toBeTruthy();
  });
});

describe("Agents", () => {
  const agents = () => viewFrom(subagentFixtureEvents());

  it("lists running and finished helpers, and stops one", async () => {
    const detail = fakeDetail(agents());
    await render(<AgentsBody detail={detail} />);
    expect(screen.getByText("Review recent pull requests")).toBeTruthy();
    expect(screen.getByText("Read the deployment notes")).toBeTruthy();
    expect(screen.getByText("Check the flaky test")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Stop" }));
    expect(detail.sent.map((action) => action.key)).toEqual(["agent-stop:ses_running"]);
    expect(detail.sent[0]?.build("cmd_stop")).toMatchObject({
      type: "agent.stop",
      payload: { agentId: "ses_running" },
    });
  });

  it("reads Stopping once the object accepted the stop, and says a refusal", async () => {
    const states = new Map();
    states.set("agent-stop:ses_running", { kind: "sent", commandId: "cmd_stop" });
    await render(<AgentsBody detail={fakeDetail(agents(), { states })} />);
    expect(screen.getByRole("button", { name: "Stopping" }).props.accessibilityState.disabled).toBe(
      true,
    );
    states.set("agent-stop:ses_running", {
      kind: "failed",
      commandId: "cmd_stop",
      reason: "state",
      detail: "the subagent already ended",
    });
    await render(<AgentsBody detail={fakeDetail(agents(), { states })} />);
    expect(screen.getByText("Not accepted: the subagent already ended.")).toBeTruthy();
  });

  it("opens a finished helper to its prompt", async () => {
    await render(<AgentsBody detail={fakeDetail(agents())} />);
    await fireEvent.press(
      screen.getByRole("button", { name: "Read the deployment notes, Completed" }),
    );
    expect(screen.getByText("Prompt")).toBeTruthy();
    const view = agents();
    const running = view.agents.get("ses_running" as never);
    expect(running === undefined ? "" : runningMeta(view, running, Date.now())).toMatch(
      /^General · /,
    );
  });

  it("says when the session started none", async () => {
    await render(<AgentsBody detail={fakeDetail(viewFrom([]))} />);
    expect(screen.getByText("No agents yet")).toBeTruthy();
  });
});

describe("Context", () => {
  it("shows the size of the window, the model, and why there is no breakdown", async () => {
    const view = fixtureView("good-stream");
    await render(
      withServices(fakeServices(), <ContextBody detail={fakeDetail(view)} catalog={undefined} />),
    );
    expect(screen.getByTestId("context-size").props.children).toBe("1.2k of 200k");
    expect(screen.getByText("No breakdown for this answer.")).toBeTruthy();
    expect(screen.getByTestId("context-cost").props.children).toBe("No estimate");
    expect(modelLine(view, undefined)).toBe("Sonnet 4.5");
  });

  it("prices a retired model's answers from the retired rows the setup carried", async () => {
    // The fixture's session ran on Sonnet 4.5, which its provider has since retired.
    const view = fixtureView("good-stream");
    const retired = {
      modelId: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      contextWindow: 200_000,
      effort: null,
      defaultEffort: null,
      price: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 },
      status: "history_only" as const,
      recommended: false,
    };
    const catalog = catalogWithRetired({ anthropic: [], openai: [] }, { anthropic: [retired] });
    await render(
      withServices(fakeServices(), <ContextBody detail={fakeDetail(view)} catalog={catalog} />),
    );
    expect(screen.getByTestId("context-cost").props.children).not.toBe("No estimate");
  });

  it("says nothing is measured before the first answer", async () => {
    await render(
      withServices(
        fakeServices(),
        <ContextBody detail={fakeDetail(viewFrom([]))} catalog={undefined} />,
      ),
    );
    expect(screen.getByText("Nothing yet")).toBeTruthy();
    expect(
      breakdownNote({
        used: null,
        window: null,
        breakdown: { kind: "pending" },
      } as never),
    ).toBe("Breakdown appears after the next answer.");
  });
});

describe("Context's stored cost", () => {
  /** The fixture's session with a ledger begun, as `usage.updated` states it. */
  const SINCE = "2026-12-03T10:00:00.000Z";
  const withLedger = () => ({
    ...fixtureView("good-stream"),
    usage: {
      since: SINCE,
      models: [
        {
          provider: "anthropic",
          modelId: "claude-sonnet-4-5",
          calls: 2,
          interruptedCalls: 0,
          longContextCalls: 0,
          tokens: {
            inputTokens: 10,
            outputTokens: 10,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
          },
          cacheWrite1hTokens: 0,
        },
      ],
    },
  });

  it("reads the session's cost route and shows the broker's figure in place of the estimate", async () => {
    const services = fakeServices({
      "GET /api/sessions/sess_fixture/cost": answered(200, {
        cost: {
          since: SINCE,
          totalNanoUsd: 1_230_000_000,
          partial: true,
          models: [
            {
              provider: "anthropic",
              modelId: "claude-sonnet-4-5",
              costNanoUsd: 1_000_000_000,
              pricedCalls: 1,
              unpricedCalls: 0,
              priceFrom: "2026-01-01",
              estimate: { calls: 1, nanoUsd: 230_000_000, longContextCalls: 0 },
            },
          ],
        },
      }),
    });
    await render(
      withServices(
        services,
        <ContextWithCost detail={fakeDetail(withLedger())} catalog={undefined} />,
      ),
    );
    await waitFor(() => expect(screen.getByTestId("context-cost").props.children).toBe("$1.23"));
    // The fixture's answers from before the ledger have no catalog price here, so it runs low.
    expect(
      screen.getByText(
        "Model tokens at list prices, each call priced when it ended, and it runs low. One call from before costs were stored is estimated. Modal's compute is not in it, and the provider's bill is the record.",
      ),
    ).toBeTruthy();
    expect(services.calls.filter((call) => call.path.endsWith("/cost"))).toHaveLength(1);
  });

  it("keeps its own estimate against an older Worker that has no cost route", async () => {
    const services = fakeServices({
      "GET /api/sessions/sess_fixture/cost": answered(404, { error: "not found" }),
    });
    await render(
      withServices(
        services,
        <ContextWithCost detail={fakeDetail(withLedger())} catalog={undefined} />,
      ),
    );
    await waitFor(() =>
      expect(services.calls.some((call) => call.path.endsWith("/cost"))).toBe(true),
    );
    // No catalog price for the ledger's model, so the estimate has no figure, as before.
    expect(screen.getByTestId("context-cost").props.children).toBe("No estimate");
  });

  it("words each kind of cost and its caveats", () => {
    const base = {
      costStored: false,
      costEstimatedCalls: 0,
      costLow: false,
      costPartial: false,
    } as const;
    expect(costNote(base as never)).toBe(
      "An estimate of model tokens at list prices. Modal's compute is not in it, and the provider's bill is the record.",
    );
    expect(costNote({ ...base, costPartial: true } as never)).toBe(
      "An estimate of model tokens at list prices, and it runs low. Modal's compute is not in it, and the provider's bill is the record.",
    );
    expect(
      costNote({ ...base, costStored: true, costEstimatedCalls: 3, costLow: true } as never),
    ).toBe(
      "Model tokens at list prices, each call priced when it ended, and it runs low. 3 calls from before costs were stored are estimated. Modal's compute is not in it, and the provider's bill is the record.",
    );
  });
});

describe("Preview", () => {
  it("says the sandbox stopped and offers nothing to open", async () => {
    await render(
      withServices(fakeServices(), <PreviewBody detail={fakeDetail(fixtureView("good-stream"))} />),
    );
    expect(screen.getByText("The sandbox has stopped")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open the app" })).toBeNull();
  });

  it("opens the running app through a fresh ticket in the in-app browser", async () => {
    const view = liveView();
    const ready = {
      ...view,
      preview: {
        generation: view.sandbox.generation,
        relay: "listening",
        declared: true,
        port: 5173,
        app: {
          state: "ready",
          port: 5173,
          at: "2026-09-02T00:02:00.000Z",
          reason: null,
          exitCode: null,
          outputTail: null,
        },
      },
    } as never;
    const bodies: unknown[] = [];
    const services = fakeServices({
      "POST /api/sessions/sess_fixture/preview/ticket": (call) => {
        bodies.push(call.body);
        return answered(200, {
          url: "https://p-1.example.test/__oncue/enter?ticket=abc",
          generation: 1,
        });
      },
    });
    const open = jest.fn(async (_url: string) => undefined);
    const detail = fakeDetail(ready);
    await render(withServices(services, <PreviewBody detail={detail} open={open} />));
    expect(screen.getByText("Your app is running on port 5173")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Open the app" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("https://p-1.example.test/__oncue/enter?ticket=abc"),
    );
    expect(bodies).toEqual([{ mode: "tab", path: "/" }]);
    await fireEvent.press(screen.getByRole("button", { name: "Stop the app" }));
    expect(detail.sent.map((action) => action.key)).toEqual(["app-stop"]);
  });

  it("starts a declared app once when the sheet opens, and says a refused ticket", async () => {
    const view = liveView();
    const idle = {
      ...view,
      preview: {
        generation: view.sandbox.generation,
        relay: "listening",
        declared: true,
        port: 5173,
        app: null,
      },
    } as never;
    const detail = fakeDetail(idle);
    const { rerender } = await render(
      withServices(fakeServices(), <PreviewBody detail={detail} />),
    );
    await rerender(withServices(fakeServices(), <PreviewBody detail={{ ...detail }} />));
    expect(detail.sent.map((action) => action.key)).toEqual(["app-start"]);
    expect(previewWords({ kind: "not_declared" }).title).toBe(
      "This repository doesn't say how to start its app",
    );
  });
});
