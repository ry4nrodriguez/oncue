// Review comments on the session's pull request (record 16): what the
// reconcile imports from GitHub's answer, and the person's Dismiss.
//
// Only an author GitHub says has write access is imported. A comment from
// anyone else, or from a bot, is counted and nothing more: its text never
// reaches a row, an event, the browser, or an instruction.

import {
  buildEvent,
  type ProtocolEvent,
  type ProtocolEventOf,
  type UntrustedText,
} from "@oncue/protocol";
import type {
  FeedbackAuthor,
  FeedbackRecord,
  RepositoryPermission,
} from "../../github/feedback-read";
import type { ReviewsRead } from "../../github/feedback-snapshot";
import {
  classifyFeedback,
  judgeAuthor,
  planIntake,
  REVIEW_BODY_STORED_CHARS,
  reviewImportedPayload,
} from "../feedback-model";
import type { SessionHost } from "./host";
import type { SessionRow } from "./types";

type Judgements = Map<
  string,
  { readonly permission: RepositoryPermission; readonly checkedAtMs: number }
>;

/** The authors GitHub has answered for, all of them: one row each, a handful a session. */
export function readJudgements(sql: SqlStorage): Judgements {
  return new Map(
    sql
      .exec<{ author_id: string; permission: RepositoryPermission; checked_at_ms: number }>(
        "SELECT author_id, permission, checked_at_ms FROM review_author LIMIT 500",
      )
      .toArray()
      .map((row) => [
        row.author_id,
        { permission: row.permission, checkedAtMs: row.checked_at_ms },
      ]),
  );
}

/** The question the snapshot asks of each author: does the session need GitHub's answer for them? */
export function authorNeedsAsking(
  judgements: Judgements,
  nowMs: number,
): (author: FeedbackAuthor) => boolean {
  return (author) => judgeAuthor(author, judgements.get(author.id) ?? null, nowMs).kind === "ask";
}

interface SyncRow {
  readonly imported: number;
  readonly noWriteAccess: number;
  readonly bot: number;
  readonly overLimit: number;
  readonly seen: Record<string, string>;
}

function readSync(sql: SqlStorage): SyncRow {
  const row = sql
    .exec<{
      imported: number;
      no_write_access: number;
      bot: number;
      over_limit: number;
      seen_json: string;
    }>("SELECT imported, no_write_access, bot, over_limit, seen_json FROM review_sync WHERE id = 1")
    .toArray()[0];
  return row === undefined
    ? { imported: 0, noWriteAccess: 0, bot: 0, overLimit: 0, seen: {} }
    : {
        imported: row.imported,
        noWriteAccess: row.no_write_access,
        bot: row.bot,
        overLimit: row.over_limit,
        seen: JSON.parse(row.seen_json) as Record<string, string>,
      };
}

function envelope(session: SessionRow, now: string) {
  return {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    sandboxGeneration: session.sandboxGeneration,
    runtimeSequence: null,
    occurredAt: now,
  };
}

/**
 * Records what GitHub's read of the pull request's comments says: GitHub's
 * new answers on authors, `review.imported` for each new item from a writer,
 * `review.updated` for one whose text or state changed (an addressed or
 * dismissed item whose text changed needs attention again), and
 * `review.synced` when the counts change. Bounded by `planIntake`: at most 30
 * items a read, 200 a session. Reads the sync row, the author rows, and one
 * row per changed item.
 */
export function recordReviews(
  host: SessionHost,
  session: SessionRow,
  reviews: ReviewsRead,
  pullRequestNumber: number,
  judgements: Judgements,
  nowMs: number,
): void {
  const sql = host.objectCtx.storage.sql;
  const answered: [string, RepositoryPermission][] = [];
  for (const [authorId, permission] of reviews.permissions) {
    if (permission !== "failed") {
      judgements.set(authorId, { permission, checkedAtMs: nowMs });
      answered.push([authorId, permission]);
    }
  }
  const sorted = classifyFeedback(reviews.records, judgements, nowMs);
  const sync = readSync(sql);
  const seen = new Map(Object.entries(sync.seen));
  const intake = planIntake(sorted.importable, seen, seen.size);
  const now = new Date(nowMs).toISOString();
  const events: ProtocolEvent[] = [];
  const rows: (() => void)[] = [];
  for (const record of intake.take) {
    const payload = reviewImportedPayload(record, pullRequestNumber);
    if (payload === null) {
      continue;
    }
    const stored = seen.has(record.key)
      ? sql
          .exec<{ body: string; action_state: string }>(
            "SELECT body, action_state FROM review_feedback_item WHERE item_key = ?",
            record.key,
          )
          .toArray()[0]
      : undefined;
    seen.set(record.key, record.updatedAt);
    if (stored === undefined) {
      events.push(buildEvent("review.imported", { ...envelope(session, now), payload }));
      rows.push(() => insertItem(sql, record, payload.body, "unreviewed"));
      continue;
    }
    const textChanged = stored.body !== payload.body;
    const actionState =
      textChanged && (stored.action_state === "addressed" || stored.action_state === "dismissed")
        ? "unreviewed"
        : (stored.action_state as ProtocolEventOf<"review.updated">["payload"]["actionState"]);
    events.push(
      buildEvent("review.updated", {
        ...envelope(session, now),
        payload: {
          reviewItemId: payload.reviewItemId,
          actionState,
          body: textChanged ? payload.body : null,
          githubState: payload.githubState,
          locationCurrent: payload.locationCurrent,
          updatedAt: payload.updatedAt,
        },
      }),
    );
    rows.push(() => insertItem(sql, record, payload.body, actionState));
  }
  const counts = {
    imported: seen.size,
    noWriteAccess: sorted.noWriteAccess,
    bot: sorted.bot,
    overLimit: intake.overLimit,
  };
  const countsChanged =
    counts.imported !== sync.imported ||
    counts.noWriteAccess !== sync.noWriteAccess ||
    counts.bot !== sync.bot ||
    counts.overLimit !== sync.overLimit;
  if (countsChanged) {
    events.push(
      buildEvent("review.synced", {
        ...envelope(session, now),
        payload: {
          pullRequestNumber,
          imported: counts.imported,
          notImported: {
            noWriteAccess: counts.noWriteAccess,
            bot: counts.bot,
            overLimit: counts.overLimit,
          },
          observedAt: now,
        },
      }),
    );
  }
  const write = () => {
    for (const [authorId, permission] of answered) {
      sql.exec(
        "INSERT OR REPLACE INTO review_author (author_id, permission, checked_at_ms) VALUES (?, ?, ?)",
        authorId,
        permission,
        nowMs,
      );
    }
    for (const row of rows) {
      row();
    }
    sql.exec(
      `INSERT OR REPLACE INTO review_sync (id, imported, no_write_access, bot, over_limit, seen_json)
       VALUES (1, ?, ?, ?, ?, ?)`,
      counts.imported,
      counts.noWriteAccess,
      counts.bot,
      counts.overLimit,
      JSON.stringify(Object.fromEntries(seen)),
    );
  };
  if (events.length === 0) {
    host.objectCtx.storage.transactionSync(write);
    return;
  }
  host.commitControlEvents(session, events, now, write);
}

function insertItem(
  sql: SqlStorage,
  record: FeedbackRecord,
  body: UntrustedText,
  actionState: string,
): void {
  sql.exec(
    `INSERT INTO review_feedback_item
       (item_key, kind, author_login, body, path, line, review_state, outdated, action_state, github_updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (item_key) DO UPDATE SET
       body = ?4, path = ?5, line = ?6, review_state = ?7, outdated = ?8, action_state = ?9,
       github_updated_at = ?10`,
    record.key,
    record.kind,
    record.author.login.slice(0, 256),
    body.slice(0, REVIEW_BODY_STORED_CHARS),
    record.path,
    record.line,
    record.reviewState,
    record.outdated ? 1 : 0,
    actionState,
    record.updatedAt,
  );
}

/** Record 16: the person chose not to act on an item. A dismissed item comes back when its text changes on GitHub. */
export function dismissReviewItem(
  host: SessionHost,
  session: SessionRow,
  reviewItemId: string,
  userId: string,
): void {
  const sql = host.objectCtx.storage.sql;
  const now = new Date().toISOString();
  host.commitControlEvents(
    session,
    [
      buildEvent("review.dismissed", {
        ...envelope(session, now),
        payload: {
          reviewItemId:
            reviewItemId as ProtocolEventOf<"review.dismissed">["payload"]["reviewItemId"],
          userId: userId as ProtocolEventOf<"review.dismissed">["payload"]["userId"],
          reason: null,
        },
      }),
    ],
    now,
    () => {
      sql.exec(
        "UPDATE review_feedback_item SET action_state = 'dismissed' WHERE item_key = ?",
        reviewItemId,
      );
    },
  );
}
