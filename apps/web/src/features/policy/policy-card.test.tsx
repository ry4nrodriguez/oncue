import type { AnswerHandler, CommandOutcome } from "@oncue/client";
import { AGENT_LEVEL_HINTS } from "@oncue/client";
import { foldEvents, type SessionView } from "@oncue/protocol";
import { makeCommittedEvent, testSessionPolicy } from "@oncue/protocol/testing";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextRail } from "@/features/session/ContextRail";
import { PullRequestPane } from "@/features/session/PullRequestPane";
import { TimelineRow } from "@/features/session/Timeline";
import type { PolicyAnswer } from "./PolicyCard";

afterEach(cleanup);

const stored = testSessionPolicy();
const pushing = testSessionPolicy({
  version: 2,
  push: "auto",
  pullRequest: "auto_after_verification",
});

const proposed = (sessionSequence: number, proposalId = "prop_1") =>
  makeCommittedEvent(
    "policy.proposed",
    {
      eventId: `evt_policy_${sessionSequence}`,
      payload: {
        proposalId,
        triggeringMessageId: null,
        from: stored,
        to: pushing,
        direction: "widening",
        rationale: "The user asked to push and open a draft PR.",
      },
    },
    { sessionSequence },
  );

const updated = (sessionSequence: number, confirmedBy: string, from = stored, to = pushing) =>
  makeCommittedEvent(
    "policy.updated",
    {
      eventId: `evt_policy_${sessionSequence}`,
      payload: {
        proposalId: confirmedBy === "user_confirmation" ? "prop_1" : null,
        from,
        to,
        confirmedBy: confirmedBy as "system",
        userId: null,
        effectiveAt: "2026-09-20T00:00:00.000Z",
      },
    },
    { sessionSequence },
  );

/** Each row on its own, as `change-card.test.tsx` does: the scrolling `Timeline` needs a ResizeObserver jsdom has none of. */
const ACCEPTED: CommandOutcome = { kind: "acknowledged" };

function timeline(
  view: SessionView,
  onPolicyAnswer: AnswerHandler<PolicyAnswer> = vi.fn<AnswerHandler<PolicyAnswer>>(() => ACCEPTED),
) {
  render(
    <div>
      {view.timeline.map((item) => (
        <TimelineRow key={item.sequence} view={view} item={item} onPolicyAnswer={onPolicyAnswer} />
      ))}
    </div>,
  );
  return onPolicyAnswer;
}

describe("the confirmation card", () => {
  it("sends one answer for a double click, on either button", async () => {
    const onAnswer = timeline(foldEvents([proposed(1)]));
    const card = screen.getByTestId("policy-card");

    fireEvent.click(within(card).getByRole("button", { name: "Allow" }));
    fireEvent.click(within(card).getByRole("button", { name: "Allow" }));
    fireEvent.click(within(card).getByRole("button", { name: "Decline" }));
    await act(async () => {});

    expect(onAnswer).toHaveBeenCalledTimes(1);
    // Accepted: both stay off until the view moves past the proposal.
    expect(within(card).getByRole<HTMLButtonElement>("button", { name: "Allow" }).disabled).toBe(
      true,
    );
  });

  it("frees the buttons and says why when an answer is refused or does not leave", async () => {
    const onAnswer = timeline(
      foldEvents([proposed(1)]),
      vi
        .fn<AnswerHandler<PolicyAnswer>>()
        .mockResolvedValueOnce({
          kind: "rejected",
          reason: "wrong_state",
          detail: "the proposal is no longer open",
        })
        .mockReturnValueOnce({ kind: "not_sent" }),
    );
    const card = screen.getByTestId("policy-card");

    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Allow" }));
    });
    expect(within(card).getByTestId("policy-problem").textContent).toBe(
      "Not accepted: the proposal is no longer open.",
    );
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Decline" }));
    });
    expect(within(card).getByTestId("policy-problem").textContent).toContain("Not sent");
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it("asks the exact change in one line and allows it with the proposal and the version it was drawn from", () => {
    const onAnswer = timeline(foldEvents([proposed(1)]));
    const card = screen.getByTestId("policy-card");
    // One line naming every field that moves with its new value (records 09 and 13).
    expect(
      within(card).getByText(
        "Allow the agent to push by itself and the agent to open a draft PR by itself?",
      ),
    ).toBeTruthy();
    expect(within(card).queryAllByTestId("policy-change-line")).toEqual([]);
    expect(
      within(card)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Decline", "Allow"]);

    fireEvent.click(within(card).getByRole("button", { name: "Allow" }));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({
      action: "confirm",
      proposalId: "prop_1",
      policyVersion: 1,
    });
  });

  // Record 07: the branch is named when the session is created, so neither the
  // card nor the rail sends a name.
  it("sends no branch name with Allow, and shows no branch field", () => {
    const onAnswer = vi.fn<AnswerHandler<PolicyAnswer>>(() => ACCEPTED);
    const view = foldEvents([proposed(1)]);
    render(
      <div>
        {view.timeline.map((item) => (
          <TimelineRow key={item.sequence} view={view} item={item} onPolicyAnswer={onAnswer} />
        ))}
      </div>,
    );
    expect(screen.queryByTestId("branch-name-input")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(onAnswer.mock.calls[0]?.[0]).not.toHaveProperty("branchName");
  });

  it("the rail's choice of what the agent may do names no branch, named or not", () => {
    for (const taskBranch of [null, "oncue/fix-it-1a2b"]) {
      const onSetPolicy = vi.fn();
      render(
        <ContextRail
          view={foldEvents([])}
          repository="acme/widgets"
          taskBranch={taskBranch}
          onSetPolicy={onSetPolicy}
        />,
      );
      fireEvent.click(screen.getByTestId("rail-agent-can-itself"));
      expect(onSetPolicy).toHaveBeenCalledExactlyOnceWith(
        expect.not.objectContaining({ branchName: expect.anything() }),
      );
      cleanup();
    }
  });

  it("declines by proposal id", () => {
    const onAnswer = timeline(foldEvents([proposed(1)]));
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ action: "decline", proposalId: "prop_1" });
  });

  it("draws the version from the policy in force, not the default, once one exists", () => {
    const onAnswer = timeline(
      foldEvents([updated(1, "product_control", stored, { ...stored, version: 2 }), proposed(2)]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(onAnswer).toHaveBeenCalledWith(expect.objectContaining({ policyVersion: 2 }));
  });

  it("has no buttons where no command can be sent", () => {
    render(
      <div>
        {foldEvents([proposed(1)]).timeline.map((item) => (
          <TimelineRow key={item.sequence} view={foldEvents([proposed(1)])} item={item} />
        ))}
      </div>,
    );
    expect(screen.getByTestId("policy-card")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });

  it("becomes a plain line once confirmed, and the update says who confirmed it", () => {
    timeline(foldEvents([proposed(1), updated(2, "user_confirmation")]));
    expect(screen.queryByTestId("policy-card")).toBeNull();
    expect(screen.getByTestId("row-policy-proposed")).toBeTruthy();
    const row = screen.getByTestId("row-policy-updated");
    expect(within(row).getByText("You confirmed a Git behavior change")).toBeTruthy();
    expect(within(row).getAllByTestId("policy-change-line")).toHaveLength(2);
  });

  it("only the newest proposal is a card; the one it replaced is a line", () => {
    timeline(foldEvents([proposed(1, "prop_old"), proposed(2, "prop_1")]));
    expect(screen.getAllByTestId("policy-card")).toHaveLength(1);
    expect(screen.getAllByTestId("row-policy-proposed")).toHaveLength(1);
  });

  it("shows a decline, and the incident rule's lock-down in its own words", () => {
    timeline(
      foldEvents([
        proposed(1),
        makeCommittedEvent(
          "policy.declined",
          {
            eventId: "evt_policy_declined",
            payload: {
              proposalId: "prop_1",
              userId: "user_1",
              declinedAt: "2026-09-20T00:00:00.000Z",
            },
          },
          { sessionSequence: 2 },
        ),
        updated(3, "system", stored, {
          ...stored,
          version: 2,
          push: "never",
          pullRequest: "never",
        }),
      ]),
    );
    expect(screen.queryByTestId("policy-card")).toBeNull();
    expect(screen.getByTestId("row-policy-declined")).toBeTruthy();
    expect(
      screen.getByText("OnCue turned pushing off after a push outside this session's branch"),
    ).toBeTruthy();
  });
});

describe("the rail's pull request row", () => {
  const created = (url: string) =>
    makeCommittedEvent(
      "pull_request.created",
      {
        payload: {
          number: 7,
          url,
          title: "Add a README section",
          draft: true,
          baseBranch: "main",
          headBranch: "oncue/readme-1a2b",
          headSha: "0123456789abcdef0123456789abcdef01234567",
          verificationSectionVersion: 1,
        },
      },
      { sessionSequence: 1 },
    );

  it("the rail names the pull request and opens the tab; the tab links to GitHub over https, and only over https", () => {
    const onOpenPullRequest = vi.fn();
    const view = foldEvents([created("https://github.com/acme/widgets/pull/7")]);
    render(
      <ContextRail view={view} repository="acme/widgets" onOpenPullRequest={onOpenPullRequest} />,
    );
    expect(screen.getByTestId("rail-pull-request").textContent).toBe("#7 · draft");
    fireEvent.click(screen.getByTestId("rail-pull-request-open"));
    expect(onOpenPullRequest).toHaveBeenCalledOnce();
    cleanup();

    const branch = { named: "oncue/fix-it-7f3a" };
    render(<PullRequestPane view={view} branch={branch} />);
    const link = screen.getByTestId("pull-request-link");
    expect(link.getAttribute("href")).toBe("https://github.com/acme/widgets/pull/7");
    expect(link.getAttribute("rel")).toBe("noreferrer noopener");
    expect(screen.getByTestId("panel-branch-name").textContent).toBe("oncue/fix-it-7f3a");
    cleanup();

    // A payload that carries anything but https is named, never followed.
    for (const url of ["javascript:alert(1)", "http://github.com/acme/widgets/pull/7", "nope"]) {
      render(<PullRequestPane view={foldEvents([created(url)])} branch={branch} />);
      expect(screen.queryByTestId("pull-request-link")).toBeNull();
      expect(screen.getByTestId("panel-pull-request").textContent).toContain("#7 · draft");
      cleanup();
    }
  });

  it("the tab shows an older session's branch as named at the first push, with nothing to type", () => {
    render(<PullRequestPane view={foldEvents([])} branch={{ named: null }} />);
    expect(screen.queryByTestId("branch-name-input")).toBeNull();
    expect(screen.getByTestId("panel-branch-unnamed").textContent).toContain("first push");
    // With nothing pushed or opened the pane is one centred block, not empty sections.
    const pane = screen.getByTestId("panel-pull-request");
    expect(pane.textContent).toContain("No pull request yet");
    expect(pane.querySelector("[data-pane-empty]")).not.toBeNull();
    expect(pane.querySelector("section")).toBeNull();
    cleanup();
    // Once the branch has a name the sections are back, each a card.
    render(<PullRequestPane view={foldEvents([])} branch={{ named: "oncue/fix-it-7f3a" }} />);
    const named = screen.getByTestId("panel-pull-request");
    expect(named.querySelector("[data-pane-empty]")).toBeNull();
    expect(named.querySelectorAll("section")).toHaveLength(3);
    expect(named.textContent).toContain("None yet");
  });
});

describe("the rail's choice of what the agent may do by itself", () => {
  const level = (name: "ask" | "itself" | "only_me") =>
    screen.getByTestId<HTMLButtonElement>(`rail-agent-can-${name}`);
  const pressed = () =>
    (["ask", "itself", "only_me"] as const).filter(
      (name) => level(name).getAttribute("aria-pressed") === "true",
    );

  it("reads the default before any policy event as Ask first, and each other level writes its policy", async () => {
    const onSetPolicy = vi.fn();
    render(
      <ContextRail
        view={foldEvents([])}
        repository="acme/widgets"
        taskBranch="oncue/fix-it-7f3a"
        onSetPolicy={onSetPolicy}
      />,
    );
    // The choice is one of the session's settings.
    const choice = within(screen.getByTestId("rail-settings")).getByRole("group", {
      name: "Agent pushes and opens pull requests",
    });
    expect(
      within(choice)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Ask first", "Do it itself", "Only me"]);
    expect(pressed()).toEqual(["ask"]);
    // What each level means is on its own button's hover, whichever is in force; nothing is spelled out under them.
    for (const name of ["ask", "itself", "only_me"] as const) {
      expect(level(name).getAttribute("title")).toBe(AGENT_LEVEL_HINTS[name]);
    }
    expect(screen.queryByTestId("rail-agent-can-hint")).toBeNull();
    expect(AGENT_LEVEL_HINTS.ask).toBe(
      "It asks you before it pushes, unless your message already said to.",
    );

    // The level in force is not a change, so pressing it sends nothing.
    fireEvent.click(level("ask"));
    expect(onSetPolicy).not.toHaveBeenCalled();

    fireEvent.click(level("itself"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 1,
      commit: "auto",
      push: "auto",
      pullRequest: "auto_after_verification",
      agentPush: "ask",
    });
    await act(async () => {});
    fireEvent.click(level("only_me"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 1,
      commit: "auto",
      push: "manual",
      pullRequest: "manual",
      agentPush: "off",
    });
    expect(onSetPolicy).toHaveBeenCalledTimes(2);
  });

  it("shows the level the stored policy stands for, and has no choice where no command can be sent", async () => {
    const onSetPolicy = vi.fn();
    const view = foldEvents([updated(1, "user_confirmation")]);
    const { unmount } = render(
      <ContextRail view={view} repository="acme/widgets" onSetPolicy={onSetPolicy} />,
    );
    expect(pressed()).toEqual(["itself"]);
    expect(level("itself").getAttribute("title")).toBe(
      "It pushes and opens a draft pull request when the work is ready.",
    );
    // On a branch of the session's own, the level means what its hover says: no exception to spell out.
    expect(screen.queryByTestId("rail-agent-can-hint")).toBeNull();
    fireEvent.click(level("ask"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 2,
      commit: "auto",
      push: "manual",
      pullRequest: "manual",
      agentPush: "ask",
    });
    await act(async () => {});
    fireEvent.click(level("only_me"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 2,
      commit: "auto",
      push: "manual",
      pullRequest: "manual",
      agentPush: "off",
    });
    unmount();

    render(<ContextRail view={view} repository="acme/widgets" />);
    expect(screen.queryByTestId("rail-agent-can")).toBeNull();
    cleanup();

    // A policy that turned the agent's offer off reads as the person's alone.
    const mine = foldEvents([
      updated(1, "product_control", stored, { ...stored, version: 2, agentPush: "off" }),
    ]);
    render(<ContextRail view={mine} repository="acme/widgets" onSetPolicy={onSetPolicy} />);
    expect(pressed()).toEqual(["only_me"]);
    expect(level("only_me").getAttribute("title")).toBe(
      "It never pushes. Push and Create PR are yours.",
    );
    expect(screen.queryByTestId("rail-agent-can-hint")).toBeNull();
    fireEvent.click(level("ask"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 2,
      commit: "auto",
      push: "manual",
      pullRequest: "manual",
      agentPush: "ask",
    });
    cleanup();

    // With pushing off for the session no level is in force, and the rail says choosing one undoes that.
    const off = foldEvents([
      updated(1, "system", stored, { ...stored, version: 2, push: "never", pullRequest: "never" }),
    ]);
    render(<ContextRail view={off} repository="acme/widgets" onSetPolicy={onSetPolicy} />);
    expect(pressed()).toEqual([]);
    expect(screen.getByTestId("rail-agent-can-hint").textContent).toBe(
      "Pushing is off for this session. Choosing one turns it back on.",
    );
    fireEvent.click(level("ask"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 2,
      commit: "auto",
      push: "manual",
      pullRequest: "never",
      agentPush: "ask",
    });
  });

  it("leaves pull requests off at every level once they were turned off altogether", async () => {
    const onSetPolicy = vi.fn();
    const view = foldEvents([
      updated(1, "user_confirmation", stored, { ...pushing, pullRequest: "never" }),
    ]);
    render(<ContextRail view={view} repository="acme/widgets" onSetPolicy={onSetPolicy} />);
    expect(pressed()).toEqual(["itself"]);
    fireEvent.click(level("ask"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 2,
      commit: "auto",
      push: "manual",
      pullRequest: "never",
      agentPush: "ask",
    });
    await act(async () => {});
    fireEvent.click(level("only_me"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 2,
      commit: "auto",
      push: "manual",
      pullRequest: "never",
      agentPush: "off",
    });
    cleanup();

    const asking = foldEvents([
      updated(1, "product_control", stored, { ...stored, version: 2, pullRequest: "never" }),
    ]);
    render(<ContextRail view={asking} repository="acme/widgets" onSetPolicy={onSetPolicy} />);
    fireEvent.click(level("itself"));
    expect(onSetPolicy).toHaveBeenLastCalledWith({
      policyVersion: 2,
      commit: "auto",
      push: "auto",
      pullRequest: "never",
      agentPush: "ask",
    });
  });

  it("says the agent still asks first on a branch that already existed, only while it may push by itself", () => {
    const itself = foldEvents([updated(1, "user_confirmation")]);
    render(
      <ContextRail
        view={itself}
        repository="acme/widgets"
        taskBranch="feature/login"
        existingBranch
        onSetPolicy={vi.fn()}
      />,
    );
    expect(pressed()).toEqual(["itself"]);
    expect(screen.getByTestId("rail-agent-can-hint").textContent).toBe(
      "On a branch that already existed, it still asks first.",
    );
    cleanup();

    render(
      <ContextRail
        view={foldEvents([])}
        repository="acme/widgets"
        taskBranch="feature/login"
        existingBranch
        onSetPolicy={vi.fn()}
      />,
    );
    // Asking first is what an existing branch gets anyway, so there is no exception to name.
    expect(pressed()).toEqual(["ask"]);
    expect(screen.queryByTestId("rail-agent-can-hint")).toBeNull();
    expect(level("ask").getAttribute("title")).toBe(AGENT_LEVEL_HINTS.ask);
  });

  it("frees the choice and says why when the change is refused", async () => {
    const onSetPolicy = vi.fn(
      async (): Promise<CommandOutcome> => ({
        kind: "rejected",
        reason: "wrong_state",
        detail: "the policy moved on",
      }),
    );
    render(
      <ContextRail view={foldEvents([])} repository="acme/widgets" onSetPolicy={onSetPolicy} />,
    );
    fireEvent.click(level("itself"));
    // One click is one command: the choice waits for the answer.
    expect(level("only_me").disabled).toBe(true);
    await act(async () => {});
    expect(screen.getByTestId("rail-policy-problem").textContent).toContain("the policy moved on");
    expect(level("only_me").disabled).toBe(false);
    expect(pressed()).toEqual(["ask"]);
  });
});
