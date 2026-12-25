// The session's draft pull request and GitHub's word on it, including the
// foreign-push lockdown.

import {
  buildEvent,
  type FileChange,
  type ProtocolEvent,
  type ProtocolEventOf,
} from "@oncue/protocol";
import {
  openOrUpdateDraft,
  type SectionCoverage,
  verificationSection,
} from "../../github/pull-requests";
import { log } from "../../log";
import { lockedDown } from "../../policy/git-policy";
import { readGitHubConfig } from "../../routes/repositories";
import {
  FALLBACK_MAX_COMMITS,
  type FallbackFacts,
  fallbackSummary,
  pullRequestText,
} from "../pr-description";
import { type ChecksCoverage, readPublishEvidence } from "./checks";
import { markPullRequestAdopted, readExistingBranch } from "./existing-branch";
import type { SessionHost } from "./host";
import { commitGitRefusal } from "./publish";
import {
  pushedTaskBranch,
  readDurableHeadSha,
  readLatestPush,
  readRepositoryBase,
} from "./store-git";
import { readDescription, readPolicy } from "./store-session";
import type { PullRequestStateBody, RepositoryBase, SessionRow, StopSandboxResult } from "./types";

/**
 * GitHub's word on the session's pull request, from the verified webhook.
 * Every change is a person's doing; OnCue only opens drafts. Deliveries are
 * at-least-once, so a recorded state changes nothing, and a number this
 * session does not own is ignored.
 */
export function recordPullRequestState(
  host: SessionHost,
  body: PullRequestStateBody,
): {
  readonly kind: "no_session" | "not_this_sessions" | "unchanged" | "recorded";
} {
  const session = host.readSession();
  if (session === null) {
    return { kind: "no_session" };
  }
  const sql = host.objectCtx.storage.sql;
  const row = sql
    .exec<{ number: number | null; state: PullRequestStateBody["to"] }>(
      "SELECT number, state FROM pull_request WHERE id = 1",
    )
    .toArray()[0];
  if (row === undefined || row.number !== body.number) {
    return { kind: "not_this_sessions" };
  }
  if (row.state === body.to) {
    return { kind: "unchanged" };
  }
  const now = new Date().toISOString();
  const changed = buildEvent("pull_request.state_changed", {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
    payload: {
      number: body.number,
      from: row.state,
      to: body.to,
      actor: body.actor,
      mergedSha: body.mergedSha,
      changedAt: body.changedAt,
    },
  });
  host.commitControlEvents(session, [changed], now, () => {
    sql.exec("UPDATE pull_request SET state = ? WHERE id = 1", body.to);
  });
  return { kind: "recorded" };
}

/**
 * Record 07's incident rule, this session's half: the App pushed to a ref that
 * is no session's branch. A token is scoped to the repository, so every
 * session of it locks down: policy to `push: "never"` and `pullRequest:
 * "never"` as `system` (which also withholds the next checkpoint's push
 * grant), and a live sandbox is stopped like a user's stop, revoking every
 * credential. It pushes again only after the user widens the policy.
 */
export async function lockDownAfterForeignPush(host: SessionHost): Promise<{
  readonly kind: "no_session" | "locked_down";
  readonly policyChanged: boolean;
  readonly stop: StopSandboxResult["kind"] | null;
}> {
  const session = host.readSession();
  if (session === null) {
    return { kind: "no_session", policyChanged: false, stop: null };
  }
  const stored = readPolicy(host.objectCtx.storage.sql).policy;
  const locked = lockedDown(stored);
  if (locked !== null) {
    host.commitPolicyUpdate(session, stored, locked, {
      proposalId: null,
      confirmedBy: "system",
      userId: null,
    });
  }
  const stop = await host.stopSandbox({
    requestedByUserId: session.ownerUserId,
    modalCredential: undefined,
  });
  return { kind: "locked_down", policyChanged: locked !== null, stop: stop.kind };
}

/** The sentence the timeline shows for each pull request the object did not open (record 07). */
export const PULL_REQUEST_REFUSAL_MESSAGE = {
  no_repository: "OnCue did not open a pull request: this session has no repository.",
  pull_requests_off: "OnCue did not open a pull request: pull requests are off for this session.",
  not_pushed:
    "OnCue did not open a pull request: push the branch first, so the pull request has it on GitHub.",
  pull_request_finished:
    "OnCue did not open a pull request: this session's pull request was closed or merged on GitHub, and OnCue opens no second one.",
  github_unconfigured: "OnCue did not open a pull request: GitHub is not configured here.",
  github_failed: "OnCue did not open a pull request: GitHub did not accept it. Try again.",
} as const;

/** Shown when GitHub would not take the agent's new title and description. */
export const REWRITE_FAILED_MESSAGE =
  "OnCue did not change the pull request's title and description: GitHub did not accept the change. The next push tries again.";

/** How far the commit count reads, so a session with many commits costs a bounded read. */
const COMMIT_COUNT_CAP = 200;
/** How many of the newest diffs are looked through for the session's own. */
const DIFF_ROWS = 10;

/**
 * What OnCue's own summary is built from (record 07): the newest commit
 * messages the session reported, a count of them up to a cap, and its newest
 * session diff. Every read walks `idx_event_type_generation` from the newest
 * end to a fixed bound, and runs only when a pull request the agent did not
 * describe is written, never per frame.
 */
export function readFallbackFacts(sql: SqlStorage): FallbackFacts {
  const newest = (type: string, limit: number): ProtocolEvent[] =>
    sql
      .exec<{ envelope_json: string }>(
        `SELECT envelope_json FROM event WHERE event_type = ?
          ORDER BY sandbox_generation DESC, session_sequence DESC LIMIT ?`,
        type,
        limit,
      )
      .toArray()
      .map((row) => JSON.parse(row.envelope_json) as ProtocolEvent);
  // The rows were read by their type, so each is a commit.
  const commitMessages = newest("git.committed", FALLBACK_MAX_COMMITS + 1).map(
    (event) => (event as ProtocolEventOf<"git.committed">).payload.message,
  );
  const commitCount =
    commitMessages.length <= FALLBACK_MAX_COMMITS
      ? commitMessages.length
      : sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM (SELECT 1 FROM event WHERE event_type = 'git.committed' LIMIT ?)",
            COMMIT_COUNT_CAP,
          )
          .one().n;
  const sessionDiff = newest("diff.updated", DIFF_ROWS).find(
    (event) => event.type === "diff.updated" && event.payload.scope === "session",
  );
  const diff =
    sessionDiff?.type === "diff.updated"
      ? {
          files: sessionDiff.payload.files as readonly FileChange[],
          additions: sessionDiff.payload.additions,
          deletions: sessionDiff.payload.deletions,
        }
      : null;
  return { commitMessages, commitCount, commitCountCap: COMMIT_COUNT_CAP, diff };
}

/**
 * One GitHub write at a time per session: a rewrite admitted mid-run and a
 * push landing could otherwise each read the body and the later PATCH would
 * carry an older section or description.
 */
const pullRequestWrites = new WeakMap<SessionHost, Promise<void>>();

function serially(host: SessionHost, work: () => Promise<void>): Promise<void> {
  const before = pullRequestWrites.get(host) ?? Promise.resolve();
  const next = before.then(work, work);
  pullRequestWrites.set(
    host,
    next.catch(() => undefined),
  );
  return next;
}

/**
 * Record 07: the agent described its pull request again while the session has
 * one it opened itself, so its title and body change on GitHub now rather than
 * at the next push. Cheap checks first, on rows already read for the frame; the
 * rest is `maybeOpenPullRequest`'s own `rewrite` path. Bounded by the
 * descriptions a run may have admitted.
 */
export function applyDescriptionNow(host: SessionHost, session: SessionRow): void {
  if (session.state === "archived") {
    return;
  }
  const target = host.objectCtx.storage.sql
    .exec<{ number: number | null; state: string }>(
      "SELECT number, state FROM pull_request WHERE id = 1",
    )
    .toArray()[0];
  if (
    target === undefined ||
    target.number === null ||
    target.state === "closed" ||
    target.state === "merged"
  ) {
    return;
  }
  host.objectCtx.waitUntil(
    host.maybeOpenPullRequest(session, "rewrite").catch(() => {
      log({
        timestamp: new Date().toISOString(),
        severity: "error",
        service: "session-object",
        release: host.objectEnv.ONCUE_RELEASE,
        environment: host.objectEnv.ONCUE_ENV,
        operation: "session.pull_request",
        result: "rewrite_threw",
        sessionId: session.id,
      });
    }),
  );
}

/**
 * Records 07 and 14: open the session's draft pull request or update the one
 * it owns. `open` is the Create PR button, and the agent's push when its
 * allowance let it open one; `after_push` follows every push and only updates
 * a pull request that exists, unless the push asked for one; `rewrite` gives
 * a pull request the session opened itself the agent's new description at
 * once, and opens nothing. The token is minted and revoked inside
 * `openOrUpdateDraft` and never leaves this Worker; the verification section
 * is worded from `readPublishEvidence`. A failed push opens nothing; one with
 * nothing new to push still does, since an earlier push may have carried the
 * work (GitHub answers `no_commits` otherwise).
 */
export function maybeOpenPullRequest(
  host: SessionHost,
  session: SessionRow,
  intent: "after_push" | "open" | "rewrite",
): Promise<void> {
  return serially(host, () => writePullRequest(host, session, intent));
}

async function writePullRequest(
  host: SessionHost,
  session: SessionRow,
  intent: "after_push" | "open" | "rewrite",
): Promise<void> {
  const sql = host.objectCtx.storage.sql;
  const policy = readPolicy(host.objectCtx.storage.sql).policy;
  const target = sql
    .exec<{
      base_branch: string;
      app_origin: string;
      number: number | null;
      section_version: number;
      state: string;
    }>(
      "SELECT base_branch, app_origin, number, section_version, state FROM pull_request WHERE id = 1",
    )
    .toArray()[0];
  const published = readLatestPush(sql);
  const repository = host.readDispatchState(session).repository;
  const refuse = (reason: keyof typeof PULL_REQUEST_REFUSAL_MESSAGE): void => {
    if (intent === "open") {
      commitGitRefusal(
        host,
        session,
        "pull_request",
        "user",
        reason,
        PULL_REQUEST_REFUSAL_MESSAGE[reason],
      );
    }
  };
  if (repository === null || target === undefined) {
    refuse("no_repository");
    return;
  }
  if (policy.pullRequest === "never") {
    refuse("pull_requests_off");
    return;
  }
  // A person closed or merged it on GitHub. OnCue does not write to a finished
  // pull request or open a second one behind it.
  if (target.state === "closed" || target.state === "merged") {
    refuse("pull_request_finished");
    return;
  }
  if (intent === "rewrite") {
    // Only a pull request this session opened, still open, in a live session.
    // An adopted one keeps a person's words (record 07).
    if (
      target.number === null ||
      host.readSession()?.state === "archived" ||
      readExistingBranch(sql)?.pullRequestAdopted === true
    ) {
      return;
    }
  }
  if (intent === "after_push") {
    // Only a push the object just heard about updates or opens; a failed one opens nothing.
    if (published === null || published.state === "failed") {
      return;
    }
    if (target.number === null && !published.openPullRequest) {
      return;
    }
  }
  // The branch must be on GitHub: a push landed on it, or it is an existing branch.
  // The repository row is there: no repository was refused above.
  const headBranch = pushedTaskBranch(sql, (readRepositoryBase(sql) as RepositoryBase).taskBranch);
  const runId = published?.runId ?? session.currentRunId;
  if (headBranch === null || runId === null) {
    refuse("not_pushed");
    return;
  }
  const config = await readGitHubConfig(host.objectEnv);
  if (config.kind !== "configured") {
    refuse("github_unconfigured");
    return;
  }

  // A publish with nothing new to push names no head: the branch's is the last checkpoint's.
  const headSha =
    published?.headSha ?? readDurableHeadSha(host.objectCtx.storage.sql, repository.baseSha);
  const sessionUrl = `${target.app_origin}/sessions/${session.id}`;
  // The agent's words when it gave them (record 07), else the user's request,
  // else the branch. The control plane cleans them either way.
  const description = readDescription(host.objectCtx.storage.sql);
  // OnCue's own summary only where the agent wrote no body, so its reads run
  // only then.
  const fallback =
    (description?.body ?? null) === null ? fallbackSummary(readFallbackFacts(sql)) : null;
  const text = pullRequestText(description, session.title, headBranch, fallback);
  if (intent === "rewrite" && text.rewrite === null) {
    // A push in between already gave GitHub this description.
    return;
  }
  // On a branch the user chose, an open pull request is a person's: adopted, it
  // keeps their title and description (record 07).
  const existingBranch = readExistingBranch(sql);
  const title = text.title;
  // What OnCue's checks say about the pushed code, and which checks run says it (record 14).
  const evidence = readPublishEvidence(sql, session, runId);
  const outcome = await openOrUpdateDraft(config.appDeps, {
    installationId: repository.installationId,
    repositoryId: repository.repositoryId,
    fullName: repository.fullName,
    headBranch,
    baseBranch: target.base_branch,
    title,
    summary: text.summary,
    generatedSummary: existingBranch?.pullRequestAdopted === true ? false : text.generated,
    rewrite: existingBranch?.pullRequestAdopted === true ? null : text.rewrite,
    sessionUrl,
    section: verificationSection({
      coverage: sectionCoverage(evidence.coverage),
      checks: evidence.checks,
      warnings: evidence.warnings,
      checkedRevision: evidence.checkedRevision,
      sessionUrl,
      headSha,
    }),
    existingNumber: target.number,
    adoptOpenPullRequest: existingBranch !== null,
  });
  const now = new Date().toISOString();
  const envelope = {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
  };
  if (outcome.kind !== "created" && outcome.kind !== "updated") {
    refuse("github_failed");
    if (intent === "rewrite") {
      commitGitRefusal(
        host,
        session,
        "pull_request",
        "agent",
        "github_failed",
        REWRITE_FAILED_MESSAGE,
      );
    }
    log({
      timestamp: now,
      severity: "warn",
      service: "session-object",
      release: host.objectEnv.ONCUE_RELEASE,
      environment: host.objectEnv.ONCUE_ENV,
      operation: "session.pull_request",
      result: outcome.kind,
      sessionId: session.id,
      runId,
    });
    return;
  }
  const sectionVersion = target.section_version + 1;
  const event =
    outcome.kind === "created"
      ? buildEvent("pull_request.created", {
          ...envelope,
          payload: {
            number: outcome.number,
            url: outcome.url,
            title,
            draft: outcome.draft,
            baseBranch: target.base_branch,
            headBranch,
            headSha: outcome.headSha,
            verificationSectionVersion: sectionVersion,
          },
        })
      : buildEvent("pull_request.updated", {
          ...envelope,
          payload: {
            number: outcome.number,
            headSha: outcome.headSha,
            verificationSectionVersion: sectionVersion,
            changed: outcome.rewritten
              ? ["title", "body", "verification_section"]
              : ["verification_section"],
            // The title GitHub now shows, so the session's view follows a rename.
            ...(outcome.rewritten ? { title } : {}),
          },
        });
  // The first time the session learns its pull request, opened or adopted, it
  // records GitHub's draft state: an adopted one may already be ready for review.
  const firstLearned = target.number === null;
  host.commitControlEvents(session, [event], now, () => {
    sql.exec(
      "UPDATE pull_request SET number = ?, url = ?, section_version = ? WHERE id = 1",
      outcome.number,
      outcome.url,
      sectionVersion,
    );
    if (firstLearned) {
      sql.exec("UPDATE pull_request SET state = ? WHERE id = 1", outcome.draft ? "draft" : "open");
    }
    if (firstLearned && outcome.kind === "updated" && existingBranch !== null) {
      markPullRequestAdopted(sql);
    }
    // A description admitted during the await above is newer and is written by
    // the next update.
    if (description !== null && (outcome.kind === "created" || outcome.rewritten)) {
      sql.exec(
        "UPDATE pull_request_description SET applied_version = MAX(applied_version, ?) WHERE id = 1",
        description.version,
      );
    }
  });
  if (firstLearned) {
    // Record the pull request's number once, opened or adopted, so the
    // `pull_request` webhook can find the session. A failed index write is
    // logged, never thrown out of the frame that reported the push.
    await writeIndexColumn(
      host,
      "session.pull_request",
      session,
      "UPDATE session_index SET pull_request_number = ? WHERE session_id = ?",
      outcome.number,
    );
  }
}

/**
 * One `session_index` column written straight to D1, outside the outbox,
 * whose ordering guard would skip a write with no new event. A refused write
 * is logged, never thrown out of the frame that made the fact.
 */
function writeIndexColumn(
  host: SessionHost,
  operation: "session.pull_request",
  session: SessionRow,
  statement: string,
  value: string | number,
): Promise<void> {
  return host.objectEnv.DB.prepare(statement)
    .bind(value, session.id)
    .run()
    .then(
      () => undefined,
      () => {
        log({
          timestamp: new Date().toISOString(),
          severity: "error",
          service: "session-object",
          release: host.objectEnv.ONCUE_RELEASE,
          environment: host.objectEnv.ONCUE_ENV,
          operation,
          result: "index_write_failed",
          sessionId: session.id,
        });
      },
    );
}

/** `checksCoverage` as the section words it: a result OnCue does not believe reads as no checks. */
function sectionCoverage(coverage: ChecksCoverage): SectionCoverage {
  switch (coverage.kind) {
    case "current":
      return { kind: "current", outcome: coverage.outcome };
    case "failed":
    case "stale":
      return { kind: coverage.kind };
    case "held":
    case "none":
      return { kind: "none" };
  }
}
