/**
 * The timeline's line for the session's pull request (record 07): created,
 * updated, or what a person did to it on GitHub, in words rather than the
 * event's own name.
 */
import type { PullRequestState, TimelineItem } from "@oncue/protocol";

type PullRequestItem = Extract<TimelineItem, { readonly kind: "pull_request" }>;

function stateChangeWords(from: PullRequestState, to: PullRequestState): string {
  const wasFinished = from === "closed" || from === "merged";
  switch (to) {
    case "merged":
      return "merged";
    case "closed":
      return "closed";
    case "open":
      return wasFinished ? "reopened" : "marked ready for review";
    case "draft":
      return wasFinished ? "reopened as a draft" : "converted to a draft";
  }
}

export function pullRequestRowText(item: PullRequestItem): string {
  const name = `Pull request #${item.number}`;
  if (item.change !== "state_changed") {
    return `${name} ${item.change}`;
  }
  if (item.transition === undefined) {
    return `${name} changed on GitHub`;
  }
  const { from, to, actor } = item.transition;
  // The login is GitHub's text; "unknown" is the object's word for a change GitHub named no one for.
  const by = actor === "" || actor === "unknown" ? "" : ` by ${actor}`;
  return `${name} ${stateChangeWords(from, to)}${by}`;
}
