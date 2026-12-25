import { defineFamily } from "../define";
import {
  array,
  boolean,
  counter,
  maxLength,
  nullable,
  picklist,
  pipe,
  sha,
  shortText,
  strictObject,
  string,
  timestamp,
  untrustedText,
} from "../schema";

// Records 07 and 14: what GitHub reports for the session branch's head, read
// by the control plane. GitHub's word, never OnCue's checks: nothing here
// changes a run's outcome, and every name is GitHub's text.

/** GitHub's check run statuses, and `unknown` for one it did not document. */
export const CI_CHECK_STATUSES = [
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
  "unknown",
] as const;

/** GitHub's check run conclusions, and `unknown` for one it did not document; never a pass. */
export const CI_CHECK_CONCLUSIONS = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
  "unknown",
] as const;

/** The most check runs one observation carries: GitHub's page size, which is all OnCue reads. */
export const MAX_CI_CHECKS = 100;

/** Why the control plane could not read CI for the head. */
export const CI_READ_FAILURES = [
  // The GitHub App has not been granted the Checks permission.
  "checks_permission_missing",
  // GitHub refused or did not answer the read.
  "checks_unreadable",
  // The session's branch is not on GitHub.
  "branch_missing",
  // No token could be minted for the read.
  "token_refused",
] as const;

const ciCheck = strictObject({
  checkRunId: shortText,
  name: untrustedText,
  app: untrustedText,
  status: picklist(CI_CHECK_STATUSES),
  conclusion: nullable(picklist(CI_CHECK_CONCLUSIONS)),
  /** An https link on github.com, or null. */
  detailsUrl: nullable(pipe(string(), maxLength(2048))),
  completedAt: nullable(timestamp),
});

export const CI_EVENTS = defineFamily("ci", {
  "ci.observed": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      headSha: sha,
      pullRequestNumber: nullable(counter),
      pushedBy: picklist(["oncue", "other"]),
      source: picklist(["webhook", "schedule", "refresh", "push"]),
      checks: pipe(array(ciCheck), maxLength(MAX_CI_CHECKS)),
      counts: strictObject({
        total: counter,
        completed: counter,
        passed: counter,
        failed: counter,
        unknown: counter,
      }),
      settled: boolean(),
      truncated: boolean(),
      observedAt: timestamp,
    }),
  },
  "ci.read_failed": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      reason: picklist(CI_READ_FAILURES),
      observedAt: timestamp,
    }),
  },
});
