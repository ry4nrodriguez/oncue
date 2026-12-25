/**
 * The phone's local copy of what it has read: the session list, each
 * session's event log with its last sequence, which ended runs were seen, and
 * whether the phone was last signed in. Nothing else is kept here, and never
 * the sign-in token.
 *
 * The event log follows one rule (`continueFrom` in `@oncue/client`): it holds
 * every sequence from 1 to its last, none missing and none twice. The primary
 * key makes a duplicate impossible, and an append that would leave a hole
 * writes nothing at all. The socket then asks again from the last sequence
 * held, so the server sends the missing events; the server's log is the
 * truth, and this is only a copy of its beginning.
 */
import {
  continueFrom,
  endedRunId,
  type HeldEvent,
  heldFrom,
  isUnreadableEntry,
  parseListSessionsResponse,
  type SessionListRow,
} from "@oncue/client";

export type Bind = string | number | null;

/** The part of an SQLite connection the cache uses; `expo-sqlite`'s database has it. */
export interface Database {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: Bind[]): Promise<unknown>;
  getAllAsync<T>(sql: string, ...params: Bind[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, ...params: Bind[]): Promise<T | null>;
}

export type AppendResult =
  | { readonly kind: "written"; readonly count: number; readonly through: number }
  | { readonly kind: "gap"; readonly expected: number; readonly found: number };

export interface EventCache {
  /**
   * The session's events, in order from sequence 1 with none missing. One this
   * build cannot read comes back as a step over, so a newer build reads it.
   */
  readEvents(sessionId: string): Promise<readonly HeldEvent[]>;
  lastSequence(sessionId: string): Promise<number>;
  append(sessionId: string, events: readonly HeldEvent[]): Promise<AppendResult>;
  /** The last list read, or `null` before any. */
  readSessions(): Promise<readonly SessionListRow[] | null>;
  /**
   * Replaces the list, and drops the logs of sessions no longer in it. The
   * first list this device ever reads counts as seen, as the web sidebar's
   * first list does, so runs that ended before it do not all show as new.
   */
  writeSessions(rows: readonly SessionListRow[]): Promise<void>;
  readSeenRuns(): Promise<ReadonlyMap<string, string>>;
  markSeen(sessionId: string, runId: string): Promise<void>;
  /** Whether the phone was signed in when it was last sure; `clear` makes it false with the rest. */
  wasSignedIn(): Promise<boolean>;
  markSignedIn(): Promise<void>;
  /** Everything, on sign-out. */
  clear(): Promise<void>;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS session_row (
  session_id TEXT PRIMARY KEY NOT NULL,
  position INTEGER NOT NULL,
  row_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_event (
  session_id TEXT NOT NULL,
  session_sequence INTEGER NOT NULL CHECK (session_sequence > 0),
  event_json TEXT NOT NULL,
  PRIMARY KEY (session_id, session_sequence)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS session_log (
  session_id TEXT PRIMARY KEY NOT NULL,
  last_sequence INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS session_list_read (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  read_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS seen_run (
  session_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signed_in (
  id INTEGER PRIMARY KEY CHECK (id = 1)
);
`;

/** How many events one statement writes, so a long history takes few trips to the native side. */
const APPEND_ROWS = 100;

export async function createEventCache(db: Database): Promise<EventCache> {
  await db.execAsync(SCHEMA);
  // One connection, so every call runs alone: a transaction never interleaves with another.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }
  async function transaction<T>(task: () => Promise<T>): Promise<T> {
    await db.execAsync("BEGIN IMMEDIATE");
    try {
      const result = await task();
      await db.execAsync("COMMIT");
      return result;
    } catch (error) {
      await db.execAsync("ROLLBACK");
      throw error;
    }
  }
  async function last(sessionId: string): Promise<number> {
    const row = await db.getFirstAsync<{ last_sequence: number }>(
      "SELECT last_sequence FROM session_log WHERE session_id = ?",
      sessionId,
    );
    return row?.last_sequence ?? 0;
  }

  return {
    readEvents: (sessionId) =>
      serial(async () => {
        const rows = await db.getAllAsync<{ session_sequence: number; event_json: string }>(
          "SELECT session_sequence, event_json FROM session_event WHERE session_id = ? ORDER BY session_sequence",
          sessionId,
        );
        const events: HeldEvent[] = [];
        for (const row of rows) {
          let raw: unknown;
          try {
            raw = JSON.parse(row.event_json);
          } catch {
            break;
          }
          const held = heldFrom(raw);
          if (held === null || held.sessionSequence !== row.session_sequence) {
            break;
          }
          events.push(held);
        }
        // Only the unbroken start: whatever follows a row that no longer reads is asked for again.
        const kept = continueFrom(0, events);
        return kept.kind === "next" ? kept.events : [];
      }),
    lastSequence: (sessionId) => serial(() => last(sessionId)),
    append: (sessionId, events) =>
      serial(() =>
        transaction(async (): Promise<AppendResult> => {
          const through = await last(sessionId);
          const next = continueFrom(through, events);
          if (next.kind === "gap") {
            return next;
          }
          for (let start = 0; start < next.events.length; start += APPEND_ROWS) {
            const batch = next.events.slice(start, start + APPEND_ROWS);
            await db.runAsync(
              `INSERT INTO session_event (session_id, session_sequence, event_json) VALUES ${batch.map(() => "(?, ?, ?)").join(", ")}`,
              ...batch.flatMap((event) => [
                sessionId,
                event.sessionSequence,
                // What arrived, so a build that knows the type reads it later.
                JSON.stringify(isUnreadableEntry(event) ? event.raw : event),
              ]),
            );
          }
          const end = next.events.at(-1)?.sessionSequence ?? through;
          if (end !== through) {
            await db.runAsync(
              "INSERT INTO session_log (session_id, last_sequence) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET last_sequence = excluded.last_sequence",
              sessionId,
              end,
            );
          }
          return { kind: "written", count: next.events.length, through: end };
        }),
      ),
    readSessions: () =>
      serial(async () => {
        const rows = await db.getAllAsync<{ row_json: string }>(
          "SELECT row_json FROM session_row ORDER BY position",
        );
        const read = await db.getFirstAsync<{ read_at: number }>(
          "SELECT read_at FROM session_list_read WHERE id = 1",
        );
        if (read === null) {
          return null;
        }
        const sessions: unknown[] = [];
        for (const row of rows) {
          try {
            sessions.push(JSON.parse(row.row_json));
          } catch {
            return null;
          }
        }
        // Read back through the same parser as a fresh answer, so a stale shape never reaches a screen.
        const parsed = parseListSessionsResponse(200, { sessions });
        return parsed.kind === "listed" ? parsed.sessions : null;
      }),
    writeSessions: (rows) =>
      serial(() =>
        transaction(async () => {
          const first =
            (await db.getFirstAsync<{ read_at: number }>(
              "SELECT read_at FROM session_list_read WHERE id = 1",
            )) === null;
          await db.runAsync(
            "INSERT INTO session_list_read (id, read_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET read_at = excluded.read_at",
            Date.now(),
          );
          await db.runAsync("DELETE FROM session_row");
          for (const [position, row] of rows.entries()) {
            await db.runAsync(
              "INSERT INTO session_row (session_id, position, row_json) VALUES (?, ?, ?)",
              row.sessionId,
              position,
              JSON.stringify(row),
            );
          }
          // A session the list no longer has was deleted: its copy goes too.
          const gone = "session_id NOT IN (SELECT session_id FROM session_row)";
          await db.runAsync(`DELETE FROM session_event WHERE ${gone}`);
          await db.runAsync(`DELETE FROM session_log WHERE ${gone}`);
          await db.runAsync(`DELETE FROM seen_run WHERE ${gone}`);
          if (first) {
            for (const row of rows) {
              const runId = endedRunId(row);
              if (runId !== null) {
                await db.runAsync(
                  "INSERT INTO seen_run (session_id, run_id) VALUES (?, ?) ON CONFLICT (session_id) DO NOTHING",
                  row.sessionId,
                  runId,
                );
              }
            }
          }
        }),
      ),
    readSeenRuns: () =>
      serial(async () => {
        const rows = await db.getAllAsync<{ session_id: string; run_id: string }>(
          "SELECT session_id, run_id FROM seen_run",
        );
        return new Map(rows.map((row) => [row.session_id, row.run_id]));
      }),
    markSeen: (sessionId, runId) =>
      serial(async () => {
        await db.runAsync(
          "INSERT INTO seen_run (session_id, run_id) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET run_id = excluded.run_id",
          sessionId,
          runId,
        );
      }),
    wasSignedIn: () =>
      serial(async () => (await db.getFirstAsync("SELECT id FROM signed_in")) !== null),
    markSignedIn: () =>
      serial(async () => {
        await db.runAsync("INSERT INTO signed_in (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
      }),
    clear: () =>
      serial(async () => {
        try {
          await transaction(async () => {
            for (const table of [
              "session_row",
              "session_list_read",
              "session_event",
              "session_log",
              "seen_run",
              "signed_in",
            ]) {
              await db.runAsync(`DELETE FROM ${table}`);
            }
          });
        } catch (error) {
          // Data that cannot be cleared must at least not be shown before sign-in is confirmed.
          await db.runAsync("DELETE FROM signed_in").catch(() => undefined);
          throw error;
        }
        // Emptied, because the write-ahead log would otherwise keep the deleted rows' text. The rows
        // are gone either way, so a checkpoint that cannot run does not fail the clear.
        await db.execAsync("PRAGMA wal_checkpoint(TRUNCATE)").catch(() => undefined);
      }),
  };
}
