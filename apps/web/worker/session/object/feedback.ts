// GitHub's CI for the session's branch (records 07 and 14): the reconcile
// that reads it and is the only writer of what the session shows, the wake a
// webhook, a push, the schedule, or Refresh asks for, and the schedule kept
// in D1's `feedback_watch`.
//
// A delivery never writes here: it only asks for a read (`pokeFeedback`). The
// read runs under the session's own read-only token, and what it finds is
// GitHub's word, shown as such and never folded into OnCue's checks.

import { buildEvent, MAX_CI_CHECKS, type ProtocolEventOf } from "@oncue/protocol";
import { readFeedbackSnapshot } from "../../github/feedback-snapshot";
import { log } from "../../log";
import { readGitHubConfig } from "../../routes/repositories";
import {
  CI_POLL_DELAYS_MS,
  ciCounts,
  ciDigest,
  ciEventCheck,
  ciReadFailure,
  ciSettled,
  nextPoll,
  phaseAfter,
  type WatchPhase,
} from "../feedback-model";
import type { SessionHost } from "./host";
import { authorNeedsAsking, readJudgements, recordReviews } from "./review-feedback";
import { pushedTaskBranch } from "./store-git";
import { isTombstoned } from "./store-session";
import type { SessionRow } from "./types";

/** The least time between two reads of GitHub for one session; a sooner ask waits for it. */
export const FEEDBACK_MIN_INTERVAL_MS = 15_000;
/** How many `ci.observed` events one head may commit before only its settling one is. */
export const MAX_CI_EVENTS_PER_HEAD = 40;
/** How many heads' results the session keeps. */
export const MAX_CI_HEADS = 5;

export type FeedbackSource = ProtocolEventOf<"ci.observed">["payload"]["source"];

type ReadFailure = ProtocolEventOf<"ci.read_failed">["payload"]["reason"];

interface FeedbackState {
  readonly lastReadAtMs: number;
  readonly lastFailure: ReadFailure | null;
  readonly watchedHead: string | null;
  readonly polls: number;
  readonly phase: WatchPhase;
  readonly lastActivityMs: number;
}

const NO_STATE: FeedbackState = {
  lastReadAtMs: 0,
  lastFailure: null,
  watchedHead: null,
  polls: 0,
  phase: "ci",
  lastActivityMs: 0,
};

function readState(sql: SqlStorage): FeedbackState {
  const row = sql
    .exec<{
      last_read_at_ms: number;
      last_failure: ReadFailure | null;
      watched_head: string | null;
      polls: number;
      phase: WatchPhase;
      last_activity_ms: number;
    }>(
      "SELECT last_read_at_ms, last_failure, watched_head, polls, phase, last_activity_ms FROM feedback_state WHERE id = 1",
    )
    .toArray()[0];
  return row === undefined
    ? NO_STATE
    : {
        lastReadAtMs: row.last_read_at_ms,
        lastFailure: row.last_failure,
        watchedHead: row.watched_head,
        polls: row.polls,
        phase: row.phase,
        lastActivityMs: row.last_activity_ms,
      };
}

function writeState(sql: SqlStorage, state: FeedbackState): void {
  sql.exec(
    `INSERT OR REPLACE INTO feedback_state
       (id, last_read_at_ms, last_failure, watched_head, polls, phase, last_activity_ms)
     VALUES (1, ?, ?, ?, ?, ?, ?)`,
    state.lastReadAtMs,
    state.lastFailure,
    state.watchedHead,
    state.polls,
    state.phase,
    state.lastActivityMs,
  );
}

function logFeedback(host: SessionHost, sessionId: string, result: string): void {
  log({
    timestamp: new Date().toISOString(),
    severity: "warn",
    service: "session-object",
    release: host.objectEnv.ONCUE_RELEASE,
    environment: host.objectEnv.ONCUE_ENV,
    operation: "session.feedback",
    result,
    sessionId,
  });
}

/** D1's schedule row: written or moved, or deleted with `atMs` null. A failed write is logged, never thrown. */
async function writeWatch(
  host: SessionHost,
  sessionId: string,
  next: {
    readonly headSha: string;
    readonly atMs: number;
    readonly polls: number;
    readonly phase: WatchPhase;
  } | null,
): Promise<void> {
  const now = new Date().toISOString();
  const statement =
    next === null
      ? host.objectEnv.DB.prepare("DELETE FROM feedback_watch WHERE session_id = ?").bind(sessionId)
      : host.objectEnv.DB.prepare(
          `INSERT INTO feedback_watch (session_id, head_sha, next_poll_at, polls, phase, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (session_id) DO UPDATE SET
             head_sha = excluded.head_sha, next_poll_at = excluded.next_poll_at,
             polls = excluded.polls, phase = excluded.phase, updated_at = excluded.updated_at`,
        ).bind(
          sessionId,
          next.headSha,
          new Date(next.atMs).toISOString(),
          next.polls,
          next.phase,
          now,
        );
  await statement.run().then(
    () => undefined,
    () => logFeedback(host, sessionId, "watch_write_failed"),
  );
}

type Watch = {
  readonly headSha: string;
  readonly atMs: number;
  readonly polls: number;
  readonly phase: WatchPhase;
};

function watchFor(
  headSha: string,
  next: { readonly phase: WatchPhase; readonly atMs: number } | null,
  polls: number,
): Watch | null {
  return next === null ? null : { headSha, ...next, polls };
}

/** Ask for a read at `atMs` or later, held in memory so no rearm reads a row for it. */
function scheduleRead(host: SessionHost, atMs: number): void {
  host.feedbackDueAtMs =
    host.feedbackDueAtMs === null ? atMs : Math.min(host.feedbackDueAtMs, atMs);
}

/**
 * A delivery says CI or the branch changed (`/internal/feedback/poke`). The
 * read waits for the least interval since the last one and runs from the
 * alarm; nothing in the delivery is kept. Reads one row.
 */
export async function pokeFeedback(
  host: SessionHost,
): Promise<{ readonly kind: "scheduled" | "skipped" }> {
  const session = host.readSession();
  if (session === null || session.state !== "active") {
    return { kind: "skipped" };
  }
  const state = readState(host.objectCtx.storage.sql);
  scheduleRead(host, Math.max(Date.now(), state.lastReadAtMs + FEEDBACK_MIN_INTERVAL_MS));
  await host.rearm();
  return { kind: "scheduled" };
}

/**
 * A push the object made landed at `headSha`: the session reads CI a minute
 * later, and D1's schedule starts again for the new head. Reads no row, so a
 * push report costs its frame nothing here.
 */
export function notePushedHead(host: SessionHost, session: SessionRow, headSha: string): void {
  const firstAtMs = Date.now() + (CI_POLL_DELAYS_MS[0] as number);
  // The frame's own drain rearms after this, so the alarm is set without a rearm here.
  scheduleRead(host, firstAtMs);
  host.objectCtx.waitUntil(
    writeWatch(host, session.id, { headSha, atMs: firstAtMs, polls: 0, phase: "ci" }),
  );
}

/**
 * The person's Refresh (`feedback.refresh`): read now, or as soon as the
 * least interval allows.
 */
export async function refreshFeedback(host: SessionHost): Promise<void> {
  const state = readState(host.objectCtx.storage.sql);
  const allowedAtMs = state.lastReadAtMs + FEEDBACK_MIN_INTERVAL_MS;
  if (Date.now() >= allowedAtMs) {
    await reconcileFeedback(host, "refresh");
    return;
  }
  scheduleRead(host, allowedAtMs);
  await host.rearm();
}

/** The alarm's part: a read that is due runs now. Reads nothing when none is. */
export async function runDueFeedback(host: SessionHost): Promise<void> {
  if (host.feedbackDueAtMs === null || host.feedbackDueAtMs > Date.now()) {
    return;
  }
  host.feedbackDueAtMs = null;
  await reconcileFeedback(host, "webhook");
}

export type ReconcileResult =
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "observed" | "unchanged" | "read_failed" };

interface Target {
  readonly installationId: number;
  readonly repositoryId: number;
  readonly fullName: string;
  readonly branch: string;
  readonly pullRequestNumber: number | null;
}

/** What the reconcile reads before it asks GitHub; null with the reason it does not ask. */
function readTarget(
  host: SessionHost,
  session: SessionRow | null,
):
  | { readonly kind: "target"; readonly target: Target }
  | {
      readonly kind: "skip";
      readonly reason: string;
      /** The session whose schedule ends, when it should. */
      readonly unwatch: string | null;
    } {
  const sql = host.objectCtx.storage.sql;
  if (session === null || isTombstoned(sql)) {
    return { kind: "skip", reason: "no_session", unwatch: null };
  }
  if (session.state !== "active") {
    return { kind: "skip", reason: "not_active", unwatch: session.id };
  }
  const repository = sql
    .exec<{
      installation_id: number;
      repository_id: number;
      full_name: string;
      task_branch: string | null;
    }>(
      "SELECT installation_id, repository_id, full_name, task_branch FROM session_repository LIMIT 1",
    )
    .toArray()[0];
  const branch = repository === undefined ? null : pushedTaskBranch(sql, repository.task_branch);
  if (repository === undefined || branch === null) {
    return { kind: "skip", reason: "not_pushed", unwatch: session.id };
  }
  const pullRequest = sql
    .exec<{ number: number | null; state: string }>(
      "SELECT number, state FROM pull_request WHERE id = 1",
    )
    .toArray()[0];
  if (pullRequest?.state === "closed" || pullRequest?.state === "merged") {
    return { kind: "skip", reason: "pull_request_finished", unwatch: session.id };
  }
  return {
    kind: "target",
    target: {
      installationId: repository.installation_id,
      repositoryId: repository.repository_id,
      fullName: repository.full_name,
      branch,
      pullRequestNumber: pullRequest?.number ?? null,
    },
  };
}

/** The newest head this session pushed, from its own pushes; a handful of rows by the push index. */
function lastPushedHead(sql: SqlStorage): string | null {
  return (
    sql
      .exec<{ head_sha: string | null }>(
        "SELECT head_sha FROM git_push WHERE state = 'pushed' ORDER BY requested_at DESC LIMIT 1",
      )
      .toArray()[0]?.head_sha ?? null
  );
}

/**
 * Reads GitHub for the session's branch and records what changed: the only
 * writer of the session's CI. Bounded on the object's side whatever GitHub
 * answers: one page of runs, at most `MAX_CI_EVENTS_PER_HEAD` events a head,
 * `MAX_CI_HEADS` heads kept. Never called per bridge frame.
 */
export async function reconcileFeedback(
  host: SessionHost,
  source: FeedbackSource,
): Promise<ReconcileResult> {
  const session = host.readSession();
  const target = readTarget(host, session);
  if (target.kind === "skip") {
    if (target.unwatch !== null) {
      await writeWatch(host, target.unwatch, null);
    }
    return { kind: "skipped", reason: target.reason };
  }
  const current = session as SessionRow;
  const config = await readGitHubConfig(host.objectEnv);
  if (config.kind !== "configured") {
    return { kind: "skipped", reason: "github_unconfigured" };
  }
  const sql = host.objectCtx.storage.sql;
  const judgements = readJudgements(sql);
  const outcome = await readFeedbackSnapshot(
    config.appDeps,
    { ...target.target, commentCursor: null },
    authorNeedsAsking(judgements, Date.now()),
  );
  const pullState = outcome.pullRequest ?? null;
  if (pullState !== null && target.target.pullRequestNumber !== null) {
    // The path a `pull_request` delivery takes, so a close or merge no
    // delivery reported is still recorded; a state already held changes nothing.
    host.recordPullRequestState({
      number: target.target.pullRequestNumber,
      to: pullState.to,
      actor: pullState.actor ?? "unknown",
      mergedSha: pullState.mergedSha,
      changedAt: pullState.changedAt ?? new Date().toISOString(),
    });
  }
  const finished = pullState?.to === "closed" || pullState?.to === "merged";
  if (finished && outcome.kind !== "read") {
    // Its branch may already be deleted; nothing more is read for it.
    await writeWatch(host, current.id, null);
    return { kind: "skipped", reason: "pull_request_finished" };
  }
  const nowMs = Date.now();
  if (
    outcome.kind === "read" &&
    outcome.reviews !== null &&
    target.target.pullRequestNumber !== null
  ) {
    recordReviews(
      host,
      current,
      outcome.reviews,
      target.target.pullRequestNumber,
      judgements,
      nowMs,
    );
  }
  const now = new Date(nowMs).toISOString();
  const state = readState(sql);
  const failure = ciReadFailure(outcome);
  const envelope = {
    eventId: crypto.randomUUID(),
    sessionId: current.id,
    runId: null,
    sandboxGeneration: current.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
  };
  if (failure !== null || outcome.kind !== "read" || outcome.ci === null) {
    const reason = failure as ReadFailure;
    const polls = state.polls + 1;
    if (reason !== state.lastFailure) {
      host.commitControlEvents(
        current,
        [buildEvent("ci.read_failed", { ...envelope, payload: { reason, observedAt: now } })],
        now,
        () => writeState(sql, { ...state, lastReadAtMs: nowMs, lastFailure: reason, polls }),
      );
    } else {
      writeState(sql, { ...state, lastReadAtMs: nowMs, polls });
    }
    if (state.watchedHead !== null) {
      const next = nextPoll({
        phase: "ci",
        polls,
        settled: false,
        hasPullRequest: target.target.pullRequestNumber !== null,
        lastActivityMs: state.lastActivityMs,
        nowMs,
      });
      await writeWatch(host, current.id, watchFor(state.watchedHead, next, polls));
    }
    return { kind: "read_failed" };
  }
  const ci = outcome.ci;
  const headSha = outcome.headSha;
  const runs = ci.runs.slice(0, MAX_CI_CHECKS);
  const settled = ciSettled({
    runs,
    suites: ci.suites,
    ownAppId: config.appDeps.appId,
    truncated: ci.truncated,
    nowMs,
  });
  const pushedBy = lastPushedHead(sql) === headSha ? "oncue" : "other";
  const digest = `${ciDigest(headSha, runs)}\u0002${settled}\u0002${pushedBy}\u0002${ci.truncated}`;
  const stored = sql
    .exec<{ digest: string; events: number }>(
      "SELECT digest, events FROM ci_head WHERE head_sha = ?",
      headSha,
    )
    .toArray()[0];
  const newHead = headSha !== state.watchedHead;
  const polls = newHead ? 1 : state.polls + 1;
  const lastActivityMs = newHead ? nowMs : state.lastActivityMs;
  const nextState: FeedbackState = {
    lastReadAtMs: nowMs,
    lastFailure: null,
    watchedHead: headSha,
    polls,
    phase: phaseAfter(state.phase, settled, newHead),
    lastActivityMs,
  };
  const changed = stored === undefined || stored.digest !== digest || state.lastFailure !== null;
  const withinBound = stored === undefined || stored.events < MAX_CI_EVENTS_PER_HEAD || settled;
  if (changed && withinBound) {
    const counts = ciCounts(runs);
    const observed = buildEvent("ci.observed", {
      ...envelope,
      payload: {
        headSha,
        pullRequestNumber: target.target.pullRequestNumber,
        pushedBy,
        source,
        checks: runs.map(ciEventCheck),
        counts: {
          total: counts.total,
          completed: counts.completed,
          passed: counts.passed,
          failed: counts.failed,
          unknown: counts.unknown,
        },
        settled,
        truncated: ci.truncated || ci.runs.length > runs.length,
        observedAt: now,
      },
    });
    host.commitControlEvents(current, [observed], now, () => {
      sql.exec(
        `INSERT INTO ci_head (head_sha, digest, settled, events, observed_at_ms) VALUES (?1, ?2, ?3, 1, ?4)
           ON CONFLICT (head_sha) DO UPDATE SET digest = ?2, settled = ?3, events = events + 1, observed_at_ms = ?4`,
        headSha,
        digest,
        settled ? 1 : 0,
        nowMs,
      );
      sql.exec("DELETE FROM ci_check WHERE head_sha = ?", headSha);
      for (const run of runs) {
        sql.exec(
          `INSERT INTO ci_check (head_sha, check_run_id, name, app, status, conclusion, details_url, completed_at, actions_job)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          headSha,
          run.id,
          run.name,
          run.app,
          run.status,
          run.conclusion,
          run.detailsUrl,
          run.completedAt,
          run.actionsJob ? 1 : 0,
        );
      }
      // Keep the newest heads only; older results are what GitHub still holds.
      sql.exec(
        `DELETE FROM ci_check WHERE head_sha IN (
           SELECT head_sha FROM ci_head ORDER BY observed_at_ms DESC LIMIT -1 OFFSET ?)`,
        MAX_CI_HEADS,
      );
      sql.exec(
        `DELETE FROM ci_head WHERE head_sha IN (
           SELECT head_sha FROM ci_head ORDER BY observed_at_ms DESC LIMIT -1 OFFSET ?)`,
        MAX_CI_HEADS,
      );
      writeState(sql, nextState);
    });
  } else {
    writeState(sql, nextState);
  }
  const next = nextPoll({
    phase: nextState.phase,
    polls,
    settled,
    hasPullRequest: target.target.pullRequestNumber !== null,
    lastActivityMs,
    nowMs,
  });
  // A closed or merged pull request ends the schedule, as its delivery does.
  await writeWatch(host, current.id, finished ? null : watchFor(headSha, next, polls));
  return { kind: changed && withinBound ? "observed" : "unchanged" };
}
