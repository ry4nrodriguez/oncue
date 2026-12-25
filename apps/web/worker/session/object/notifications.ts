// Record 17's notifications, decided where a state change commits. Every
// commit's outbox snapshot already reads whether a card is open and the
// current run's state; `noteAttention` classifies those two facts and queues
// a notification only when the class changes. The last class is a one-row
// table held in memory, and the next due time is held in memory too, so a
// frame that changes nothing reads no row for either.

import type { RunState } from "@oncue/protocol";
import { log } from "../../log";
import {
  type Attention,
  type AttentionMark,
  attentionOf,
  markOf,
  sameMark,
  shouldNotify,
} from "../../notifications/attention";
import { deliverNotification } from "../../notifications/deliver";
import { cleanTitle, type NotificationState } from "../../notifications/payload";
import { cachedVapidKeys } from "../../notifications/web-push";
import { cachedCredentialKeyring } from "../../routes/credential-keyring";
import { backoffMs } from "../outbox";
import type { SessionHost } from "./host";
import { readCurrentRunForProjection, readWaitingForUser } from "./store-session";

/** How long a change waits before it is sent, so a card answered at once sends nothing. */
export const NOTIFY_SETTLE_MS = 15_000;
/** How long a claimed row is left alone by another drain while its delivery runs. */
export const NOTIFY_LEASE_MS = 60_000;
/** Attempts before a notification that keeps failing is dropped. */
export const NOTIFY_MAX_ATTEMPTS = 5;
/** A notification older than this is no longer news, and is dropped. */
export const NOTIFY_MAX_AGE_MS = 10 * 60_000;
/** Rows one drain delivers; the rest wait for the next. */
export const NOTIFY_BATCH = 4;

export interface NotifyEnv {
  readonly ONCUE_ENV: string;
  readonly ONCUE_NOTIFY_SETTLE_SECONDS?: string | undefined;
}

/**
 * The settle delay, or null when queuing is off. Both overrides apply only
 * locally: a whole number of seconds for the stack and its end-to-end tests,
 * and "off" for unit suites whose alarm timing would otherwise move.
 */
export function settleDelayMs(env: NotifyEnv): number | null {
  const raw = env.ONCUE_NOTIFY_SETTLE_SECONDS;
  if (env.ONCUE_ENV !== "local" || raw === undefined || raw === "") {
    return NOTIFY_SETTLE_MS;
  }
  if (raw === "off") {
    return null;
  }
  const seconds = Number(raw);
  return Number.isInteger(seconds) && seconds >= 0 ? seconds * 1000 : NOTIFY_SETTLE_MS;
}

/** The mark: memory first, one row on the first commit after a wake. Null is a session with none yet. */
function loadMark(host: SessionHost): AttentionMark | null {
  if (host.notificationMark !== undefined) {
    return host.notificationMark;
  }
  const row = host.objectCtx.storage.sql
    .exec<{ kind: string; run_id: string | null }>(
      "SELECT kind, run_id FROM notification_mark WHERE id = 1",
    )
    .toArray()[0];
  // The CHECK on `kind` allows exactly the three classes.
  const mark =
    row === undefined ? null : { kind: row.kind as AttentionMark["kind"], runId: row.run_id };
  host.notificationMark = mark;
  return mark;
}

/** The earliest due row, by the index; zero rows read when none is queued. */
function readEarliestDue(host: SessionHost): number | null {
  const row = host.objectCtx.storage.sql
    .exec<{ due_at_ms: number }>(
      "SELECT due_at_ms FROM notification_outbox ORDER BY due_at_ms ASC LIMIT 1",
    )
    .toArray()[0];
  return row === undefined ? null : row.due_at_ms;
}

/** For `rearm`: memory, loaded once per wake. */
export function notificationDueMs(host: SessionHost): number | null {
  if (host.notificationDueAtMs === undefined) {
    host.notificationDueAtMs = readEarliestDue(host);
  }
  return host.notificationDueAtMs;
}

/**
 * Called by `enqueueOutboxSnapshot` inside the commit's transaction, with
 * the facts it read and the commit's sequence. Writes the mark only when the
 * class changes, and keeps memory in step with it.
 */
export function noteAttention(
  host: SessionHost,
  sessionId: string,
  waitingForUser: boolean,
  currentRun: { readonly runId: string; readonly state: RunState } | null,
  sequence: number,
  nowMs: number,
): void {
  const next = attentionOf(waitingForUser, currentRun);
  const nextMark = markOf(next);
  const previous = loadMark(host);
  if (previous !== null && sameMark(previous, nextMark)) {
    return;
  }
  const sql = host.objectCtx.storage.sql;
  // A plain update when the row exists: an upsert reads more rows than the
  // one key it changes (record 01, "Read cost").
  if (previous === null) {
    sql.exec(
      "INSERT INTO notification_mark (id, kind, run_id) VALUES (1,?,?)",
      nextMark.kind,
      nextMark.runId,
    );
  } else {
    sql.exec(
      "UPDATE notification_mark SET kind = ?, run_id = ? WHERE id = 1",
      nextMark.kind,
      nextMark.runId,
    );
  }
  // Memory follows the write, so the next commit reads nothing. A commit that
  // throws rolls the row back but not this; until the next wake memory is
  // then one class ahead, which can cost at most one notification.
  host.notificationMark = nextMark;
  const settle = settleDelayMs(host.objectEnv);
  if (settle === null || next.kind === "none" || !shouldNotify(previous, next)) {
    return;
  }
  const dueAtMs = nowMs + settle;
  sql.exec(
    `INSERT OR IGNORE INTO notification_outbox (id, dedupe_key, kind, run_id, due_at_ms, attempts, done_targets_json, created_at_ms)
       VALUES (?,?,?,?,?,0,'[]',?)`,
    crypto.randomUUID(),
    `${sessionId}:${sequence}`,
    next.kind,
    next.runId,
    dueAtMs,
    nowMs,
  );
  // Read again at the next rearm: one indexed row, once per queued change.
  host.notificationDueAtMs = undefined;
}

type QueuedRow = {
  readonly id: string;
  readonly dedupe_key: string;
  readonly kind: "needs_you" | "finished";
  readonly run_id: string | null;
  readonly attempts: number;
  readonly done_targets_json: string;
  readonly created_at_ms: number;
};

/** The state to send now, or null when the change has been undone or overtaken. */
export function deliverableState(
  row: Pick<QueuedRow, "kind" | "run_id">,
  current: Attention,
  questionOpen: boolean,
): NotificationState | null {
  if (row.kind === "needs_you") {
    if (current.kind !== "needs_you") {
      return null;
    }
    if (current.reason === "waiting") {
      return questionOpen ? "question" : "approval";
    }
    return current.reason;
  }
  if (current.kind !== "finished" || current.runId !== row.run_id) {
    return null;
  }
  return current.state;
}

function dropRow(host: SessionHost, id: string): void {
  host.objectCtx.storage.sql.exec("DELETE FROM notification_outbox WHERE id = ?", id);
}

function logDropped(host: SessionHost, sessionId: string, reason: string): void {
  log({
    timestamp: new Date().toISOString(),
    severity: "warn",
    service: "session-object",
    release: host.objectEnv.ONCUE_RELEASE,
    environment: host.objectEnv.ONCUE_ENV,
    operation: "notification.dropped",
    result: "dropped",
    errorCategory: reason,
    sessionId,
  });
}

/** Written only by `deliverRow`, so it is always an array of target ids. */
function doneTargets(json: string): ReadonlySet<string> {
  return new Set(JSON.parse(json) as string[]);
}

async function deliverRow(host: SessionHost, row: QueuedRow, nowMs: number): Promise<void> {
  const session = host.readSession();
  if (session === null || session.state !== "active") {
    dropRow(host, row.id);
    return;
  }
  const sql = host.objectCtx.storage.sql;
  const current = attentionOf(readWaitingForUser(sql), readCurrentRunForProjection(sql));
  const questionOpen =
    sql
      .exec<{ open: number }>("SELECT EXISTS(SELECT 1 FROM question WHERE state = 'open') AS open")
      .one().open === 1;
  const state = deliverableState(row, current, questionOpen);
  if (state === null) {
    dropRow(host, row.id);
    return;
  }
  if (nowMs - row.created_at_ms > NOTIFY_MAX_AGE_MS) {
    dropRow(host, row.id);
    logDropped(host, session.id, "too_old");
    return;
  }
  const env = host.objectEnv;
  const keyring = await cachedCredentialKeyring(env.ONCUE_BROKER_KEYRING);
  const already = doneTargets(row.done_targets_json);
  const result = await deliverNotification(
    {
      db: env.DB,
      keyring: keyring.kind === "ok" ? keyring.keyring : null,
      vapid: await cachedVapidKeys(env.ONCUE_VAPID_PRIVATE_KEY),
      fetch: (url, init) => fetch(url, init),
      nowMs: () => Date.now(),
      environment: env.ONCUE_ENV,
      release: env.ONCUE_RELEASE,
      vapidSubject: env.ONCUE_VAPID_SUBJECT,
    },
    {
      workspaceId: session.workspaceId,
      sessionId: session.id,
      kind: row.kind,
      state,
      title: cleanTitle(session.title),
      deliveryId: row.dedupe_key,
      occurredAt: new Date(row.created_at_ms).toISOString(),
    },
    already,
  );
  // An erase during the delivery left empty tables, so these writes touch nothing.
  if (!result.retry) {
    dropRow(host, row.id);
    return;
  }
  const attempts = row.attempts + 1;
  if (attempts >= NOTIFY_MAX_ATTEMPTS) {
    dropRow(host, row.id);
    logDropped(host, session.id, "attempts");
    return;
  }
  const waitMs = Math.min(
    Math.max(backoffMs(attempts), result.retryAfterMs ?? 0),
    NOTIFY_MAX_AGE_MS,
  );
  sql.exec(
    "UPDATE notification_outbox SET attempts = ?, done_targets_json = ?, due_at_ms = ? WHERE id = ?",
    attempts,
    JSON.stringify([...already, ...result.done]),
    Date.now() + waitMs,
    row.id,
  );
}

/**
 * Called by `drainOutboxNow`. Runs no query unless memory says a row is due,
 * so the per-frame drain stays free. Due rows are claimed (moved a lease
 * ahead) before any await, so two drains never send one notification twice.
 */
export async function drainNotifications(host: SessionHost): Promise<void> {
  if (host.erased) {
    return;
  }
  const due = notificationDueMs(host);
  const nowMs = Date.now();
  if (due === null || due > nowMs) {
    return;
  }
  const sql = host.objectCtx.storage.sql;
  const rows = sql
    .exec<QueuedRow>(
      `SELECT id, dedupe_key, kind, run_id, attempts, done_targets_json, created_at_ms
         FROM notification_outbox WHERE due_at_ms <= ? ORDER BY due_at_ms ASC LIMIT ?`,
      nowMs,
      NOTIFY_BATCH,
    )
    .toArray();
  for (const row of rows) {
    sql.exec(
      "UPDATE notification_outbox SET due_at_ms = ? WHERE id = ?",
      nowMs + NOTIFY_LEASE_MS,
      row.id,
    );
  }
  host.notificationDueAtMs = readEarliestDue(host);
  for (const row of rows) {
    await deliverRow(host, row, nowMs);
  }
  host.notificationDueAtMs = readEarliestDue(host);
}
