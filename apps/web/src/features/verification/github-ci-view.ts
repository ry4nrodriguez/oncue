/**
 * GitHub's CI from the session's view, in the shape the list shows (records
 * 13 and 14). Only `view.ci` is read: nothing here looks at OnCue's own
 * verification, so the two can never be mixed.
 */
import type { SessionView } from "@oncue/protocol";
import type { GitHubCiGap, GitHubCiHead } from "./GitHubCi";

export function githubCiHead(view: SessionView): GitHubCiHead | null {
  const head = view.ci.head;
  if (head === null) {
    return null;
  }
  return {
    sha: head.sha,
    pushedBy: head.pushedBy,
    checks: head.checks.map((check) => ({
      checkRunId: check.checkRunId,
      name: check.name,
      app: check.app,
      status: check.status,
      conclusion: check.conclusion,
      detailsUrl: check.detailsUrl,
    })),
    counts: head.counts,
    truncated: head.truncated,
  };
}

/** Why OnCue could not read CI, in the list's terms; a missing branch or token reads as unreadable. */
export function githubCiGap(view: SessionView): GitHubCiGap {
  const failure = view.ci.readFailure;
  if (failure === null) {
    return null;
  }
  return failure === "checks_permission_missing"
    ? "checks_permission_missing"
    : "checks_unreadable";
}
