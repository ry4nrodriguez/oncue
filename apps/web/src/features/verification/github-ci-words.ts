/**
 * The words for GitHub's CI results (records 13 and 14). Every result is
 * GitHub's and is worded as such, never as OnCue's checks and never as
 * "Verified". Only a failure is coloured, as in the Tests tab, and a state
 * GitHub did not document is said plainly and never reads as passed.
 */

import type { StatusTone } from "@/features/status-tone";

/** A check run as the interface shows it. Names and app names are GitHub's text. */
export interface GitHubCheckLine {
  readonly checkRunId: string;
  readonly name: string;
  readonly app: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly detailsUrl: string | null;
}

export interface GitHubCheckWords {
  readonly word: string;
  /** `plain` is the muted text every state but a failure uses. */
  readonly tone: StatusTone | "plain";
}

const RUNNING: Readonly<Record<string, string>> = {
  queued: "Queued",
  requested: "Queued",
  waiting: "Waiting",
  pending: "Waiting",
  in_progress: "Running",
};

const COMPLETED: Readonly<Record<string, GitHubCheckWords>> = {
  success: { word: "Passed", tone: "plain" },
  failure: { word: "Failed", tone: "danger" },
  timed_out: { word: "Timed out", tone: "danger" },
  startup_failure: { word: "Failed to start", tone: "danger" },
  cancelled: { word: "Cancelled", tone: "plain" },
  skipped: { word: "Skipped", tone: "plain" },
  neutral: { word: "Neutral", tone: "plain" },
  stale: { word: "Stale", tone: "plain" },
  action_required: { word: "Needs action on GitHub", tone: "plain" },
};

/** Said for any status or conclusion GitHub did not document: plainly not a pass. */
export const UNKNOWN_CHECK_WORDS: GitHubCheckWords = {
  word: "Unknown result (not a pass)",
  tone: "caution",
};

export function githubCheckWords(
  check: Pick<GitHubCheckLine, "status" | "conclusion">,
): GitHubCheckWords {
  if (check.status === "completed") {
    return (
      (check.conclusion === null ? undefined : COMPLETED[check.conclusion]) ?? UNKNOWN_CHECK_WORDS
    );
  }
  const running = RUNNING[check.status];
  return running === undefined ? UNKNOWN_CHECK_WORDS : { word: running, tone: "faint" };
}

export interface GitHubCiCounts {
  readonly total: number;
  readonly completed: number;
  readonly passed: number;
  readonly failed: number;
  readonly unknown: number;
}

/** The one-line summary under the list. "All passed" only when every run passed and nothing is unknown. */
export function githubCiSummary(counts: GitHubCiCounts): string {
  if (counts.total === 0) {
    return "No CI has reported for this commit yet.";
  }
  if (counts.passed === counts.total) {
    return counts.total === 1 ? "The 1 check passed." : `All ${counts.total} checks passed.`;
  }
  const parts = [`${counts.completed} of ${counts.total} finished`];
  if (counts.failed > 0) {
    parts.push(`${counts.failed} failed`);
  }
  if (counts.unknown > 0) {
    parts.push(`${counts.unknown} with a result OnCue does not know`);
  }
  return `${parts.join(" · ")}.`;
}

/** Who put the head on the branch, from the object's comparison with its own pushes. */
export function pushedByWords(pushedBy: "oncue" | "other"): string {
  return pushedBy === "oncue" ? "pushed by OnCue" : "pushed on GitHub, not by this session";
}

/** The sentence shown under every list of GitHub's results. */
export const GITHUB_CI_DISCLAIMER =
  "These are GitHub's results. OnCue did not run them, and they do not change what OnCue's own checks say.";
