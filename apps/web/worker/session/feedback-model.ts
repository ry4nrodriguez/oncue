/**
 * The decisions the reconcile makes about what GitHub said (records 14 and
 * 16), kept pure so every branch is tested apart from the object: what a set
 * of check runs adds up to, when a head's CI is settled, whose comment is
 * imported, which items one reconcile takes, and when GitHub is read next.
 *
 * Nothing here treats a value GitHub did not document as good news: an
 * unknown status keeps CI unsettled, an unknown conclusion is never passed,
 * and an unknown permission is never write access.
 */

import type { ProtocolEventOf, UntrustedText } from "@oncue/protocol";
import type {
  CheckRunRecord,
  CheckSuiteRecord,
  FeedbackAuthor,
  FeedbackRecord,
  RepositoryPermission,
} from "../github/feedback-read";
import type { SnapshotOutcome } from "../github/feedback-snapshot";

/** Conclusions that mean the code failed a check, and that Fix CI offers to fix. */
export const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
]);

/** What a head's check runs add up to. `unknown` is never folded into `passed`. */
export interface CiCounts {
  readonly total: number;
  readonly completed: number;
  readonly passed: number;
  readonly failed: number;
  /** Completed as neutral, skipped, cancelled, stale, or needing action: neither passed nor failed. */
  readonly other: number;
  /** A status or conclusion GitHub does not document. */
  readonly unknown: number;
}

export function ciCounts(runs: readonly CheckRunRecord[]): CiCounts {
  let completed = 0;
  let passed = 0;
  let failed = 0;
  let other = 0;
  let unknown = 0;
  for (const run of runs) {
    if (run.status === "unknown") {
      unknown += 1;
      continue;
    }
    if (run.status !== "completed") {
      continue;
    }
    completed += 1;
    if (run.conclusion === "success") {
      passed += 1;
    } else if (run.conclusion !== null && FAILED_CONCLUSIONS.has(run.conclusion)) {
      failed += 1;
    } else if (run.conclusion === "unknown" || run.conclusion === null) {
      unknown += 1;
    } else {
      other += 1;
    }
  }
  return { total: runs.length, completed, passed, failed, other, unknown };
}

/**
 * A string that changes exactly when what OnCue shows for a head would: the
 * head, and each run's id, name, status, and conclusion, in id order.
 */
export function ciDigest(headSha: string, runs: readonly CheckRunRecord[]): string {
  const parts = runs
    .map((run) => `${run.id}\u0000${run.name}\u0000${run.status}\u0000${run.conclusion ?? ""}`)
    .sort();
  return `${headSha}\u0001${parts.join("\u0001")}`;
}

/** How long after the newest completion a head waits before its CI counts as settled. */
export const SETTLE_QUIET_MS = 3 * 60_000;

/**
 * Whether a head's CI has finished: at least one run, every run completed,
 * every suite that holds runs completed (a suite an App never ran stays
 * queued forever, and OnCue's own App's suite is ignored), nothing unknown,
 * and the reconcile reading it ran `SETTLE_QUIET_MS` after the newest
 * completion, so a workflow another one starts has time to appear.
 */
export function ciSettled(input: {
  readonly runs: readonly CheckRunRecord[];
  readonly suites: readonly CheckSuiteRecord[];
  readonly ownAppId: string | null;
  readonly truncated: boolean;
  readonly nowMs: number;
}): boolean {
  if (input.truncated || input.runs.length === 0) {
    return false;
  }
  let newest = 0;
  for (const run of input.runs) {
    const completedMs = run.completedAt === null ? Number.NaN : Date.parse(run.completedAt);
    if (run.status !== "completed" || run.conclusion === "unknown" || Number.isNaN(completedMs)) {
      return false;
    }
    newest = Math.max(newest, completedMs);
  }
  const suitesDone = input.suites.every(
    (suite) =>
      suite.runCount === 0 || suite.appId === input.ownAppId || suite.status === "completed",
  );
  return suitesDone && input.nowMs - newest >= SETTLE_QUIET_MS;
}

// ---------------------------------------------------------------------------
// Who may leave a comment OnCue imports

/** How long a write-access answer is believed before GitHub is asked again. */
export const AUTHOR_JUDGEMENT_TTL_MS = 24 * 60 * 60_000;

/** Only these associations can have write access, so only these are asked about. The association never grants on its own. */
const ASKABLE_ASSOCIATIONS: ReadonlySet<FeedbackAuthor["association"]> = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

/** Write access, as GitHub's base role says it: admin, or write (which maintain reads as). */
export function grantsWrite(permission: RepositoryPermission): boolean {
  return permission === "admin" || permission === "write";
}

export type AuthorDecision =
  | { readonly kind: "import" }
  | { readonly kind: "skip"; readonly reason: "bot" | "no_write_access" }
  | { readonly kind: "ask" };

/**
 * Whether a comment's author is imported, skipped, or must be asked about.
 * `stored` is the last answer GitHub gave for this author, by user id.
 */
export function judgeAuthor(
  author: FeedbackAuthor,
  stored: { readonly permission: RepositoryPermission; readonly checkedAtMs: number } | null,
  nowMs: number,
): AuthorDecision {
  if (author.bot) {
    return { kind: "skip", reason: "bot" };
  }
  if (!ASKABLE_ASSOCIATIONS.has(author.association)) {
    return { kind: "skip", reason: "no_write_access" };
  }
  if (stored === null || nowMs - stored.checkedAtMs >= AUTHOR_JUDGEMENT_TTL_MS) {
    return { kind: "ask" };
  }
  return grantsWrite(stored.permission)
    ? { kind: "import" }
    : { kind: "skip", reason: "no_write_access" };
}

// ---------------------------------------------------------------------------
// Which items one reconcile takes

/** The most review items one reconcile imports or updates; the rest wait for the next. */
export const MAX_ITEMS_PER_RECONCILE = 30;
/** The most review items a session keeps; newer ones past it are counted, not stored. */
export const MAX_ITEMS_PER_SESSION = 200;

export interface IntakePlan {
  /** New or changed items, oldest change first. */
  readonly take: readonly FeedbackRecord[];
  /** New items past the session's limit, counted only. */
  readonly overLimit: number;
  /** Changed items left for the next reconcile because this one took its fill. */
  readonly deferred: number;
}

/**
 * Which records to take from what GitHub returned, given what the session
 * holds (`stored`, key to the update time it holds). A record whose update
 * time matches is already held; one past the session's limit is counted.
 */
export function planIntake(
  records: readonly FeedbackRecord[],
  stored: ReadonlyMap<string, string>,
  storedCount: number,
): IntakePlan {
  const changed = records
    .filter((record) => stored.get(record.key) !== record.updatedAt)
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
  const take: FeedbackRecord[] = [];
  let overLimit = 0;
  let deferred = 0;
  let held = storedCount;
  for (const record of changed) {
    const isNew = !stored.has(record.key);
    if (isNew && held >= MAX_ITEMS_PER_SESSION) {
      overLimit += 1;
      continue;
    }
    if (take.length >= MAX_ITEMS_PER_RECONCILE) {
      deferred += 1;
      continue;
    }
    take.push(record);
    if (isNew) {
      held += 1;
    }
  }
  return { take, overLimit, deferred };
}

// ---------------------------------------------------------------------------
// When GitHub is read next

/** The waits between reads after a push while CI may still change: 1, 3, 6, 10, 20, 40, 60 minutes. */
export const CI_POLL_DELAYS_MS: readonly number[] = [1, 3, 6, 10, 20, 40, 60].map(
  (minutes) => minutes * 60_000,
);
/** How often a settled head is read for review comments, and for how long after the last activity. */
export const REVIEW_POLL_INTERVAL_MS = 30 * 60_000;
export const REVIEW_WATCH_MS = 24 * 60 * 60_000;
/** The most scheduled reads for one head. */
export const MAX_POLLS_PER_HEAD = 40;

export type WatchPhase = "ci" | "reviews";

/**
 * The next scheduled read after one that just ran, or null when the schedule
 * has ended (a poke, a Refresh, or a new push starts it again).
 */
export function nextPoll(input: {
  readonly phase: WatchPhase;
  /** Reads made for this head, counting the one that just ran. */
  readonly polls: number;
  readonly settled: boolean;
  readonly hasPullRequest: boolean;
  /** The last push or new review item, in epoch milliseconds. */
  readonly lastActivityMs: number;
  readonly nowMs: number;
}): { readonly phase: WatchPhase; readonly atMs: number } | null {
  if (input.polls >= MAX_POLLS_PER_HEAD) {
    return null;
  }
  // `polls` reads were made, so the next wait is the one after the last of them;
  // a push schedules the first with `polls` 0.
  const delay = CI_POLL_DELAYS_MS[input.polls];
  if (input.phase === "ci" && !input.settled && delay !== undefined) {
    return { phase: "ci", atMs: input.nowMs + delay };
  }
  if (!input.hasPullRequest || input.nowMs - input.lastActivityMs >= REVIEW_WATCH_MS) {
    return null;
  }
  return { phase: "reviews", atMs: input.nowMs + REVIEW_POLL_INTERVAL_MS };
}

/**
 * Record 16's item state once the run that took it ends. "Addressed" is
 * OnCue's own work state: a run worked on it and ended without failing. It
 * never says a reviewer accepted the change.
 */
export function itemStateAfterRun(outcome: string): "addressed" | "unreviewed" {
  return outcome === "completed" || outcome === "verified" || outcome === "completed_with_warnings"
    ? "addressed"
    : "unreviewed";
}

/** Why a read found no CI, in the event's words; null when it found CI. */
export function ciReadFailure(
  outcome: SnapshotOutcome,
): ProtocolEventOf<"ci.read_failed">["payload"]["reason"] | null {
  if (outcome.kind === "not_read") {
    return outcome.reason === "branch_missing" || outcome.reason === "token_refused"
      ? outcome.reason
      : "checks_unreadable";
  }
  if (outcome.ci !== null) {
    return null;
  }
  return outcome.gaps.includes("checks_permission_missing")
    ? "checks_permission_missing"
    : "checks_unreadable";
}

/** The schedule's phase after a read: a settled head moves on to reviews, and a new head starts at CI. */
export function phaseAfter(previous: WatchPhase, settled: boolean, newHead: boolean): WatchPhase {
  if (settled) {
    return "reviews";
  }
  return previous === "reviews" && !newHead ? "reviews" : "ci";
}

/** The longest details link an event keeps. */
const MAX_DETAILS_URL = 2048;

/** One check run as `ci.observed` carries it: names cut, the link and time kept only when usable. */
export function ciEventCheck(
  run: CheckRunRecord,
): ProtocolEventOf<"ci.observed">["payload"]["checks"][number] {
  const completedMs = run.completedAt === null ? Number.NaN : Date.parse(run.completedAt);
  return {
    checkRunId: run.id,
    // GitHub's text, branded so nothing can take it for OnCue's own words.
    name: run.name.slice(0, 100) as UntrustedText,
    app: run.app.slice(0, 100) as UntrustedText,
    status: run.status,
    conclusion: run.conclusion,
    detailsUrl:
      run.detailsUrl !== null && run.detailsUrl.length <= MAX_DETAILS_URL ? run.detailsUrl : null,
    completedAt: Number.isNaN(completedMs) ? null : new Date(completedMs).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Review comments: which are imported, and in what words (record 16)

/** The most characters of a comment's text the session keeps. */
export const REVIEW_BODY_STORED_CHARS = 8000;

/**
 * Whether a review or comment asks anything of the code: an approval or a
 * dismissed review with no text has nothing to address.
 */
export function isActionable(record: FeedbackRecord): boolean {
  return (
    record.body.trim() !== "" ||
    (record.reviewState !== "approved" && record.reviewState !== "dismissed")
  );
}

export interface FeedbackClassification {
  /** From authors with write access: the only records whose text goes any further. */
  readonly importable: readonly FeedbackRecord[];
  readonly noWriteAccess: number;
  readonly bot: number;
  /** Authors GitHub has not answered for yet; read again next time, imported only once judged. */
  readonly pending: number;
}

/**
 * Sorts what GitHub returned by who wrote it. `judgements` holds GitHub's
 * answers by user id. A record that is not imported is only counted.
 */
export function classifyFeedback(
  records: readonly FeedbackRecord[],
  judgements: ReadonlyMap<
    string,
    { readonly permission: RepositoryPermission; readonly checkedAtMs: number }
  >,
  nowMs: number,
): FeedbackClassification {
  const importable: FeedbackRecord[] = [];
  let noWriteAccess = 0;
  let bot = 0;
  let pending = 0;
  for (const record of records.filter(isActionable)) {
    const decision = judgeAuthor(record.author, judgements.get(record.author.id) ?? null, nowMs);
    if (decision.kind === "import") {
      importable.push(record);
    } else if (decision.kind === "ask") {
      pending += 1;
    } else if (decision.reason === "bot") {
      bot += 1;
    } else {
      noWriteAccess += 1;
    }
  }
  return { importable, noWriteAccess, bot, pending };
}

function isoOrNull(value: string): string | null {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const EVENT_SHA = /^[0-9a-f]{7,64}$/;

/**
 * `review.imported` for a record from an author with write access, or null
 * when its times cannot be read. Every field GitHub wrote is branded
 * untrusted; the location is kept only when GitHub gave all of it.
 */
export function reviewImportedPayload(
  record: FeedbackRecord,
  pullRequestNumber: number,
): ProtocolEventOf<"review.imported">["payload"] | null {
  const createdAt = isoOrNull(record.createdAt);
  const updatedAt = isoOrNull(record.updatedAt);
  if (createdAt === null || updatedAt === null) {
    return null;
  }
  const location =
    record.path !== null &&
    record.side !== null &&
    record.commitSha !== null &&
    EVENT_SHA.test(record.commitSha)
      ? {
          path: record.path.slice(0, 256),
          line: record.line,
          side: record.side,
          commitSha: record.commitSha,
        }
      : null;
  return {
    reviewItemId: record.key as ProtocolEventOf<"review.imported">["payload"]["reviewItemId"],
    githubId: record.githubId,
    pullRequestNumber,
    author: record.author.login.slice(0, 256) as UntrustedText,
    authorType: "human",
    body: record.body.slice(0, REVIEW_BODY_STORED_CHARS) as UntrustedText,
    sourceType:
      record.kind === "review_comment" && record.inReplyTo !== null ? "reply" : record.kind,
    location,
    threadId: null,
    parentId: record.inReplyTo,
    githubState: record.reviewState ?? "commented",
    locationCurrent: !record.outdated,
    createdAt,
    updatedAt,
    ...(record.url === null ? {} : { url: record.url }),
  };
}
