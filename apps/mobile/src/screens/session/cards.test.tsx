/**
 * The cards above the composer, with the real command ledger: each answer is
 * the command the web sends, a card shows its whole detail before it is
 * answered, a refusal or a lost answer gives the buttons back with the
 * reason, a retry writes the same command under the same id, and a card
 * answered elsewhere goes when its event arrives.
 */
import { describe, expect, it, jest } from "@jest/globals";
import type { ConnectionState } from "@oncue/client";
import type { SessionView } from "@oncue/protocol";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { DecisionDock } from "./DecisionDock";
import { type DecisionContext, decisionOf } from "./decisions";
import {
  answered,
  type FakeLink,
  fakeLink,
  fixture,
  ManualTimers,
  viewOf,
  WithActions,
  withEvent,
} from "./harness.test-helper";

const CONTEXT: DecisionContext = {
  sandboxLive: true,
  runConnection: "active",
  hasRepository: true,
  existingBranch: false,
  offerDismissed: () => false,
  switching: false,
};

type Handlers = {
  readonly onOtherModel?: () => void;
  readonly onReplaceKey?: () => void;
  readonly onNotNow?: (key: string) => void;
};

function Dock(props: {
  readonly view: SessionView;
  readonly connection: ConnectionState;
  readonly link: FakeLink;
  readonly timers: ManualTimers;
  readonly context?: Partial<DecisionContext>;
  readonly handlers?: Handlers;
  readonly repository?: string | null;
}) {
  const context = { ...CONTEXT, ...props.context };
  return (
    <WithActions
      view={props.view}
      connection={props.connection}
      link={props.link}
      timers={props.timers}
    >
      {(actions) => (
        <DecisionDock
          decision={decisionOf(props.view, context)}
          view={props.view}
          actions={actions}
          sandboxLive={context.sandboxLive}
          connection={context.runConnection}
          offersAnotherModel
          repository={props.repository === undefined ? "acme/app" : props.repository}
          existingBranch={false}
          onOtherModel={props.handlers?.onOtherModel ?? (() => undefined)}
          onReplaceKey={props.handlers?.onReplaceKey ?? (() => undefined)}
          onNotNow={props.handlers?.onNotNow ?? (() => undefined)}
        />
      )}
    </WithActions>
  );
}

async function show(
  view: SessionView,
  options: {
    link?: FakeLink;
    context?: Partial<DecisionContext>;
    handlers?: Handlers;
    repository?: string | null;
  } = {},
) {
  const link = options.link ?? fakeLink();
  const timers = new ManualTimers();
  const drawn = (next: SessionView, connection: ConnectionState = "live") => (
    <Dock
      view={next}
      connection={connection}
      link={link}
      timers={timers}
      {...(options.context === undefined ? {} : { context: options.context })}
      {...(options.handlers === undefined ? {} : { handlers: options.handlers })}
      {...(options.repository === undefined ? {} : { repository: options.repository })}
    />
  );
  const result = await render(drawn(view));
  return {
    link,
    timers,
    rerender: (next: SessionView, connection?: ConnectionState) =>
      result.rerender(drawn(next, connection)),
  };
}

const OUTSIDE = viewOf(fixture("permission-flow", 9));
const SECRET = viewOf(fixture("permission-flow", 14));

describe("the permission card", () => {
  it("shows the whole path and the agent's reason before any answer, and allows once", async () => {
    const { link } = await show(OUTSIDE);
    expect(screen.getByText("Read /etc/hosts, outside the project")).toBeTruthy();
    expect(screen.getByText("/etc/hosts")).toBeTruthy();
    expect(screen.getByText(/path outside the repository/)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    expect(link.written).toHaveLength(1);
    expect(link.written[0]).toMatchObject({
      type: "approval.resolve",
      commandId: "cmd_1",
      runId: "run_1",
      payload: { approvalId: "apr_outside", decision: "approved", scope: "once" },
    });
  });

  it("allows for the session or always, and denies with no scope", async () => {
    for (const [label, payload] of [
      ["Allow for this session", { decision: "approved", scope: "session" }],
      ["Always allow", { decision: "approved", scope: "always" }],
      ["Deny", { decision: "rejected" }],
    ] as const) {
      const { link } = await show(OUTSIDE);
      await fireEvent.press(screen.getByRole("button", { name: label }));
      expect(link.written[0]?.payload).toEqual({ approvalId: "apr_outside", ...payload });
    }
  });

  it("offers a secret file only once or deny", async () => {
    await show(SECRET);
    expect(screen.getByText(".env")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow for this session" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Always allow" })).toBeNull();
  });

  it("sends one answer while it is out, and gives the buttons back with the refusal", async () => {
    const { link, rerender } = await show(OUTSIDE);
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    await fireEvent.press(screen.getByRole("button", { name: "Deny" }));
    expect(link.written).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Deny" }).props.accessibilityState.disabled).toBe(
      true,
    );
    await rerender(
      answered(OUTSIDE, [{ id: "cmd_1", state: "rejected", detail: "the ask expired" }]),
    );
    expect(screen.getByText("Not accepted: the ask expired.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" }).props.accessibilityState.disabled).toBe(
      false,
    );
  });

  it("says an answer was not sent while the link is down, and Try again writes it once under its id", async () => {
    const link = fakeLink(false);
    const { rerender } = await show(OUTSIDE, { link });
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    expect(link.written).toHaveLength(0);
    expect(screen.getByText(/Not sent: OnCue is reconnecting/)).toBeTruthy();
    // The link comes back: nothing is written by itself.
    link.open = true;
    await rerender(OUTSIDE, "caught_up");
    expect(link.written).toHaveLength(0);
    await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
    expect(link.written).toHaveLength(1);
    expect(link.written[0]?.commandId).toBe("cmd_1");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("goes when the ask is answered elsewhere, and the next ask starts fresh", async () => {
    const { rerender } = await show(OUTSIDE);
    expect(screen.getByTestId("permission-card")).toBeTruthy();
    // The browser answered: the object's event arrives.
    await rerender(viewOf(fixture("permission-flow", 10)));
    expect(screen.queryByTestId("permission-card")).toBeNull();
    await rerender(SECRET);
    expect(screen.getByText("Read .env, a secret file")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Allow once" }).props.accessibilityState.disabled,
    ).toBe(false);
  });
});

describe("a card that waits", () => {
  const PARKED = withEvent(OUTSIDE, "run.paused", {
    reason: "idle_stop",
    detail: "",
    checkpointId: null,
  });

  it("says it waits for the person, with no deadline", async () => {
    await show(OUTSIDE);
    expect(screen.getByTestId("permission-wait").props.children).toBe(
      "Files outside the project · Waiting for you",
    );
    expect(screen.queryByText(/Denied if not answered/)).toBeNull();
    expect(screen.queryByTestId("permission-no-repository")).toBeNull();
  });

  it("says the sandbox stopped once the run parked, and still takes the answer", async () => {
    const { link } = await show(PARKED);
    expect(screen.getByTestId("permission-wait").props.children).toBe(
      "Files outside the project · The sandbox has stopped. Answering starts it again.",
    );
    await fireEvent.press(screen.getByRole("button", { name: "Allow once" }));
    expect(link.written[0]).toMatchObject({
      type: "approval.resolve",
      payload: { approvalId: "apr_outside", decision: "approved", scope: "once" },
    });
  });

  it("warns a session with no repository that a stop loses its files", async () => {
    await show(OUTSIDE, { repository: null });
    expect(screen.getByTestId("permission-no-repository").props.children).toBe(
      "This session has no repository, so if the sandbox stops while this waits, its files are lost.",
    );
  });

  it("goes, buttons and all, once it ends without an answer", async () => {
    const { rerender } = await show(OUTSIDE);
    await rerender(
      withEvent(OUTSIDE, "approval.expired", { approvalId: "apr_outside", effect: "tool_denied" }),
    );
    expect(screen.queryByTestId("permission-card")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  });
});

describe("the other approvals", () => {
  const PUSH = viewOf(fixture("approval-flow", 8));

  it("shows what it is for, its target and scope, and approves or denies", async () => {
    const { link } = await show(PUSH);
    expect(screen.getByText("Push one commit to oncue/session-1.")).toBeTruthy();
    expect(screen.getByText("github:example/repo")).toBeTruthy();
    expect(screen.getByText("One push to the task branch.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Approve" }));
    expect(link.written[0]).toMatchObject({
      type: "approval.resolve",
      payload: { approvalId: "apr_1", decision: "approved" },
    });
  });

  it("waits with no deadline, and says so once the sandbox stopped", async () => {
    const { rerender } = await show(PUSH);
    expect(screen.getByTestId("approval-wait").props.children).toBe("Waiting for you");
    expect(screen.queryByText(/Expires/)).toBeNull();
    await rerender(
      withEvent(PUSH, "run.paused", { reason: "idle_stop", detail: "", checkpointId: null }),
    );
    expect(screen.getByTestId("approval-wait").props.children).toBe(
      "The sandbox has stopped. Answering starts it again.",
    );
  });
});

describe("the question card", () => {
  const ASKED = viewOf(fixture("question-flow", 8));

  it("answers with the chosen choice", async () => {
    const { link } = await show(ASKED);
    expect(screen.getByText("Which database should the service use?")).toBeTruthy();
    expect(screen.getByText("Relational, already in the stack.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("radio", { name: "Postgres" }));
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(link.written[0]).toMatchObject({
      type: "question.resolve",
      runId: "run_1",
      payload: { action: "answer", questionId: "qst_1", answers: [["Postgres"]] },
    });
  });

  it("takes a typed answer in place of a choice, skips, and dismisses", async () => {
    let shown = await show(ASKED);
    await fireEvent.press(screen.getByRole("radio", { name: "SQLite" }));
    await fireEvent.changeText(screen.getByLabelText("Your own answer"), "DuckDB");
    expect(screen.getByRole("radio", { name: "SQLite" }).props.accessibilityState.checked).toBe(
      false,
    );
    await fireEvent.press(screen.getByRole("button", { name: "Send" }));
    expect(shown.link.written[0]?.payload).toMatchObject({ answers: [["DuckDB"]] });

    shown = await show(ASKED);
    await fireEvent.press(screen.getByRole("radio", { name: "Postgres" }));
    await fireEvent.press(screen.getByRole("button", { name: "Skip" }));
    expect(shown.link.written[0]?.payload).toMatchObject({ action: "answer", answers: [[]] });

    shown = await show(ASKED);
    await fireEvent.press(screen.getByRole("button", { name: "Dismiss the question" }));
    expect(shown.link.written[0]?.payload).toEqual({ action: "dismiss", questionId: "qst_1" });
  });

  it("goes when the question is answered elsewhere", async () => {
    const { rerender } = await show(ASKED);
    expect(screen.getByTestId("question-card")).toBeTruthy();
    await rerender(viewOf(fixture("question-flow", 9)));
    expect(screen.queryByTestId("question-card")).toBeNull();
  });

  it("waits in front of a permission ask, which shows once the question is settled", () => {
    const question = viewOf(fixture("question-flow", 8));
    expect(decisionOf(question, CONTEXT)?.kind).toBe("question");
    expect(decisionOf(OUTSIDE, CONTEXT)?.kind).toBe("permission");
  });
});

describe("the stopped card", () => {
  const RUNNING = viewOf(fixture("good-stream", 13));
  const REJECTED = withEvent(RUNNING, "run.paused", {
    reason: "model_failure",
    detail: "Model request failed: authentication_failed",
    modelFailure: {
      category: "authentication_failed",
      message: "broker answered 401",
      retries: 0,
    },
    checkpointId: null,
  });

  it("names the provider that rejected the key, with Other model and Replace key", async () => {
    const onOtherModel = jest.fn();
    const onReplaceKey = jest.fn();
    const { link } = await show(REJECTED, {
      context: { runConnection: "replaceable" },
      handlers: { onOtherModel, onReplaceKey },
    });
    expect(screen.getByText("Anthropic rejected the key")).toBeTruthy();
    expect(screen.getByText(/Nothing is lost/)).toBeTruthy();
    // The bridge's own diagnostic is never shown.
    expect(screen.queryByText(/broker answered/)).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Other model" }));
    await fireEvent.press(screen.getByRole("button", { name: "Replace key" }));
    expect(onOtherModel).toHaveBeenCalledTimes(1);
    expect(onReplaceKey).toHaveBeenCalledTimes(1);
    expect(link.written).toHaveLength(0);
  });

  it("offers Continue once the sandbox has stopped and the key works, sent only on its tap", async () => {
    const { link } = await show(REJECTED, {
      context: { runConnection: "active", sandboxLive: false },
    });
    expect(link.written).toHaveLength(0);
    await fireEvent.press(screen.getByRole("button", { name: "Continue" }));
    expect(link.written[0]).toMatchObject({
      type: "run.follow_up",
      payload: { text: "Continue from the last checkpoint." },
    });
  });

  it("goes when the run moves on", async () => {
    const { rerender } = await show(REJECTED, { context: { runConnection: "replaceable" } });
    expect(screen.getByTestId("stopped-card")).toBeTruthy();
    // The run picked up again, from the browser: the pause is no longer the run's state.
    await rerender(RUNNING);
    expect(screen.queryByTestId("stopped-card")).toBeNull();
  });
});

describe("the push offer", () => {
  // A run that ended having changed files, with nothing pushed since.
  const FINISHED = withEvent(
    viewOf(fixture("permission-flow", 17)),
    "run.completed",
    {
      summary: {
        whatChanged: "Fixed the failing unit test in src/index.ts.",
        why: "The assertion compared a string to a number.",
        verificationPerformed: "pnpm test passed.",
        limitations: [],
        nextStep: null,
      },
      evidence: [],
      branch: "oncue/session-1",
      pullRequestNumber: null,
      usage: null,
      durationMs: 60000,
      changes: "files",
    },
    { runtimeSequence: 11 },
  );

  it("offers the push and the draft pull request, and Not now puts it off", async () => {
    const onNotNow = jest.fn();
    const decision = decisionOf(FINISHED, CONTEXT);
    expect(decision?.kind).toBe("push");
    const { link } = await show(FINISHED, { handlers: { onNotNow } });
    expect(screen.getByText("Push and open a draft PR?")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Push and open" }));
    expect(link.written[0]).toMatchObject({ type: "git.push" });
    expect(JSON.stringify(link.written[0])).toContain("openPullRequest");
    await fireEvent.press(screen.getByRole("button", { name: "Not now" }));
    expect(onNotNow).toHaveBeenCalledWith("run_1");
    expect(decisionOf(FINISHED, { ...CONTEXT, offerDismissed: () => true })).toBeNull();
  });

  it("is not offered on a session with no repository", () => {
    expect(decisionOf(FINISHED, { ...CONTEXT, hasRepository: false })).toBeNull();
  });
});

describe("nothing waits", () => {
  it("shows no card on a working run", async () => {
    await show(viewOf(fixture("good-stream", 13)));
    expect(screen.toJSON()).toBeNull();
    await act(async () => undefined);
  });
});

describe("the spending card", () => {
  const RUNNING = viewOf(fixture("good-stream", 13));
  const DETAIL =
    "Model spend reached about $2.04 this session, at its $2.00 limit. Modal's compute is not counted.";
  const AT_LIMIT = withEvent(RUNNING, "run.paused", {
    reason: "spending_limit",
    detail: DETAIL,
    checkpointId: null,
  });

  it("takes the place of the stopped card, with the object's sentence", async () => {
    expect(decisionOf(AT_LIMIT, CONTEXT)?.kind).toBe("spending");
    await show(AT_LIMIT);
    expect(screen.getByText("Spending limit reached")).toBeTruthy();
    expect(screen.getByText(DETAIL)).toBeTruthy();
    expect(screen.queryByTestId("stopped-card")).toBeNull();
  });

  it("raises the limit on Continue, with no amount in the command", async () => {
    const { link } = await show(AT_LIMIT);
    await fireEvent.press(screen.getByRole("button", { name: "Continue with $1.00 more" }));
    expect(link.written).toHaveLength(1);
    expect(link.written[0]).toMatchObject({
      type: "spend.raise",
      runId: "run_1",
      expected: { scope: "run", state: "paused" },
      payload: {},
    });
  });

  it("stops the run on Stop", async () => {
    const { link } = await show(AT_LIMIT);
    await fireEvent.press(screen.getByRole("button", { name: "Stop" }));
    expect(link.written[0]).toMatchObject({ type: "run.cancel", runId: "run_1" });
  });

  it("goes when the run moves on", async () => {
    const { rerender } = await show(AT_LIMIT);
    expect(screen.getByTestId("spending-card")).toBeTruthy();
    await rerender(RUNNING);
    expect(screen.queryByTestId("spending-card")).toBeNull();
  });

  it("is not offered for a pause of another kind", () => {
    const other = withEvent(RUNNING, "run.paused", {
      reason: "user_requested",
      detail: "Paused",
      checkpointId: null,
    });
    expect(decisionOf(other, CONTEXT)?.kind).toBe("stopped");
  });
});
