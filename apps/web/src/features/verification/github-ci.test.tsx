import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type GitHubCiHead, GitHubCiList } from "./GitHubCi";
import {
  GITHUB_CI_DISCLAIMER,
  githubCheckWords,
  githubCiSummary,
  pushedByWords,
  UNKNOWN_CHECK_WORDS,
} from "./github-ci-words";

afterEach(cleanup);

describe("githubCheckWords", () => {
  it("words each completed conclusion, colouring only failures", () => {
    const cases: [string, string, string][] = [
      ["success", "Passed", "plain"],
      ["failure", "Failed", "danger"],
      ["timed_out", "Timed out", "danger"],
      ["startup_failure", "Failed to start", "danger"],
      ["cancelled", "Cancelled", "plain"],
      ["skipped", "Skipped", "plain"],
      ["neutral", "Neutral", "plain"],
      ["stale", "Stale", "plain"],
      ["action_required", "Needs action on GitHub", "plain"],
    ];
    for (const [conclusion, word, tone] of cases) {
      expect(githubCheckWords({ status: "completed", conclusion })).toEqual({ word, tone });
    }
  });

  it("words a run still going", () => {
    expect(githubCheckWords({ status: "queued", conclusion: null }).word).toBe("Queued");
    expect(githubCheckWords({ status: "requested", conclusion: null }).word).toBe("Queued");
    expect(githubCheckWords({ status: "waiting", conclusion: null }).word).toBe("Waiting");
    expect(githubCheckWords({ status: "pending", conclusion: null }).word).toBe("Waiting");
    expect(githubCheckWords({ status: "in_progress", conclusion: null })).toEqual({
      word: "Running",
      tone: "faint",
    });
  });

  it("never reads an unknown status or conclusion as passed", () => {
    for (const check of [
      { status: "completed", conclusion: "unknown" },
      { status: "completed", conclusion: "mostly_fine" },
      { status: "completed", conclusion: null },
      { status: "unknown", conclusion: "success" },
      { status: "exploded", conclusion: null },
    ]) {
      const words = githubCheckWords(check);
      expect(words).toBe(UNKNOWN_CHECK_WORDS);
      expect(words.word).not.toMatch(/passed/i);
    }
  });
});

describe("githubCiSummary", () => {
  it("says all passed only when every check passed", () => {
    expect(githubCiSummary({ total: 0, completed: 0, passed: 0, failed: 0, unknown: 0 })).toBe(
      "No CI has reported for this commit yet.",
    );
    expect(githubCiSummary({ total: 1, completed: 1, passed: 1, failed: 0, unknown: 0 })).toBe(
      "The 1 check passed.",
    );
    expect(githubCiSummary({ total: 5, completed: 5, passed: 5, failed: 0, unknown: 0 })).toBe(
      "All 5 checks passed.",
    );
    expect(githubCiSummary({ total: 5, completed: 3, passed: 2, failed: 1, unknown: 0 })).toBe(
      "3 of 5 finished · 1 failed.",
    );
    expect(githubCiSummary({ total: 2, completed: 2, passed: 1, failed: 0, unknown: 1 })).toBe(
      "2 of 2 finished · 1 with a result OnCue does not know.",
    );
  });

  it("names who pushed the head", () => {
    expect(pushedByWords("oncue")).toBe("pushed by OnCue");
    expect(pushedByWords("other")).toBe("pushed on GitHub, not by this session");
  });
});

function head(overrides: Partial<GitHubCiHead> = {}): GitHubCiHead {
  return {
    sha: "abc1234def5678",
    pushedBy: "oncue",
    checks: [
      {
        checkRunId: "11",
        name: "test <script>alert(1)</script>",
        app: "github-actions",
        status: "completed",
        conclusion: "failure",
        detailsUrl: "https://github.com/acme/widgets/actions/runs/1",
      },
      {
        checkRunId: "12",
        name: "lint",
        app: "other-ci",
        status: "completed",
        conclusion: "weird",
        detailsUrl: "https://evil.example/x",
      },
    ],
    counts: { total: 2, completed: 2, passed: 0, failed: 1, unknown: 1 },
    truncated: false,
    ...overrides,
  };
}

describe("GitHubCiList", () => {
  it("asks for a push before there is anything to show", () => {
    render(<GitHubCiList head={null} pushed={false} gap={null} />);
    expect(screen.getByTestId("github-ci-unpushed").textContent).toBe(
      "Push the branch to see GitHub CI.",
    );
  });

  it("shows GitHub's results as GitHub's, with text names and github.com links only", () => {
    render(<GitHubCiList head={head()} pushed={true} gap={null} />);
    expect(screen.getByTestId("github-ci-head").textContent).toBe(
      "Reported by GitHub for abc1234 (pushed by OnCue).",
    );
    const rows = screen.getAllByTestId("github-ci-check");
    expect(rows).toHaveLength(2);
    const first = rows[0] as HTMLElement;
    expect(within(first).getByText("test <script>alert(1)</script>")).toBeTruthy();
    expect(first.querySelector("script")).toBeNull();
    expect(within(first).getByRole("link").getAttribute("href")).toBe(
      "https://github.com/acme/widgets/actions/runs/1",
    );
    expect(within(first).getByTestId("github-ci-check-state").textContent).toBe("Failed");
    const second = rows[1] as HTMLElement;
    expect(within(second).queryByRole("link")).toBeNull();
    expect(within(second).getByTestId("github-ci-check-state").textContent).toBe(
      "Unknown result (not a pass)",
    );
    expect(screen.getByTestId("github-ci-disclaimer").textContent).toBe(GITHUB_CI_DISCLAIMER);
    expect(document.body.textContent).not.toMatch(/verified/i);
  });

  it("says when GitHub held more than OnCue read, and leaves the head out when compact", () => {
    render(
      <GitHubCiList
        head={head({ truncated: true, checks: [] })}
        pushed={true}
        gap={null}
        compact={true}
      />,
    );
    expect(screen.queryByTestId("github-ci-head")).toBeNull();
    expect(screen.queryAllByTestId("github-ci-check")).toHaveLength(0);
    expect(screen.getByTestId("github-ci-summary").textContent).toContain(
      "GitHub holds more checks than OnCue read.",
    );
  });

  it("says what is missing when OnCue could not read CI", () => {
    const { rerender } = render(
      <GitHubCiList head={null} pushed={true} gap="checks_permission_missing" />,
    );
    expect(screen.getByTestId("github-ci-gap").textContent).toContain("Checks permission");
    expect(screen.queryByTestId("github-ci-none")).toBeNull();
    rerender(<GitHubCiList head={null} pushed={true} gap={null} />);
    expect(screen.getByTestId("github-ci-none").textContent).toBe(
      "OnCue has not read CI for this branch yet.",
    );
    rerender(<GitHubCiList head={head()} pushed={true} gap="checks_unreadable" />);
    expect(screen.getByTestId("github-ci-gap").textContent).toContain("did not answer");
    expect(screen.getAllByTestId("github-ci-check")).toHaveLength(2);
  });
});
