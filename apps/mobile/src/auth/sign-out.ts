/**
 * Signing out forgets everything the phone kept for the account: the event
 * cache, the composer's drafts, and last the token, which moves the app to
 * sign-in. A part that cannot be cleared never keeps the token alive.
 */
import { createDraftStore, type DraftStore } from "../actions/drafts";
import type { EventCache } from "../cache/cache";
import type { Auth } from "./auth";

/** The SQLite file the cache and the drafts share (`src/cache/open.ts`). */
export const PHONE_DATABASE = "oncue-cache.db";

export async function signOutAndForget(deps: {
  readonly auth: Pick<Auth, "signOut">;
  readonly cache: Pick<EventCache, "clear">;
  readonly drafts: () => Promise<Pick<DraftStore, "clear">>;
}): Promise<void> {
  await Promise.allSettled([deps.cache.clear(), deps.drafts().then((drafts) => drafts.clear())]);
  await deps.auth.signOut();
}

/**
 * The phone's draft store, opened on the cache's file. Loaded only when
 * signing out, so a screen that never signs out never opens the native module.
 */
export async function phoneDrafts(): Promise<DraftStore> {
  const { openDatabaseAsync } = await import("expo-sqlite");
  return createDraftStore(await openDatabaseAsync(PHONE_DATABASE));
}
