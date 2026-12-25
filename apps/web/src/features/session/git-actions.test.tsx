// Record 07: the Push and Create PR buttons, the state behind them, and the
// composer's per-message toggle.

import { gitButtonStates, PULL_REQUEST_OFF, PUSH_OFF, UPDATE_OFF } from "@oncue/client";
import { foldEvents } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PullRequestPane } from "./PullRequestPane";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

type Spec = readonly [Parameters<typeof makeCommittedEvent>[0], Record<string, unknown>?];

/** The events in order, numbered from 1 as the object commits them. */
function fold(...specs: readonly Spec[]) {
  return foldEvents(
    specs.map(([type, payload], index) =>
      makeCommittedEvent(
        type,
        (payload === undefined
          ? { eventId: `evt_${index + 1}` }
          : { eventId: `evt_${index + 1}`, payload }) as never,
        { sessionSequence: index + 1 },
      ),
    ),
  );
}

const ENDED_RUN: readonly Spec[] = [
  ["run.queued"],
  ["run.started"],
  ["run.completed_with_warnings"],
];
const SANDBOX_UP: readonly Spec[] = [["sandbox.provisioning"], ["sandbox.attached"]];

describe("the Pull request tab's buttons", () => {
  it("pushes, pushes anyway, and creates the draft pull request through the commands it was given", async () => {
    const push = vi.fn(async () => ({ kind: "acknowledged" }) as const);
    const openPullRequest = vi.fn(async () => ({ kind: "acknowledged" }) as const);
    const view = fold(
      ...SANDBOX_UP,
      ...ENDED_RUN,
      ["git.push.requested"],
      ["git.push.completed"],
      [
        "git.action.refused",
        {
          action: "push",
          source: "user",
          reason: "checks_failed",
          message: "OnCue did not push: its checks found a new failure in this code.",
        },
      ],
    );
    render(
      <PullRequestPane
        view={view}
        branch={{ named: "oncue/fix-it-7f3a", actions: { push, openPullRequest } }}
      />,
    );
    expect(screen.getByTestId("git-refusal").textContent).toContain("new failure");
    fireEvent.click(screen.getByTestId("git-push"));
    await act(async () => {});
    expect(push).toHaveBeenCalledExactlyOnceWith(false);
    fireEvent.click(screen.getByTestId("git-push-anyway"));
    await act(async () => {});
    expect(push).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByTestId("git-open-pull-request"));
    await act(async () => {});
    expect(openPullRequest).toHaveBeenCalledOnce();
  });

  it("keeps the buttons off with the reason, and shows none on a read-only surface", () => {
    const actions = { push: vi.fn(), openPullRequest: vi.fn() };
    render(<PullRequestPane view={fold()} branch={{ named: null, actions }} />);
    expect(screen.getByTestId<HTMLButtonElement>("git-push").disabled).toBe(true);
    expect(screen.getByTestId("git-push-off").textContent).toBe(PUSH_OFF.noRun);
    expect(screen.getByTestId<HTMLButtonElement>("git-open-pull-request").disabled).toBe(true);
    expect(screen.getByTestId("git-open-pull-request-off").textContent).toBe(
      PULL_REQUEST_OFF.notPushed,
    );
    cleanup();
    render(<PullRequestPane view={fold()} branch={{ named: null }} />);
    expect(screen.queryByTestId("git-push")).toBeNull();
    expect(screen.queryByTestId("git-open-pull-request")).toBeNull();
  });
});

describe("update from base and cleanup (record 07)", () => {
  const merged: Spec = [
    "pull_request.state_changed",
    {
      number: 1,
      from: "draft",
      to: "merged",
      actor: "octocat",
      mergedSha: null,
      changedAt: "2026-09-20T00:00:00.000Z",
    },
  ];
  const updated = (outcome: string, files: readonly string[] = []): Spec => [
    "git.base.updated",
    { baseBranch: "main", baseSha: null, headSha: null, outcome, files, failure: null },
  ];

  it("offers Update from base with the sandbox up and no run working, and words each outcome", () => {
    expect(gitButtonStates(fold(), { existingBranch: false }).updateOff).toBe(UPDATE_OFF.stopped);
    expect(
      gitButtonStates(fold(...SANDBOX_UP, ["run.queued"], ["run.started"]), {
        existingBranch: false,
      }).updateOff,
    ).toBe(UPDATE_OFF.running);
    const lines = ["merged", "fast_forwarded", "up_to_date", "failed"].map(
      (outcome) =>
        gitButtonStates(fold(...SANDBOX_UP, ...ENDED_RUN, updated(outcome)), {
          existingBranch: false,
        }).baseUpdateLine,
    );
    expect(lines).toEqual([
      "Merged main into the branch. Push to send it to GitHub.",
      "Brought the branch up to main. Push to send it to GitHub.",
      "Already up to date with main.",
      "Could not update from main. Nothing changed; try again.",
    ]);
    const one = gitButtonStates(fold(...SANDBOX_UP, ...ENDED_RUN, updated("conflicts", ["a.ts"])), {
      existingBranch: false,
    });
    expect(one).toMatchObject({ updateOff: null, conflictFiles: ["a.ts"] });
    expect(one.baseUpdateLine).toContain("conflicts in 1 file.");
    expect(
      gitButtonStates(fold(...SANDBOX_UP, updated("conflicts", ["a.ts", "b.ts"])), {
        existingBranch: false,
      }).baseUpdateLine,
    ).toContain("conflicts in 2 files.");
  });

  it("offers cleanup once the pull request is merged, never on a branch the session did not make, and says when it is done", () => {
    const finished = fold(...SANDBOX_UP, ...ENDED_RUN, ["pull_request.created"], merged);
    expect(gitButtonStates(finished, { existingBranch: false }).offersCleanup).toBe(true);
    expect(gitButtonStates(finished, { existingBranch: true }).offersCleanup).toBe(false);
    const done = fold(...SANDBOX_UP, ...ENDED_RUN, ["pull_request.created"], merged, [
      "git.branch.deleted",
    ]);
    expect(gitButtonStates(done, { existingBranch: false })).toMatchObject({
      offersCleanup: false,
      branchDeletedLine: expect.stringContaining("deleted on GitHub"),
    });
  });

  it("sends Update from base, Delete branch, and Ask the agent to resolve through the actions it was given", async () => {
    const actions = {
      push: vi.fn(async () => ({ kind: "acknowledged" }) as const),
      openPullRequest: vi.fn(async () => ({ kind: "acknowledged" }) as const),
      updateFromBase: vi.fn(async () => ({ kind: "acknowledged" }) as const),
      cleanup: vi.fn(async () => ({ kind: "acknowledged" }) as const),
      askToResolve: vi.fn(async () => true),
    };
    const view = fold(
      ...SANDBOX_UP,
      ...ENDED_RUN,
      ["pull_request.created"],
      merged,
      updated("conflicts", ["src/a.ts"]),
    );
    render(
      <PullRequestPane
        view={view}
        branch={{ named: "oncue/fix-it-7f3a", baseBranch: "main", actions }}
      />,
    );
    expect(screen.getByTestId("git-update-from-base").textContent).toBe("Update from main");
    fireEvent.click(screen.getByTestId("git-update-from-base"));
    fireEvent.click(screen.getByTestId("git-cleanup"));
    fireEvent.click(screen.getByTestId("git-ask-to-resolve"));
    await act(async () => {});
    expect(actions.updateFromBase).toHaveBeenCalledOnce();
    expect(actions.cleanup).toHaveBeenCalledOnce();
    expect(actions.askToResolve).toHaveBeenCalledExactlyOnceWith(["src/a.ts"]);
    expect(screen.getByTestId("git-conflict-files").textContent).toContain("src/a.ts");
  });
});
