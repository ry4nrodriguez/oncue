import type { ContextMeterView } from "@oncue/client";
import { CONNECTION_LABELS, CONNECTION_STATES, PULL_REQUEST_OFF, PUSH_OFF } from "@oncue/client";
import { reviewFixtureEvents } from "@oncue/client/testing";
import { emptyView, foldEvents } from "@oncue/protocol";
import { makeCommittedEvent, testSessionPolicy } from "@oncue/protocol/testing";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHECKS_STATE_WORDS } from "@/features/verification/checks-state";
import type { SubmitResult } from "./Composer";
import { ConnectionBadge } from "./ConnectionBadge";
import { costFootnote } from "./ContextMeter";
import { ContextRail, unpushedCommits } from "./ContextRail";
import { PullRequestPane, pullRequestUrl } from "./PullRequestPane";
import { panelToggleLabel, SessionHeader } from "./SessionHeader";
import { StopSandboxButton } from "./SessionPanel";
import { keepAliveOutcome, stopSandboxOutcome } from "./SessionScreen";

afterEach(cleanup);

describe("ConnectionBadge", () => {
  it("names every connection state record 13 requires", () => {
    for (const state of CONNECTION_STATES) {
      const view = render(<ConnectionBadge state={state} />);
      expect(screen.getByTestId("connection-badge").dataset.state).toBe(state);
      expect(screen.getByText(CONNECTION_LABELS[state])).toBeTruthy();
      view.unmount();
    }
  });

  it("distinguishes offline with an unsent message", () => {
    render(<ConnectionBadge state="offline" hasUnsentInput />);

    expect(screen.getByText("Offline · unsent message")).toBeTruthy();
  });
});

describe("ContextRail", () => {
  // Changes and Checks are drawn only for a session with a repository.
  const REPOSITORY = "acme/widgets";
  /** The window's reading before the first answer. */
  const EMPTY_METER: ContextMeterView = {
    used: null,
    window: null,
    breakdown: { kind: "none" },
    compactsAt: null,
    costLow: false,
    costUsd: null,
    costPartial: false,
    costLongContext: false,
    costSource: "messages",
    costInterruptedCalls: 0,
    costOneHourAtShortPrice: false,
    costStored: false,
    costEstimatedCalls: 0,
    note: null,
  };

  it("says how OnCue's checks stand on the latest change, and opens the Tests view from that line", () => {
    const view = foldEvents(reviewFixtureEvents());
    const onOpenTests = vi.fn();
    render(<ContextRail view={view} repository={REPOSITORY} onOpenTests={onOpenTests} />);
    const state = within(screen.getByTestId("rail-checks-section")).getByTestId(
      "rail-checks-state",
    );
    // The fixture's latest run skipped typecheck at the user's request.
    expect(state.textContent).toBe("Passed with warnings on the latest change");
    expect(state.getAttribute("data-state")).toBe("current");
    expect(state.tagName).toBe("BUTTON");
    fireEvent.click(state);
    expect(onOpenTests).toHaveBeenCalledTimes(1);
    // The run's own outcome and its evidence are the Tests view's to show, not the rail's.
    expect(screen.queryByTestId("rail-outcome")).toBeNull();
    expect(screen.getByTestId("context-rail").textContent).not.toContain("typecheck skipped");
    cleanup();

    const verified = foldEvents(reviewFixtureEvents().slice(0, 17));
    render(<ContextRail view={verified} repository={REPOSITORY} />);
    const line = screen.getByTestId("rail-checks-state");
    expect(line.textContent).toBe(CHECKS_STATE_WORDS.current);
    expect(line.getAttribute("data-state")).toBe("current");
    // With no Tests view to open, the state is words only.
    expect(line.tagName).toBe("P");
    expect(screen.queryByTestId("rail-outcome")).toBeNull();
  });

  it("says the checks have not run for a run of the agent's own, working or failed, and that a checks run is running", () => {
    const running = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
    ]);
    render(<ContextRail view={running} repository={REPOSITORY} />);
    const before = within(screen.getByTestId("rail-checks-section")).getByTestId(
      "rail-checks-state",
    );
    expect(before.textContent).toBe(CHECKS_STATE_WORDS.none);
    expect(before.getAttribute("data-state")).toBe("none");
    expect(screen.queryByTestId("rail-outcome")).toBeNull();
    cleanup();

    // A run that failed by itself is not OnCue's checks failing, and the rail no longer names its outcome.
    const failed = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
      makeCommittedEvent("run.failed", {}, { sessionSequence: 3 }),
    ]);
    render(<ContextRail view={failed} repository={REPOSITORY} />);
    expect(screen.getByTestId("rail-checks-state").textContent).toBe(CHECKS_STATE_WORDS.none);
    expect(screen.getByTestId("rail-checks-state").getAttribute("data-state")).toBe("none");
    expect(screen.queryByTestId("rail-outcome")).toBeNull();
    cleanup();

    const checking = foldEvents([
      makeCommittedEvent("run.queued", { payload: { trigger: "checks_requested" } } as never, {
        sessionSequence: 1,
      }),
    ]);
    render(<ContextRail view={checking} repository={REPOSITORY} />);
    expect(screen.getByTestId("rail-checks-state").textContent).toBe(CHECKS_STATE_WORDS.running);
    expect(screen.getByTestId("rail-checks-state").getAttribute("data-state")).toBe("running");
  });

  it("offers Run checks once the latest run has ended, and only when the screen can send it (record 14)", () => {
    const done = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
      makeCommittedEvent("run.completed", {}, { sessionSequence: 3 }),
    ]);
    const onRunChecks = vi.fn();
    render(<ContextRail view={done} repository={REPOSITORY} onRunChecks={onRunChecks} />);
    // A run that ended Done ran none of OnCue's checks, which is what Run checks is for.
    expect(screen.getByTestId("rail-checks-state").textContent).toBe(CHECKS_STATE_WORDS.none);
    const runChecks = within(screen.getByTestId("rail-checks-section")).getByRole("button", {
      name: "Run checks",
    });
    expect(runChecks).toBe(screen.getByTestId("rail-run-checks"));
    fireEvent.click(runChecks);
    expect(onRunChecks).toHaveBeenCalledTimes(1);
    cleanup();

    render(<ContextRail view={done} repository={REPOSITORY} />);
    expect(screen.queryByTestId("rail-run-checks")).toBeNull();
    cleanup();

    const running = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
    ]);
    render(<ContextRail view={running} repository={REPOSITORY} onRunChecks={onRunChecks} />);
    expect(screen.queryByTestId("rail-run-checks")).toBeNull();
  });

  it("offers to have the agent fix it only after OnCue's checks failed on the latest change", () => {
    const checksRun = (ending: "run.failed" | "run.verified") =>
      foldEvents([
        makeCommittedEvent("run.queued", { payload: { trigger: "checks_requested" } } as never, {
          sessionSequence: 1,
        }),
        makeCommittedEvent(ending, {}, { sessionSequence: 2 }),
      ]);
    const onFixChecks = vi.fn(async () => true);
    render(
      <ContextRail
        view={checksRun("run.failed")}
        repository={REPOSITORY}
        onFixChecks={onFixChecks}
      />,
    );
    expect(screen.getByTestId("rail-checks-state").textContent).toBe("Failed on the latest change");
    fireEvent.click(screen.getByRole("button", { name: "Have the agent fix it" }));
    expect(onFixChecks).toHaveBeenCalledTimes(1);
    cleanup();

    // Nothing to fix after a pass, and no button where no message can be sent.
    render(
      <ContextRail
        view={checksRun("run.verified")}
        repository={REPOSITORY}
        onFixChecks={onFixChecks}
      />,
    );
    expect(screen.queryByTestId("rail-fix-checks")).toBeNull();
    cleanup();
    render(<ContextRail view={checksRun("run.failed")} repository={REPOSITORY} />);
    expect(screen.queryByTestId("rail-fix-checks")).toBeNull();
  });

  it("shows the environment, the changes, and the checks of a session with a repository", () => {
    render(<ContextRail view={emptyView()} repository={REPOSITORY} />);

    expect(screen.getByRole("complementary", { name: "Session details" })).toBe(
      screen.getByTestId("context-rail"),
    );
    const sections = () =>
      [...screen.getByTestId("context-rail").querySelectorAll(":scope > section")].map(
        (section) => [section.getAttribute("data-testid"), section.getAttribute("aria-label")],
      );
    expect(sections()).toEqual([
      ["rail-environment", "Environment"],
      ["rail-changes-section", "Changes"],
      ["rail-checks-section", "Checks"],
      ["rail-settings", "Settings"],
    ]);
    // Before a sandbox, the row names its state; when one starts is said on hover.
    expect(screen.getByTestId("rail-sandbox").textContent).toBe("Sandbox none");
    expect(screen.getByTestId("rail-sandbox-open").getAttribute("title")).toBe(
      "Starts with your first message",
    );
    // The repository is named as text, with a small link to GitHub beside it.
    const row = screen.getByTestId("rail-repository");
    expect(row.textContent).toBe("acme/widgets");
    const repository = screen.getByRole("link", { name: "Open acme/widgets on GitHub" });
    expect(repository).toBe(screen.getByTestId("rail-repository-link"));
    expect(row.contains(repository)).toBe(true);
    expect(repository.getAttribute("href")).toBe("https://github.com/acme/widgets");
    expect(repository.getAttribute("rel")).toBe("noreferrer noopener");
    expect(repository.textContent).toBe("");
    expect(screen.getByTestId("rail-branch").textContent).toBe("Named at the first push");
    expect(screen.getByTestId("rail-changes").textContent).toBe("No changes yet");
    // The session's settings have a section of their own; the switch is read-only without a command to send.
    const requireChecks = within(screen.getByTestId("rail-settings")).getByRole<HTMLInputElement>(
      "switch",
      { name: "Require passing checks before a push" },
    );
    expect(requireChecks).toBe(screen.getByTestId("rail-checks-before-publish"));
    expect(requireChecks.disabled).toBe(true);
    // A pull request has a row only once there is one.
    expect(screen.queryByTestId("rail-pull-request")).toBeNull();
    // Nothing that sends a command without the means to send it.
    expect(screen.queryByTestId("rail-actions")).toBeNull();
    expect(screen.queryByTestId("rail-push")).toBeNull();
    expect(screen.queryByTestId("rail-create-pull-request")).toBeNull();
    expect(screen.queryByTestId("rail-agent-can")).toBeNull();
    expect(screen.queryByTestId("rail-run-checks")).toBeNull();
    expect(screen.queryByTestId("rail-context-section")).toBeNull();
    expect(screen.queryByLabelText(/session details$/)).toBeNull();
    // The model stays with the composer.
    expect(screen.queryByText(/No model selected|claude-/)).toBeNull();
    cleanup();

    // Given everything, the sections come in one order, with Push and Create PR second and unheaded.
    render(
      <ContextRail
        view={emptyView()}
        repository={REPOSITORY}
        git={{ push: vi.fn(), openPullRequest: vi.fn() }}
        contextMeter={EMPTY_METER}
        onSetPolicy={vi.fn()}
        onSetChecksBeforePublish={vi.fn()}
      />,
    );
    expect(sections()).toEqual([
      ["rail-environment", "Environment"],
      ["rail-actions", "Push and pull request"],
      ["rail-changes-section", "Changes"],
      ["rail-checks-section", "Checks"],
      ["rail-context-section", "Context"],
      ["rail-settings", "Settings"],
    ]);
    const actions = screen.getByTestId("rail-actions");
    expect(within(actions).queryByRole("heading")).toBeNull();
    expect(within(actions).getByTestId("rail-push")).toBeTruthy();
    expect(within(actions).getByTestId("rail-create-pull-request")).toBeTruthy();
    const settings = screen.getByTestId("rail-settings");
    expect(within(settings).getByTestId("rail-agent-can")).toBeTruthy();
    expect(
      within(settings).getByTestId<HTMLInputElement>("rail-checks-before-publish").disabled,
    ).toBe(false);
  });

  it("draws no changes or checks for a session with no repository, whatever else it is given", () => {
    render(
      <ContextRail
        view={foldEvents(reviewFixtureEvents())}
        git={{ push: vi.fn(), openPullRequest: vi.fn() }}
        onOpenChanges={vi.fn()}
        onRunChecks={vi.fn()}
        onSetPolicy={vi.fn()}
      />,
    );
    expect(screen.getByTestId("rail-repository").textContent).toBe("No repository");
    expect(screen.queryByTestId("rail-repository-link")).toBeNull();
    expect(screen.queryByTestId("rail-branch")).toBeNull();
    expect(screen.queryByTestId("rail-changes-section")).toBeNull();
    expect(screen.queryByTestId("rail-checks-section")).toBeNull();
    expect(screen.queryByTestId("rail-actions")).toBeNull();
    expect(screen.queryByTestId("rail-push")).toBeNull();
    expect(screen.queryByTestId("rail-settings")).toBeNull();
    expect(screen.queryByTestId("rail-agent-can")).toBeNull();
    expect(screen.getByTestId("rail-sandbox")).toBeTruthy();
  });

  it("names a repository it cannot link as text", () => {
    render(<ContextRail view={emptyView()} repository="not a repository" />);
    expect(screen.getByTestId("rail-repository").textContent).toBe("not a repository");
    expect(screen.queryByTestId("rail-repository-link")).toBeNull();
  });

  it("says the sandbox's state, opens the Modal view from it, and carries the control it is given", () => {
    const onOpenSandbox = vi.fn();
    render(
      <ContextRail
        view={emptyView()}
        repository={REPOSITORY}
        sandboxPhase="running"
        sandboxLabel="Running"
        sandboxAction={
          <StopSandboxButton
            onStop={async () => ({ ok: true })}
            onNotice={() => undefined}
            compact
          />
        }
        onOpenSandbox={onOpenSandbox}
      />,
    );
    const row = screen.getByTestId("rail-sandbox");
    const open = within(row).getByRole("button", { name: "Sandbox running" });
    expect(open).toBe(screen.getByTestId("rail-sandbox-open"));
    expect(open.getAttribute("data-phase")).toBe("running");
    // A sandbox that is up needs no word on when it starts, on the row or on hover.
    expect(open.getAttribute("title")).toBeNull();
    // The row already names the sandbox, so its control is one word, named in full for a screen reader.
    expect(row.textContent).toBe("Sandbox runningStop");
    fireEvent.click(open);
    expect(onOpenSandbox).toHaveBeenCalledTimes(1);
    const stop = within(row).getByRole("button", { name: "Stop sandbox" });
    expect(stop).toBe(screen.getByTestId("stop-sandbox"));
    expect(stop.textContent).toBe("Stop");
    cleanup();

    // Away from the rail, the same control says what it stops.
    render(<StopSandboxButton onStop={async () => ({ ok: true })} onNotice={() => undefined} />);
    expect(screen.getByTestId("stop-sandbox").textContent).toBe("Stop sandbox");
    expect(screen.getByTestId("stop-sandbox").getAttribute("aria-label")).toBeNull();
    cleanup();

    for (const phase of ["stopped", "failed"] as const) {
      // Without a label of its own, the state is the phase's word.
      render(<ContextRail view={emptyView()} sandboxPhase={phase} />);
      // When it starts again is said on hover, not under the row.
      expect(screen.getByTestId("rail-sandbox").textContent).toBe(`Sandbox ${phase}`);
      const state = screen.getByTestId<HTMLButtonElement>("rail-sandbox-open");
      expect(state.getAttribute("title")).toBe("Starts again with your next message");
      // With nowhere to open, the state is words only.
      expect(state.disabled).toBe(true);
      cleanup();
    }
  });

  describe("how long the sandbox has been running", () => {
    const REQUESTED_AT = "2026-09-02T00:00:00.000Z";
    const RUNNING_SINCE = "2026-09-02T00:00:02.400Z";
    const STOPPED_AT = "2026-09-02T00:03:00.000Z";

    const provisioning = () =>
      makeCommittedEvent(
        "sandbox.provisioning",
        { payload: { provider: "modal" }, occurredAt: REQUESTED_AT },
        { sessionSequence: 1 },
      );
    const attached = () =>
      makeCommittedEvent(
        "sandbox.attached",
        { payload: { provider: "modal", providerSandboxId: "sb-1" }, occurredAt: RUNNING_SINCE },
        { sessionSequence: 2 },
      );
    const ended = (outcome: "stopped" | "failed") =>
      makeCommittedEvent(
        "sandbox.stopped",
        {
          payload: {
            outcome,
            reason: outcome === "stopped" ? "user_requested" : "provisioning_failed",
            checkpointId: null,
          },
          occurredAt: STOPPED_AT,
        },
        { sessionSequence: 3 },
      );
    /** A sandbox asked for and not yet up: it has no running-since time. */
    const startingView = () => foldEvents([provisioning()]);
    /** A sandbox that has been up since `RUNNING_SINCE`. */
    const runningView = () => foldEvents([provisioning(), attached()]);
    /** One that ran and then ended, so it has a running time that no longer counts. */
    const endedView = (outcome: "stopped" | "failed") =>
      foldEvents([provisioning(), attached(), ended(outcome)]);

    /** Fakes the clock the rail reads, set to `ms` after the sandbox came up. */
    function setClock(ms: number) {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      vi.setSystemTime(Date.parse(RUNNING_SINCE) + ms);
    }

    afterEach(() => {
      cleanup();
      vi.useRealTimers();
    });

    it("shows it in the sandbox row while the sandbox runs, after the state and its dot", () => {
      setClock(252_000);
      const onOpenSandbox = vi.fn();
      render(
        <ContextRail
          view={runningView()}
          repository={REPOSITORY}
          sandboxPhase="running"
          sandboxLabel="Running"
          onOpenSandbox={onOpenSandbox}
        />,
      );
      const time = screen.getByTestId("rail-sandbox-time");
      // The eye sees the time alone; the button's own name spells the sentence out.
      expect(time.textContent).toBe("4m 12s");
      // It is part of the button that opens the Modal view, last, after the words and the dot.
      const open = screen.getByTestId("rail-sandbox-open");
      expect([...open.children].map((child) => child.getAttribute("aria-hidden"))).toEqual([
        null,
        "true",
        null,
      ]);
      expect(open.children[0]?.textContent).toBe("Sandbox running");
      expect(open.children[2]).toBe(time);
      // The name is given whole, so no reader depends on spaces between the row's boxes.
      expect(screen.getByRole("button", { name: "Sandbox running for 4m 12s" })).toBe(open);
      expect(open.getAttribute("aria-label")).toBe("Sandbox running for 4m 12s");
      expect(screen.getByTestId("rail-sandbox").textContent).toBe("Sandbox running4m 12s");
      fireEvent.click(time);
      expect(onOpenSandbox).toHaveBeenCalledTimes(1);
    });

    it("counts by the second, in whole units at every scale", () => {
      setClock(58_700);
      render(<ContextRail view={runningView()} sandboxPhase="running" />);
      const shown = () => screen.getByTestId("rail-sandbox-time").lastChild?.textContent;
      // Whole seconds only: a tenth of a second is noise on a row that ticks.
      expect(shown()).toBe("58s");
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(shown()).toBe("59s");
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(shown()).toBe("1m 0s");
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(shown()).toBe("1m 3s");
      act(() => {
        vi.advanceTimersByTime(2 * 60 * 60 * 1000);
      });
      expect(shown()).toBe("2h 1m");
    });

    it("starts from zero for a sandbox that has just come up, and never reads below it", () => {
      // A browser clock behind the control plane's would put the start in the future.
      setClock(-5000);
      render(<ContextRail view={runningView()} sandboxPhase="running" />);
      expect(screen.getByTestId("rail-sandbox-time").textContent).toBe("0s");
      act(() => {
        vi.advanceTimersByTime(6000);
      });
      expect(screen.getByTestId("rail-sandbox-time").textContent).toBe("1s");
    });

    it("shows none while the sandbox is starting, stopped, failed, or not there", () => {
      setClock(252_000);
      const cases = [
        ["starting", startingView()],
        ["stopped", endedView("stopped")],
        ["failed", endedView("failed")],
        ["none", emptyView()],
        // The phase decides, whatever running time the view still holds.
        ["starting", runningView()],
        ["stopped", runningView()],
        ["failed", runningView()],
        ["none", runningView()],
      ] as const;
      for (const [phase, view] of cases) {
        render(<ContextRail view={view} sandboxPhase={phase} />);
        expect(screen.queryByTestId("rail-sandbox-time"), phase).toBeNull();
        expect(screen.getByTestId("rail-sandbox").textContent, phase).toBe(`Sandbox ${phase}`);
        // Nothing to count, so no clock is kept.
        expect(vi.getTimerCount(), phase).toBe(0);
        cleanup();
      }
    });

    it("shows none for a running sandbox whose view has no running-since time", () => {
      setClock(252_000);
      for (const view of [emptyView(), startingView()]) {
        render(<ContextRail view={view} sandboxPhase="running" />);
        expect(screen.queryByTestId("rail-sandbox-time")).toBeNull();
        expect(screen.getByRole("button", { name: "Sandbox running" })).toBe(
          screen.getByTestId("rail-sandbox-open"),
        );
        cleanup();
      }
    });

    it("appears when the sandbox comes up and goes when it stops, and stops its clock", () => {
      setClock(0);
      const rail = render(<ContextRail view={startingView()} sandboxPhase="starting" />);
      expect(screen.queryByTestId("rail-sandbox-time")).toBeNull();
      expect(vi.getTimerCount()).toBe(0);

      rail.rerender(<ContextRail view={runningView()} sandboxPhase="running" />);
      expect(screen.getByTestId("rail-sandbox-time").textContent).toBe("0s");
      expect(vi.getTimerCount()).toBe(1);
      act(() => {
        vi.advanceTimersByTime(9000);
      });
      expect(screen.getByTestId("rail-sandbox-time").textContent).toBe("9s");

      rail.rerender(<ContextRail view={endedView("stopped")} sandboxPhase="stopped" />);
      expect(screen.queryByTestId("rail-sandbox-time")).toBeNull();
      expect(vi.getTimerCount()).toBe(0);

      // Unmounting a rail that is counting leaves no clock behind either.
      rail.rerender(<ContextRail view={runningView()} sandboxPhase="running" />);
      expect(vi.getTimerCount()).toBe(1);
      rail.unmount();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("has a Context section only when it is given the window's reading", () => {
    render(<ContextRail view={emptyView()} contextMeter={EMPTY_METER} />);
    const section = screen.getByTestId("rail-context-section");
    expect(section.getAttribute("aria-label")).toBe("Context");
    expect(within(section).getByTestId("rail-context-toggle").textContent).toContain("Window");
    // Nothing spent yet, so there is no cost to explain.
    expect(within(section).queryByTestId("rail-context-cost")).toBeNull();
    cleanup();

    // What the cost leaves out is said on its row's hover, not in a paragraph under it.
    const spent: ContextMeterView = { ...EMPTY_METER, used: 12_000, window: 200_000, costUsd: 0.5 };
    render(<ContextRail view={emptyView()} contextMeter={spent} />);
    const cost = within(screen.getByTestId("rail-context-section")).getByTestId(
      "rail-context-cost",
    );
    expect(cost.parentElement?.getAttribute("title")).toBe(costFootnote(spent));
    expect(costFootnote(spent)).toContain(
      "Sandbox compute is billed by Modal and is not included.",
    );
    expect(screen.getByTestId("rail-context-section").textContent).not.toContain("list prices");
  });

  it("shows the name a rename gave the branch over the one the session record still holds", () => {
    const view = foldEvents([
      makeCommittedEvent(
        "git.branch.renamed",
        { payload: { from: "oncue/fix-it-7f3a", to: "oncue/login-redirect-7f3a", onGitHub: true } },
        { sessionSequence: 1 },
      ),
    ]);
    render(<ContextRail view={view} repository={REPOSITORY} taskBranch="oncue/fix-it-7f3a" />);
    expect(screen.getByTestId("rail-branch").textContent).toBe("oncue/login-redirect-7f3a");
  });

  it("says which branch the session started from, or that it works on an existing one, when the name is hovered or focused", async () => {
    /** Focuses the branch name, as a keyboard would, and returns the tooltip it opens. */
    async function branchTip(): Promise<HTMLElement> {
      const name = screen.getByTestId("rail-branch-name");
      act(() => name.focus());
      return screen.findByTestId("rail-branch-tip");
    }

    render(
      <ContextRail
        view={emptyView()}
        repository={REPOSITORY}
        taskBranch="oncue/fix-it-7f3a"
        baseBranch="release/1.4"
      />,
    );
    // The row is the name alone; where the branch came from waits for a hover or a focus.
    expect(screen.getByTestId("rail-branch").textContent).toBe("oncue/fix-it-7f3a");
    expect(screen.queryByTestId("rail-branch-mode")).toBeNull();
    expect(screen.queryByTestId("rail-branch-tip")).toBeNull();
    expect((await branchTip()).textContent).toBe("oncue/fix-it-7f3aFrom release/1.4");
    cleanup();

    render(
      <ContextRail
        view={emptyView()}
        repository={REPOSITORY}
        taskBranch="feature/login"
        existingBranch
      />,
    );
    expect(screen.getByTestId("rail-branch").textContent).toBe("feature/login");
    expect(screen.queryByTestId("rail-branch-mode")).toBeNull();
    expect((await branchTip()).textContent).toBe(
      "feature/loginExisting branch, pushed to directly",
    );
    cleanup();

    // The default branch, or an older session: the tooltip is the name and nothing more.
    render(<ContextRail view={emptyView()} repository={REPOSITORY} taskBranch="oncue/fix" />);
    expect(screen.queryByTestId("rail-branch-mode")).toBeNull();
    expect((await branchTip()).textContent).toBe("oncue/fix");
  });

  it("cuts a long branch name in its middle, keeping its end, and still reads as the whole name", () => {
    const branchSpans = () =>
      [...screen.getByTestId("rail-branch-name").querySelectorAll("span")].map(
        (span) => span.textContent,
      );
    // 41 characters: the last ten stay in view, and the rest is what the row may cut short.
    const long = "oncue/rework-the-session-rail-layout-7f3a";
    render(<ContextRail view={emptyView()} repository={REPOSITORY} taskBranch={long} />);
    const name = screen.getByTestId("rail-branch-name");
    expect(name.tagName).toBe("BUTTON");
    expect(name.textContent).toBe(long);
    expect(branchSpans()).toEqual(["oncue/rework-the-session-rail-l", "ayout-7f3a"]);
    expect(screen.getByTestId("rail-branch").textContent).toBe(long);
    cleanup();

    // One character over the limit is already split; a name of exactly the limit is one piece.
    const over = "oncue/abcdefghijklmnopqr-7f3a";
    expect(over).toHaveLength(29);
    render(<ContextRail view={emptyView()} repository={REPOSITORY} taskBranch={over} />);
    expect(branchSpans()).toEqual(["oncue/abcdefghijklm", "nopqr-7f3a"]);
    expect(screen.getByTestId("rail-branch-name").textContent).toBe(over);
    cleanup();

    const fits = over.slice(1);
    expect(fits).toHaveLength(28);
    render(<ContextRail view={emptyView()} repository={REPOSITORY} taskBranch={fits} />);
    expect(branchSpans()).toEqual([fits]);
  });

  it("sums the session's changes and opens the review on them", () => {
    const onOpenChanges = vi.fn();
    render(
      <ContextRail
        view={foldEvents(reviewFixtureEvents())}
        repository={REPOSITORY}
        onOpenChanges={onOpenChanges}
      />,
    );
    // The counts in the section's heading are the one control that opens the whole review.
    const changes = within(screen.getByTestId("rail-changes-section")).getByRole("button", {
      name: "Review all changes",
    });
    expect(changes).toBe(screen.getByTestId("rail-changes"));
    // "+10-5· 5 files": the gap before the dot is a margin, not a character.
    expect(changes.textContent).toMatch(/^\+\d+-\d+· \d+ files$/);
    fireEvent.click(changes);
    expect(onOpenChanges).toHaveBeenCalledTimes(1);
    expect(onOpenChanges).toHaveBeenLastCalledWith();
    expect(screen.queryByTestId("rail-review")).toBeNull();
    cleanup();

    // Without a diff there is nothing to open, so the row is not a control.
    render(
      <ContextRail view={emptyView()} repository={REPOSITORY} onOpenChanges={onOpenChanges} />,
    );
    expect(screen.queryByRole("button", { name: "Review all changes" })).toBeNull();
    expect(screen.getByTestId("rail-changes").tagName).toBe("P");
    expect(screen.getByTestId("rail-changes").textContent).toBe("No changes yet");
    expect(screen.queryByTestId("rail-review")).toBeNull();
    cleanup();

    // A run that changed nothing reports a session diff with no files, which reads the same way.
    render(
      <ContextRail
        view={foldEvents([
          makeCommittedEvent(
            "diff.updated",
            {
              payload: { scope: "session", files: [], additions: 0, deletions: 0 },
            } as never,
            { sessionSequence: 1 },
          ),
        ])}
        repository={REPOSITORY}
        onOpenChanges={onOpenChanges}
      />,
    );
    expect(screen.getByTestId("rail-changes").textContent).toBe("No changes yet");
    expect(screen.queryByRole("button", { name: "Review all changes" })).toBeNull();
    expect(screen.queryByTestId("rail-files")).toBeNull();
  });

  it("lists each changed file, and opens the review on the one pressed", () => {
    const onOpenChanges = vi.fn();
    const view = foldEvents(reviewFixtureEvents());
    render(<ContextRail view={view} repository={REPOSITORY} onOpenChanges={onOpenChanges} />);
    const files = within(screen.getByTestId("rail-files")).getAllByTestId("rail-file");
    expect(files.map((file) => file.getAttribute("aria-label"))).toEqual([
      "Review app/page.tsx",
      "Review lib/retry.ts",
      "Review lib/old.ts",
      "Review README.md",
      "Review package.json",
    ]);
    // Every file fits, so there is no "more".
    expect(screen.queryByTestId("rail-files-more")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review lib/retry.ts" }));
    expect(onOpenChanges).toHaveBeenCalledExactlyOnceWith("lib/retry.ts");
    cleanup();

    // Read-only where the screen cannot open the review.
    render(<ContextRail view={view} repository={REPOSITORY} />);
    expect(screen.getByTestId<HTMLButtonElement>("rail-changes").disabled).toBe(true);
    for (const file of screen.getAllByTestId<HTMLButtonElement>("rail-file")) {
      expect(file.disabled).toBe(true);
    }
    expect(screen.queryByTestId("rail-review")).toBeNull();
  });

  it("says how many commits are not pushed, and nothing once they all are", () => {
    const commit = (sessionSequence: number, commitSha: string, committedAt: string) =>
      makeCommittedEvent(
        "git.committed",
        { eventId: `evt_commit_${sessionSequence}`, payload: { commitSha, committedAt } } as never,
        { sessionSequence },
      );
    const first = commit(1, "a".repeat(40), "2026-09-02T00:00:00.000Z");
    const second = commit(2, "b".repeat(40), "2026-09-02T00:05:00.000Z");
    render(<ContextRail view={emptyView()} repository={REPOSITORY} />);
    expect(screen.queryByTestId("rail-commits")).toBeNull();
    cleanup();

    // The count alone: the commits themselves are in the conversation, so no hash here.
    render(<ContextRail view={foldEvents([first])} repository={REPOSITORY} />);
    expect(
      within(screen.getByTestId("rail-changes-section")).getByTestId("rail-commits").textContent,
    ).toBe("1 commit not pushed");
    cleanup();

    render(<ContextRail view={foldEvents([first, second])} repository={REPOSITORY} />);
    expect(screen.getByTestId("rail-commits").textContent).toBe("2 commits not pushed");
    cleanup();

    // Only a push that landed counts, and only the commits before it.
    const landed = (at: string) => [
      makeCommittedEvent(
        "git.push.requested",
        { eventId: "evt_push_requested", occurredAt: at } as never,
        { sessionSequence: 3 },
      ),
      makeCommittedEvent(
        "git.push.completed",
        { eventId: "evt_push_completed", occurredAt: at } as never,
        { sessionSequence: 4 },
      ),
    ];
    const requested = foldEvents([
      first,
      second,
      ...landed("2026-09-02T00:10:00.000Z").slice(0, 1),
    ]);
    expect(unpushedCommits(requested)).toBe(2);
    // Everything pushed is the quiet state: no line at all.
    const pushed = foldEvents([first, second, ...landed("2026-09-02T00:10:00.000Z")]);
    expect(unpushedCommits(pushed)).toBe(0);
    render(<ContextRail view={pushed} repository={REPOSITORY} />);
    expect(screen.queryByTestId("rail-commits")).toBeNull();
    expect(screen.getByTestId("rail-changes-section").textContent).not.toMatch(/pushed/);
    cleanup();
    const between = foldEvents([first, second, ...landed("2026-09-02T00:02:00.000Z")]);
    expect(unpushedCommits(between)).toBe(1);
    render(<ContextRail view={between} repository={REPOSITORY} />);
    expect(screen.getByTestId("rail-commits").textContent).toBe("1 commit not pushed");
  });

  describe("Push and Create PR", () => {
    const endedRun = (from: number) => [
      makeCommittedEvent("sandbox.provisioning", {}, { sessionSequence: from }),
      makeCommittedEvent("sandbox.attached", {}, { sessionSequence: from + 1 }),
      makeCommittedEvent("run.queued", {}, { sessionSequence: from + 2 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: from + 3 }),
      makeCommittedEvent("run.completed_with_warnings", {}, { sessionSequence: from + 4 }),
    ];
    const pushedBranch = [
      ...endedRun(1),
      makeCommittedEvent("git.push.requested", {}, { sessionSequence: 6 }),
      makeCommittedEvent("git.push.completed", {}, { sessionSequence: 7 }),
    ];
    const refused = makeCommittedEvent(
      "git.action.refused",
      {
        payload: {
          action: "push",
          source: "user",
          reason: "checks_failed",
          message: "OnCue did not push: its checks found a new failure in this code.",
        },
      } as never,
      { sessionSequence: 8 },
    );

    it("pushes, pushes anyway, and creates the draft pull request through the commands it was given", async () => {
      const push = vi.fn(async () => ({ kind: "acknowledged" }) as const);
      const openPullRequest = vi.fn(async () => ({ kind: "acknowledged" }) as const);
      render(
        <ContextRail
          view={foldEvents([...pushedBranch, refused])}
          repository={REPOSITORY}
          git={{ push, openPullRequest }}
        />,
      );
      expect(screen.getByTestId("rail-git-refusal").textContent).toContain("new failure");
      expect(screen.queryByTestId("rail-push-off")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Push" }));
      await act(async () => {});
      expect(push).toHaveBeenCalledExactlyOnceWith(false);
      fireEvent.click(screen.getByRole("button", { name: "Push anyway" }));
      await act(async () => {});
      expect(push).toHaveBeenLastCalledWith(true);
      fireEvent.click(screen.getByRole("button", { name: "Create draft PR" }));
      await act(async () => {});
      expect(openPullRequest).toHaveBeenCalledOnce();
    });

    it("offers Push anyway only after the person's own push was held on OnCue's checks", () => {
      const git = { push: vi.fn(), openPullRequest: vi.fn() };
      render(<ContextRail view={foldEvents(pushedBranch)} repository={REPOSITORY} git={git} />);
      expect(screen.getByTestId<HTMLButtonElement>("rail-push").disabled).toBe(false);
      expect(screen.queryByTestId("rail-push-anyway")).toBeNull();
      expect(screen.queryByTestId("rail-git-refusal")).toBeNull();
    });

    it("keeps the buttons off with the reason, and says when a command is refused", async () => {
      const git = { push: vi.fn(), openPullRequest: vi.fn() };
      render(<ContextRail view={emptyView()} repository={REPOSITORY} git={git} />);
      const pushButton = screen.getByTestId<HTMLButtonElement>("rail-push");
      expect(pushButton.disabled).toBe(true);
      expect(screen.getByTestId("rail-push-off").textContent).toBe(PUSH_OFF.noRun);
      const create = screen.getByTestId<HTMLButtonElement>("rail-create-pull-request");
      expect(create.disabled).toBe(true);
      // One reason is shown at a time: while Push is off, its reason speaks for both buttons.
      expect(pushButton.getAttribute("aria-describedby")).toBe("rail-push-off");
      expect(create.getAttribute("aria-describedby")).toBe("rail-push-off");
      expect(screen.queryByTestId("rail-pull-request-off")).toBeNull();
      fireEvent.click(pushButton);
      fireEvent.click(create);
      expect(git.push).not.toHaveBeenCalled();
      expect(git.openPullRequest).not.toHaveBeenCalled();
      cleanup();

      // Once Push is free, Create PR is off only for a reason of its own, and then says it.
      const pullRequestsOff = makeCommittedEvent(
        "policy.updated",
        {
          payload: {
            proposalId: null,
            from: testSessionPolicy(),
            to: testSessionPolicy({ version: 2, pullRequest: "never" }),
            confirmedBy: "product_control",
            userId: null,
            effectiveAt: "2026-09-20T00:00:00.000Z",
          },
        },
        { sessionSequence: 6 },
      );
      render(
        <ContextRail
          view={foldEvents([...endedRun(1), pullRequestsOff])}
          repository={REPOSITORY}
          git={git}
        />,
      );
      expect(screen.getByTestId<HTMLButtonElement>("rail-push").disabled).toBe(false);
      expect(screen.getByTestId("rail-push").getAttribute("aria-describedby")).toBeNull();
      expect(screen.queryByTestId("rail-push-off")).toBeNull();
      expect(screen.getByTestId("rail-pull-request-off").textContent).toBe(
        PULL_REQUEST_OFF.pullRequestsOff,
      );
      const off = screen.getByTestId<HTMLButtonElement>("rail-create-pull-request");
      expect(off.disabled).toBe(true);
      expect(off.getAttribute("aria-describedby")).toBe("rail-pull-request-off");
      fireEvent.click(off);
      expect(git.push).not.toHaveBeenCalled();
      expect(git.openPullRequest).not.toHaveBeenCalled();
      cleanup();

      const push = vi.fn(
        async () =>
          ({ kind: "rejected", reason: "wrong_state", detail: "a run is working" }) as const,
      );
      render(
        <ContextRail
          view={foldEvents(pushedBranch)}
          repository={REPOSITORY}
          git={{ push, openPullRequest: vi.fn() }}
        />,
      );
      fireEvent.click(screen.getByTestId("rail-push"));
      await act(async () => {});
      expect(screen.getByTestId("rail-git-problem").textContent).toContain("a run is working");
      expect(screen.getByTestId<HTMLButtonElement>("rail-push").disabled).toBe(false);
    });

    it("pushes first from Create draft PR while the branch is not on GitHub, and opens the pull request with that push", async () => {
      const push = vi.fn(async () => ({ kind: "acknowledged" }) as const);
      const openPullRequest = vi.fn(async () => ({ kind: "acknowledged" }) as const);
      render(
        <ContextRail
          view={foldEvents(endedRun(1))}
          repository={REPOSITORY}
          git={{ push, openPullRequest }}
        />,
      );
      // Push itself is free, so "Push the branch first" is not a reason to hold Create draft PR.
      const actions = screen.getByTestId("rail-actions");
      expect(within(actions).getByTestId<HTMLButtonElement>("rail-push").disabled).toBe(false);
      const create = within(actions).getByRole<HTMLButtonElement>("button", {
        name: "Create draft PR",
      });
      expect(create).toBe(screen.getByTestId("rail-create-pull-request"));
      expect(create.disabled).toBe(false);
      expect(create.getAttribute("aria-describedby")).toBeNull();
      expect(screen.queryByTestId("rail-pull-request-off")).toBeNull();
      expect(actions.textContent).not.toContain(PULL_REQUEST_OFF.notPushed);

      // One step for the person: their own push, with the pull request asked for alongside it.
      fireEvent.click(create);
      await act(async () => {});
      expect(push).toHaveBeenCalledExactlyOnceWith(false, true);
      expect(openPullRequest).not.toHaveBeenCalled();

      // Push alone still asks for no pull request.
      fireEvent.click(screen.getByTestId("rail-push"));
      await act(async () => {});
      expect(push).toHaveBeenCalledTimes(2);
      expect(push).toHaveBeenLastCalledWith(false);
      expect(openPullRequest).not.toHaveBeenCalled();
      cleanup();

      // An existing branch is on GitHub already, so there is no push to make first.
      render(
        <ContextRail
          view={foldEvents(endedRun(1))}
          repository={REPOSITORY}
          taskBranch="feature/login"
          existingBranch
          git={{ push, openPullRequest }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Create draft PR" }));
      await act(async () => {});
      expect(openPullRequest).toHaveBeenCalledOnce();
      expect(push).toHaveBeenCalledTimes(2);
    });

    it("offers no Create PR once the session has a pull request", () => {
      const view = foldEvents([
        ...pushedBranch,
        makeCommittedEvent("pull_request.created", {}, { sessionSequence: 8 }),
      ]);
      render(
        <ContextRail
          view={view}
          repository={REPOSITORY}
          git={{ push: vi.fn(), openPullRequest: vi.fn() }}
        />,
      );
      // The pull request takes Create PR's place beside Push.
      const actions = screen.getByTestId("rail-actions");
      expect(within(actions).getByTestId("rail-push")).toBeTruthy();
      expect(screen.queryByTestId("rail-create-pull-request")).toBeNull();
      const pullRequest = within(actions).getByTestId("rail-pull-request");
      expect(within(pullRequest).getByTestId("rail-pull-request-open")).toBeTruthy();
      expect(screen.queryByTestId("rail-pull-request-off")).toBeNull();
    });
  });

  it("names the pull request by number and state once there is one, and links it on GitHub", () => {
    const onOpenPullRequest = vi.fn();
    const created = (url: string) =>
      foldEvents([
        makeCommittedEvent(
          "pull_request.created",
          { payload: { number: 12, url } },
          { sessionSequence: 1 },
        ),
      ]);
    const view = created("https://github.com/acme/widgets/pull/12");
    render(
      <ContextRail view={view} repository={REPOSITORY} onOpenPullRequest={onOpenPullRequest} />,
    );
    // The state is whatever the fold recorded for the event; the row does not invent one.
    expect(screen.getByTestId("rail-pull-request").textContent).toBe(
      `#12 · ${view.git.pullRequest?.state}`,
    );
    fireEvent.click(screen.getByTestId("rail-pull-request-open"));
    expect(onOpenPullRequest).toHaveBeenCalledTimes(1);
    const link = screen.getByRole("link", { name: "Open pull request 12 on GitHub" });
    expect(link).toBe(screen.getByTestId("rail-pull-request-link"));
    expect(link.getAttribute("href")).toBe("https://github.com/acme/widgets/pull/12");
    expect(link.getAttribute("rel")).toBe("noreferrer noopener");
    cleanup();

    // A stored URL that is not GitHub's over https is never followed; the link is built from the repository.
    for (const url of ["javascript:alert(1)", "http://github.com/acme/widgets/pull/12", "nope"]) {
      render(<ContextRail view={created(url)} repository={REPOSITORY} />);
      expect(screen.getByTestId("rail-pull-request-link").getAttribute("href")).toBe(
        "https://github.com/acme/widgets/pull/12",
      );
      // With nowhere to open the tab, the number is words only.
      expect(screen.getByTestId<HTMLButtonElement>("rail-pull-request-open").disabled).toBe(true);
      cleanup();
    }
    render(<ContextRail view={created("nope")} repository="not a repository" />);
    expect(screen.getByTestId("rail-pull-request").textContent).toBe("#12 · draft");
    expect(screen.queryByTestId("rail-pull-request-link")).toBeNull();
  });

  // The session row names the branch until the timeline knows it.
  it("names the task branch from the session row, and says when there is none", () => {
    render(
      <ContextRail view={emptyView()} repository={REPOSITORY} taskBranch="oncue/fix-it-7f3a" />,
    );
    // The name is a control a keyboard can reach, since focusing it shows the whole name.
    const name = screen.getByTestId("rail-branch-name");
    expect(name.tagName).toBe("BUTTON");
    expect(name.textContent).toBe("oncue/fix-it-7f3a");
    expect(screen.getByTestId("rail-branch").contains(name)).toBe(true);
    expect(screen.queryByText("Named at the first push")).toBeNull();
    cleanup();

    render(<ContextRail view={emptyView()} repository={REPOSITORY} taskBranch={null} />);
    expect(screen.getByText("Named at the first push")).toBeTruthy();
    expect(screen.queryByTestId("rail-branch-name")).toBeNull();
    cleanup();

    // A commit on the base branch names nothing; the push does.
    const committed = foldEvents([
      makeCommittedEvent("git.committed", { payload: { branch: "main" } }, { sessionSequence: 1 }),
    ]);
    render(<ContextRail view={committed} repository={REPOSITORY} taskBranch={null} />);
    expect(screen.getByText("Named at the first push")).toBeTruthy();
    cleanup();
    const pushed = foldEvents([
      makeCommittedEvent(
        "git.push.requested",
        { payload: { branch: "oncue/from-the-push-1234" } },
        { sessionSequence: 1 },
      ),
    ]);
    render(<ContextRail view={pushed} repository={REPOSITORY} taskBranch="oncue/fix-it-7f3a" />);
    expect(screen.getByTestId("rail-branch-name").textContent).toBe("oncue/from-the-push-1234");
    expect(screen.queryByText("oncue/fix-it-7f3a")).toBeNull();
  });

  it("can be closed, where the screen gives it a way to", () => {
    const onClose = vi.fn();
    render(<ContextRail view={emptyView()} onClose={onClose} />);

    const close = screen.getByRole("button", { name: "Hide session details" });
    expect(close).toBe(screen.getByTestId("rail-close"));
    fireEvent.click(close);

    expect(onClose).toHaveBeenCalledTimes(1);
    cleanup();

    render(<ContextRail view={emptyView()} />);
    expect(screen.queryByTestId("rail-close")).toBeNull();
  });

  it("points at the open question's card, ahead of Continue for a run its idle stop paused", () => {
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
      makeCommittedEvent("question.asked", {}, { sessionSequence: 3 }),
      makeCommittedEvent(
        "run.paused",
        { runtimeSequence: null, payload: { reason: "idle_stop" } },
        { sessionSequence: 4 },
      ),
    ]);
    const card = document.createElement("section");
    card.dataset.testid = "question-card";
    card.scrollIntoView = vi.fn();
    document.body.append(card);

    render(<ContextRail view={view} onContinue={vi.fn()} />);

    expect(screen.queryByTestId("rail-continue")).toBeNull();
    fireEvent.click(screen.getByTestId("needs-you-question"));
    expect(screen.getByTestId("needs-you").textContent).toBe("The agent asked you a question");
    expect(card.scrollIntoView).toHaveBeenCalled();
    expect(document.activeElement).toBe(card);
    card.remove();
  });

  it("surfaces a waiting approval as the needs-you item", () => {
    const view = foldEvents([makeCommittedEvent("approval.requested", {}, { sessionSequence: 1 })]);

    render(<ContextRail view={view} />);

    expect(screen.getByTestId("needs-you")).toBeTruthy();
  });

  /**
   * A `model_failure` pause names the category in plain words (record 15), and
   * `authentication_failed` also points at settings.
   */
  it("names a model failure in plain words, without a retry or switch control", () => {
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "run.paused",
        {
          payload: {
            reason: "model_failure",
            modelFailure: {
              category: "rate_limited",
              message: "Too many requests this minute.",
              retries: 2,
            },
          },
        },
        { sessionSequence: 2 },
      ),
    ]);

    render(<ContextRail view={view} />);

    const needsYou = screen.getByTestId("needs-you");
    expect(needsYou.textContent).toBe(
      "Model request failed: the provider is rate-limiting this key. Send a message to continue the run from its last checkpoint.",
    );
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /switch/i })).toBeNull();
  });

  it("still names a model failure once its sandbox is gone, and offers Continue beneath it", () => {
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "run.paused",
        {
          payload: {
            reason: "model_failure",
            modelFailure: {
              category: "authentication_failed",
              message: "The stored key was rejected.",
              retries: 0,
            },
          },
        },
        { sessionSequence: 2 },
      ),
    ]);
    const onContinue = vi.fn();

    render(<ContextRail view={view} onContinue={onContinue} />);

    // The key is active, replaced since or never marked: the rail says what
    // Settings shows, keeps the link there, and offers Continue.
    expect(screen.getByTestId("needs-you").textContent).toBe(
      "Model request failed: the provider rejected the model key. The key is listed as active under Settings, Model providers. Replace it there if the provider still rejects it. Send a message to continue the run from its last checkpoint.Open Model providersContinue",
    );
    expect(screen.getByTestId("model-connections-link").getAttribute("href")).toBe(
      "/settings/model-providers",
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it("stops naming a model failure once the run has resumed from it", () => {
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "run.paused",
        {
          payload: {
            reason: "model_failure",
            modelFailure: {
              category: "authentication_failed",
              message: "The stored key was rejected.",
              retries: 0,
            },
          },
        },
        { sessionSequence: 2 },
      ),
      makeCommittedEvent("sandbox.provisioning", {}, { sessionSequence: 3 }),
      makeCommittedEvent("run.started", {}, { sessionSequence: 4 }),
    ]);

    render(<ContextRail view={view} />);

    expect(screen.queryByTestId("needs-you")).toBeNull();
  });

  it("points at Model providers, with a link there, when the model failure is an authentication failure", () => {
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent(
        "run.paused",
        {
          payload: {
            reason: "model_failure",
            modelFailure: {
              category: "authentication_failed",
              message: "The stored key was rejected.",
              retries: 0,
            },
          },
        },
        { sessionSequence: 2 },
      ),
    ]);

    render(<ContextRail view={view} runConnection="replaceable" onContinue={vi.fn()} />);

    // A rejected key is replaced in place, so the run continues afterwards: no new session.
    expect(screen.getByTestId("needs-you").textContent).toBe(
      "Model request failed: the provider rejected the model key. Replace the key under Settings, Model providers, then come back here to continue the run.Open Model providers",
    );
    expect(screen.getByTestId("model-connections-link").getAttribute("href")).toBe(
      "/settings/model-providers",
    );
    expect(screen.queryByTestId("rail-continue")).toBeNull();
    cleanup();

    // Only a revoked or deleted connection sends the work to a new session.
    render(<ContextRail view={view} runConnection="gone" onContinue={vi.fn()} />);
    expect(screen.getByTestId("needs-you").textContent).toBe(
      "Model request failed: the provider rejected the model key. The key this run used has since been removed. Add a working key under Settings, Model providers, then start a new session to continue the work.Open Model providers",
    );
    cleanup();

    // Before the key's state has been read, the rail names the failure and promises nothing.
    render(<ContextRail view={view} keyStateKnown={false} />);
    expect(screen.getByTestId("needs-you").textContent).toBe(
      "Model request failed: the provider rejected the model key.Open Model providers",
    );
  });

  it("still asks the generic question when a run is waiting for input without a model failure", () => {
    // With a live sandbox: a paused run whose sandbox is gone offers Continue
    // instead, which the Continue cases below cover.
    const view = foldEvents([
      makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
      makeCommittedEvent("sandbox.provisioning", {}, { sessionSequence: 2 }),
      makeCommittedEvent(
        "run.paused",
        { payload: { reason: "no_progress" } },
        { sessionSequence: 3 },
      ),
    ]);

    render(<ContextRail view={view} />);

    expect(screen.getByTestId("needs-you").textContent).toBe("The agent asked you a question");
  });

  describe("Continue", () => {
    function lostView(unsavedWorkWarning: string | null) {
      return foldEvents([
        makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
        makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
        makeCommittedEvent(
          "sandbox.stopped",
          {
            payload: {
              outcome: "failed",
              reason: "disappeared",
              checkpointId: null,
              unsavedWorkWarning,
            },
          },
          { sessionSequence: 3 },
        ),
        makeCommittedEvent(
          "run.interrupted",
          { payload: { reason: "sandbox_lost" } },
          { sessionSequence: 4 },
        ),
      ]);
    }

    it("offers to continue a run whose sandbox was lost, with the warning as plain text", async () => {
      const warning = '<img src="x" onerror="alert(1)"> 3 files were not saved';
      let finish: (result: SubmitResult) => void = () => {};
      const onContinue = vi.fn(
        () =>
          new Promise<SubmitResult>((resolve) => {
            finish = resolve;
          }),
      );
      const view = lostView(warning);
      render(<ContextRail view={view} onContinue={onContinue} />);

      const needsYou = screen.getByTestId("needs-you");
      expect(needsYou.textContent).toContain(
        "Work stopped when the sandbox was lost. Continue from the last checkpoint.",
      );
      expect(screen.getByTestId("unsaved-work-warning").textContent).toBe(warning);
      expect(needsYou.querySelector("img")).toBeNull();

      const button = screen.getByRole<HTMLButtonElement>("button", { name: "Continue" });
      fireEvent.click(button);
      expect(onContinue).toHaveBeenCalledTimes(1);
      // One click is one command: the button waits for the send to settle.
      expect(button.disabled).toBe(true);
      finish(true);
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      expect(screen.queryByTestId("rail-continue-problem")).toBeNull();
    });

    it("says when a Continue was not answered or not accepted, and lets it be pressed again", async () => {
      const onContinue = vi
        .fn<() => Promise<SubmitResult>>()
        .mockResolvedValueOnce("unanswered")
        .mockResolvedValueOnce(false);
      render(<ContextRail view={lostView(null)} onContinue={onContinue} />);
      const button = screen.getByRole<HTMLButtonElement>("button", { name: "Continue" });

      fireEvent.click(button);
      await vi.waitFor(() =>
        expect(screen.getByTestId("rail-continue-problem").textContent).toContain("didn't answer"),
      );
      fireEvent.click(button);
      await vi.waitFor(() =>
        expect(screen.getByTestId("rail-continue-problem").textContent).toContain("Not continued"),
      );
      expect(onContinue).toHaveBeenCalledTimes(2);
    });

    it("says the sandbox stopped for a paused run whose sandbox stopped at idle", () => {
      const view = foldEvents([
        makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
        makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
        makeCommittedEvent(
          "run.paused",
          { payload: { reason: "idle_stop" } },
          { sessionSequence: 3 },
        ),
        makeCommittedEvent(
          "sandbox.stopped",
          { payload: { outcome: "stopped", reason: "idle" } },
          { sessionSequence: 4 },
        ),
      ]);
      render(<ContextRail view={view} onContinue={() => true} />);

      expect(screen.getByTestId("needs-you").textContent).toBe(
        "The sandbox stopped. Continue from the last checkpoint.Continue",
      );
      expect(screen.queryByTestId("unsaved-work-warning")).toBeNull();
    });

    it("shows the line without a button when there is nothing to send with", () => {
      render(<ContextRail view={lostView(null)} />);
      expect(screen.getByTestId("needs-you").textContent).toContain("Work stopped when");
      expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    });

    it("offers nothing while a sandbox is still live, or while the object replaces it", () => {
      const lost = lostView(null);
      render(
        <ContextRail
          view={{ ...lost, sandbox: { ...lost.sandbox, state: "active" } }}
          onContinue={() => true}
        />,
      );
      expect(screen.queryByTestId("needs-you")).toBeNull();
      cleanup();

      const replaced = foldEvents([
        makeCommittedEvent("run.queued", {}, { sessionSequence: 1 }),
        makeCommittedEvent("run.started", {}, { sessionSequence: 2 }),
        makeCommittedEvent(
          "run.interrupted",
          { payload: { reason: "sandbox_replaced" } },
          { sessionSequence: 3 },
        ),
        makeCommittedEvent(
          "sandbox.stopped",
          { payload: { outcome: "stopped", reason: "lifetime_ceiling" } },
          { sessionSequence: 4 },
        ),
      ]);
      render(<ContextRail view={replaced} onContinue={() => true} />);
      expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    });
  });
});

describe("SessionHeader", () => {
  it("puts the session's menu at its left, ahead of the two toggles, under a rule", () => {
    render(
      <SessionHeader
        connection="live"
        railOpen={false}
        onToggleRail={() => {}}
        menu={<button type="button">Fix the bug</button>}
      />,
    );
    const header = screen.getByTestId("session-header");
    const order = [...header.querySelectorAll("button")].map(
      (button) => button.getAttribute("data-testid") ?? button.textContent,
    );
    expect(order).toEqual(["Fix the bug", "rail-toggle", "panel-toggle"]);
    expect(header.className).toContain("border-b");
  });

  it("shows nothing at its left without a menu, and the connection only in words while it is degraded", () => {
    const healthy = render(<SessionHeader connection="live" railOpen onToggleRail={() => {}} />);
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByTestId("session-status")).toBeNull();
    expect(screen.queryByTestId("connection-badge")).toBeNull();
    healthy.unmount();

    const caughtUp = render(
      <SessionHeader connection="caught_up" railOpen onToggleRail={() => {}} />,
    );
    expect(screen.queryByTestId("connection-badge")).toBeNull();
    caughtUp.unmount();

    for (const state of ["connecting", "reconnecting", "offline"] as const) {
      const view = render(<SessionHeader connection={state} railOpen onToggleRail={() => {}} />);
      expect(screen.getByTestId("connection-badge").textContent).toBe(CONNECTION_LABELS[state]);
      view.unmount();
    }

    render(<SessionHeader connection="offline" hasUnsentInput railOpen onToggleRail={() => {}} />);
    expect(screen.getByTestId("connection-badge").textContent).toBe("Offline · unsent message");
  });

  // One control for the panel, mirroring the sidebar's toggle on the left edge.
  it("offers one toggle for the side panel that says whether it is open", () => {
    const onTogglePanel = vi.fn();
    const closed = render(
      <SessionHeader
        connection="live"
        railOpen
        onToggleRail={() => {}}
        onTogglePanel={onTogglePanel}
      />,
    );
    const toggle = screen.getByRole("button", { name: "Open side panel" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(onTogglePanel).toHaveBeenCalledTimes(1);
    for (const label of ["View preview", "View pull request", "Open terminal", "Review changes"]) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }
    closed.unmount();

    render(<SessionHeader connection="live" railOpen onToggleRail={() => {}} panelOpen />);
    expect(
      screen.getByRole("button", { name: "Close side panel" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("says the sandbox's state in the side-panel toggle's name while it is coming up or up, and draws no dot", () => {
    const cases = [
      ["starting", "Open side panel. Sandbox starting"],
      ["running", "Open side panel. Sandbox running"],
    ] as const;
    for (const [phase, label] of cases) {
      const onTogglePanel = vi.fn();
      const view = render(
        <SessionHeader
          connection="live"
          railOpen
          onToggleRail={() => {}}
          sandboxPhase={phase}
          onTogglePanel={onTogglePanel}
        />,
      );
      const toggle = screen.getByRole("button", { name: label });
      expect(toggle).toBe(screen.getByTestId("panel-toggle"));
      expect(toggle.getAttribute("title")).toBe(label);
      // The button carries no mark for the sandbox: its icon is all it draws.
      expect(screen.queryByTestId("panel-sandbox-dot")).toBeNull();
      expect(toggle.querySelector("[data-phase]")).toBeNull();
      expect(toggle.querySelectorAll("span")).toHaveLength(0);
      expect(toggle.textContent).toBe("");
      // The name carries the state, and a press still toggles the panel.
      fireEvent.click(toggle);
      expect(onTogglePanel).toHaveBeenCalledTimes(1);
      view.unmount();
    }
    expect(panelToggleLabel(true, "starting")).toBe("Close side panel. Sandbox starting");
    expect(panelToggleLabel(true, "running")).toBe("Close side panel. Sandbox running");
  });

  it("names no sandbox state before a sandbox, or once it has stopped or failed, and draws no dot then either", () => {
    for (const phase of ["none", "stopped", "failed"] as const) {
      const view = render(
        <SessionHeader connection="live" railOpen onToggleRail={() => {}} sandboxPhase={phase} />,
      );
      expect(screen.queryByTestId("panel-sandbox-dot")).toBeNull();
      const toggle = screen.getByRole("button", { name: "Open side panel" });
      expect(toggle.getAttribute("title")).toBe("Open side panel");
      expect(toggle.querySelector("[data-phase]")).toBeNull();
      expect(toggle.querySelectorAll("span")).toHaveLength(0);
      view.unmount();
    }
    expect(panelToggleLabel(false, "none")).toBe("Open side panel");
    expect(panelToggleLabel(true, "stopped")).toBe("Close side panel");
    expect(panelToggleLabel(false, "failed")).toBe("Open side panel");
    expect(panelToggleLabel(false, "running", true)).toBe(
      "Open side panel. Sandbox running. Terminal open",
    );
  });

  it("offers one toggle for the session details that says whether they are open", () => {
    const onToggleRail = vi.fn();
    const closed = render(
      <SessionHeader connection="live" railOpen={false} onToggleRail={onToggleRail} />,
    );
    const open = screen.getByRole("button", { name: "Open session details" });
    expect(open).toBe(screen.getByTestId("rail-toggle"));
    expect(open.getAttribute("aria-pressed")).toBe("false");
    expect(open.getAttribute("title")).toBe("Open session details");
    fireEvent.click(open);
    expect(onToggleRail).toHaveBeenCalledTimes(1);
    closed.unmount();

    // The button stays while the details are open, and a press closes them.
    render(<SessionHeader connection="live" railOpen onToggleRail={onToggleRail} />);
    const close = screen.getByRole("button", { name: "Close session details" });
    expect(close).toBe(screen.getByTestId("rail-toggle"));
    expect(close.getAttribute("aria-pressed")).toBe("true");
    expect(close.getAttribute("title")).toBe("Close session details");
    expect(screen.queryByRole("button", { name: "Open session details" })).toBeNull();
    fireEvent.click(close);
    expect(onToggleRail).toHaveBeenCalledTimes(2);
  });
});

describe("stopSandboxOutcome", () => {
  it("turns each answer from the stop route into what the dialog says", async () => {
    const answers: [number, unknown, { ok: boolean; message?: string; notice?: string }][] = [
      [200, { generation: 1 }, { ok: true }],
      [202, { generation: 1 }, { ok: true, notice: "Stopping the sandbox…" }],
      [
        409,
        { error: "not_running" },
        { ok: false, message: "There is no running sandbox to stop." },
      ],
      [401, {}, { ok: false, message: "You're signed out. Sign in again to stop the sandbox." }],
      [502, { message: "Modal timed out." }, { ok: false, message: "Modal timed out." }],
      [500, {}, { ok: false, message: "OnCue couldn't reach the server. Try again." }],
    ];
    for (const [status, body, expected] of answers) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify(body), { status })),
      );
      await expect(stopSandboxOutcome("sess")).resolves.toEqual(expected);
    }
    vi.unstubAllGlobals();
  });
});

describe("keepAliveOutcome", () => {
  it("turns each answer from the keep-alive route into what the panel says", async () => {
    const expiresAt = "2026-09-02T01:00:00.000Z";
    const answers: [number, unknown, unknown][] = [
      [200, { expiresAt }, { ok: true, expiresAt }],
      [409, { error: "not_running" }, { ok: false, message: "The sandbox is not running." }],
      [
        403,
        {},
        { ok: false, message: "You're signed out. Sign in again to keep the sandbox running." },
      ],
      [500, {}, { ok: false, message: "OnCue couldn't reach the server. Try again." }],
    ];
    for (const [status, body, expected] of answers) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify(body), { status })),
      );
      await expect(keepAliveOutcome("sess")).resolves.toEqual(expected);
    }
    vi.unstubAllGlobals();
  });
});

describe("PullRequestPane", () => {
  const editing = { named: null, slug: "fix-it-1a2b", onSlugChange: () => undefined };

  it("says the branch a new task branch starts from, or the default branch for an older session", () => {
    render(
      <PullRequestPane view={emptyView()} branch={{ ...editing, baseBranch: "release/1.4" }} />,
    );
    expect(screen.getByTestId("panel-branch-base").textContent).toBe("Started from release/1.4.");
    cleanup();
    render(<PullRequestPane view={emptyView()} branch={editing} />);
    expect(screen.getByTestId("panel-branch-base").textContent).toBe(
      "Started from the default branch.",
    );
  });

  it("names an existing branch the session pushes to, with no name to edit", () => {
    render(
      <PullRequestPane
        view={emptyView()}
        branch={{ ...editing, named: "feature/login", existing: true }}
      />,
    );
    expect(screen.getByTestId("panel-branch-name").textContent).toBe("feature/login");
    expect(screen.getByTestId("panel-branch-base").textContent).toContain("pushes to it directly");
  });

  it("links an adopted pull request, which arrives without a URL, and says its base when known", () => {
    const adopted = foldEvents([
      makeCommittedEvent(
        "pull_request.updated",
        { payload: { number: 7 } },
        { sessionSequence: 1 },
      ),
    ]);
    render(<PullRequestPane view={adopted} branch={{ ...editing, repository: "acme/widgets" }} />);
    expect(screen.getByTestId("pull-request-link").getAttribute("href")).toBe(
      "https://github.com/acme/widgets/pull/7",
    );
    expect(screen.queryByTestId("pull-request-base")).toBeNull();
    cleanup();

    const opened = foldEvents([
      makeCommittedEvent(
        "pull_request.created",
        { payload: { number: 3, baseBranch: "release/1.4" } },
        { sessionSequence: 1 },
      ),
    ]);
    render(<PullRequestPane view={opened} branch={editing} />);
    expect(screen.getByTestId("pull-request-base").textContent).toBe("Into release/1.4");
  });

  it("builds a link only from a repository name that looks like one", () => {
    expect(pullRequestUrl(null, undefined, 1)).toBeNull();
    expect(pullRequestUrl(null, "evil.com/x/../y", 1)).toBeNull();
    expect(pullRequestUrl(null, "acme/widgets", 2)).toBe("https://github.com/acme/widgets/pull/2");
    expect(pullRequestUrl("https://github.com/acme/widgets/pull/3", "x/y", 3)).toBe(
      "https://github.com/acme/widgets/pull/3",
    );
  });
});
