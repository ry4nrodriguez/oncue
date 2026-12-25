// GitHub's CI in the Pull request tab and the Tests tab: shown as GitHub's,
// never as OnCue's checks, and refreshed only by the person's Refresh.

import { foldEvents, type RunId } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TestsView } from "@/features/verification/TestsView";
import { PullRequestPane } from "./PullRequestPane";

afterEach(cleanup);

const observed = (sequence: number, overrides: Record<string, unknown> = {}) =>
  makeCommittedEvent(
    "ci.observed",
    { payload: { ...makeCommittedEvent("ci.observed").payload, ...overrides } as never },
    { sessionSequence: sequence },
  );

describe("the Pull request tab's GitHub CI", () => {
  it("asks for a push before anything was pushed", () => {
    render(<PullRequestPane view={foldEvents([])} branch={{ named: "oncue/x-1a2b" }} />);
    expect(screen.getByTestId("github-ci-unpushed")).toBeTruthy();
    expect(screen.queryByTestId("github-ci-refresh")).toBeNull();
  });

  it("shows GitHub's checks for the head, and Refresh sends one command", async () => {
    const refreshCi = vi.fn(async () => ({ kind: "acknowledged" as const }));
    render(
      <PullRequestPane
        view={foldEvents([observed(1)])}
        branch={{
          named: "oncue/x-1a2b",
          actions: { push: vi.fn(), openPullRequest: vi.fn(), refreshCi },
        }}
      />,
    );
    expect(screen.getByTestId("github-ci-head").textContent).toContain(
      "Reported by GitHub for c0ffee0",
    );
    expect(screen.getByTestId("github-ci-check-state").textContent).toBe("Failed");
    expect(screen.getByTestId("panel-github-ci").textContent).not.toMatch(/verified/i);
    fireEvent.click(screen.getByTestId("github-ci-refresh"));
    await act(async () => {});
    expect(refreshCi).toHaveBeenCalledOnce();
    // Accepted, with a read that changed nothing the view shows: the button rests
    // and can be pressed again, rather than looking stuck.
    const button = screen.getByTestId("github-ci-refresh");
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await act(async () => {});
    expect(refreshCi).toHaveBeenCalledTimes(2);
  });

  it("says when OnCue lacks the Checks permission, and counts an existing branch as pushed", () => {
    render(
      <PullRequestPane
        view={foldEvents([makeCommittedEvent("ci.read_failed", {}, { sessionSequence: 1 })])}
        branch={{ named: "feature/x", existing: true }}
      />,
    );
    expect(screen.getByTestId("github-ci-gap").textContent).toContain("Checks permission");
  });

  it("names any other failed read as unreadable, and says when the answer failed", async () => {
    const refreshCi = vi.fn(async () => ({ kind: "unanswered" as const }));
    render(
      <PullRequestPane
        view={foldEvents([
          makeCommittedEvent(
            "ci.read_failed",
            { payload: { reason: "branch_missing", observedAt: "2026-11-21T10:05:00.000Z" } },
            { sessionSequence: 1 },
          ),
        ])}
        branch={{
          named: "feature/x",
          existing: true,
          actions: { push: vi.fn(), openPullRequest: vi.fn(), refreshCi },
        }}
      />,
    );
    expect(screen.getByTestId("github-ci-gap").textContent).toContain("did not answer");
    fireEvent.click(screen.getByTestId("github-ci-refresh"));
    await act(async () => {});
    expect(screen.getByRole("status").textContent).toContain("didn't answer");
  });
});

describe("the Tests tab's GitHub CI", () => {
  it("is absent before any read", () => {
    render(<TestsView view={foldEvents([])} sessionId="s" runId={null} />);
    expect(screen.queryByTestId("tests-github-ci")).toBeNull();
  });

  it("sits apart from OnCue's checks, labelled as not OnCue's, with the commit it ran on", () => {
    render(<TestsView view={foldEvents([observed(1)])} sessionId="s" runId={"run_1" as RunId} />);
    const block = screen.getByTestId("tests-github-ci");
    expect(block.textContent).toContain("GitHub CI (not OnCue's checks)");
    expect(screen.getByTestId("tests-github-ci-revision").textContent).toContain("c0ffee0");
    expect(screen.queryByTestId("github-ci-head")).toBeNull();
  });

  it("shows a failed read even with no head", () => {
    render(
      <TestsView
        view={foldEvents([makeCommittedEvent("ci.read_failed", {}, { sessionSequence: 1 })])}
        sessionId="s"
        runId={null}
      />,
    );
    expect(screen.getByTestId("github-ci-gap")).toBeTruthy();
    expect(screen.queryByTestId("tests-github-ci-revision")).toBeNull();
  });
});
