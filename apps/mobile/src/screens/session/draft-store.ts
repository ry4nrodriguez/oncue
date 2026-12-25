/**
 * The composer's draft store, opened once per launch on the app's one
 * SQLite file beside the event cache (`actions/drafts.ts`). Opened here, on
 * first use, so the session screen needs nothing new from the app's boot.
 */
import { openDatabaseAsync } from "expo-sqlite";
import { createDraftStore, type DraftStore } from "../../actions/drafts";

let opening: Promise<DraftStore> | null = null;

export function openDraftStore(): Promise<DraftStore> {
  if (opening === null) {
    opening = openDatabaseAsync("oncue-cache.db").then((db) => createDraftStore(db));
    // A failed open is tried again by the next screen rather than remembered.
    opening.catch(() => {
      opening = null;
    });
  }
  return opening;
}
