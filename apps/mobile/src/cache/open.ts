import { openDatabaseAsync } from "expo-sqlite";
import { createEventCache, type EventCache } from "./cache";

/**
 * The app's one database file, in the app's own sandboxed storage. The drafts
 * open the same file with the same options, which `expo-sqlite` answers with
 * this same connection, so the journal set here is theirs too.
 */
export async function openEventCache(): Promise<EventCache> {
  const db = await openDatabaseAsync("oncue-cache.db");
  // A write-ahead log makes each write cheaper. It is only speed, so a file that keeps its old journal still opens.
  await db.execAsync("PRAGMA journal_mode = WAL").catch(() => undefined);
  // Deleted rows are overwritten, so signing out leaves none of their text in the file.
  await db.execAsync("PRAGMA secure_delete = ON").catch(() => undefined);
  return createEventCache(db);
}
