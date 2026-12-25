/**
 * The composer's unsent text, one per session, kept across restarts in the
 * app's SQLite file beside the event cache (Expo Go ships `expo-sqlite`; the
 * secure store is for the sign-in token alone). With it is the id of a
 * message sent and not yet answered, so after a restart the screen can tell
 * from the replay whether it landed: if so the draft goes, and if not it is
 * shown as not sent, and a tap sends it under the same id.
 *
 * Only what the person typed into the composer is here. Keys, tokens, and
 * secret values are typed into their own fields, which never reach this
 * store. Signing out clears it with the cache.
 */
import type { Database } from "../cache/cache";

export type Draft = {
  readonly text: string;
  /** The message sent from this text and not answered yet, or null. */
  readonly pendingCommandId: string | null;
};

export interface DraftStore {
  read(sessionId: string): Promise<Draft | null>;
  /** An empty text with nothing pending removes the row. */
  write(sessionId: string, draft: Draft): Promise<void>;
  remove(sessionId: string): Promise<void>;
  /** Every draft, on sign-out. */
  clear(): Promise<void>;
}

export const DRAFT_SCHEMA = `
CREATE TABLE IF NOT EXISTS composer_draft (
  session_id TEXT PRIMARY KEY NOT NULL,
  text TEXT NOT NULL,
  pending_command_id TEXT,
  updated_at INTEGER NOT NULL
);
`;

type Row = { readonly text: string; readonly pending_command_id: string | null };

export async function createDraftStore(
  db: Database,
  now: () => number = Date.now,
): Promise<DraftStore> {
  await db.execAsync(DRAFT_SCHEMA);
  // One write at a time, so a slow write never lands after a later one.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  }
  return {
    async read(sessionId) {
      await queue;
      const row = await db.getFirstAsync<Row>(
        "SELECT text, pending_command_id FROM composer_draft WHERE session_id = ?",
        sessionId,
      );
      return row === null ? null : { text: row.text, pendingCommandId: row.pending_command_id };
    },
    write: (sessionId, draft) =>
      serial(async () => {
        if (draft.text === "" && draft.pendingCommandId === null) {
          await db.runAsync("DELETE FROM composer_draft WHERE session_id = ?", sessionId);
          return;
        }
        await db.runAsync(
          "INSERT INTO composer_draft (session_id, text, pending_command_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET text = excluded.text, pending_command_id = excluded.pending_command_id, updated_at = excluded.updated_at",
          sessionId,
          draft.text,
          draft.pendingCommandId,
          now(),
        );
      }),
    remove: (sessionId) =>
      serial(async () => {
        await db.runAsync("DELETE FROM composer_draft WHERE session_id = ?", sessionId);
      }),
    clear: () =>
      serial(async () => {
        await db.runAsync("DELETE FROM composer_draft");
      }),
  };
}
