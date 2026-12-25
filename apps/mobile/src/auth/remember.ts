/**
 * Keeps the cache in step with sign-in. A confirmed sign-in is recorded there,
 * so the next launch may show the saved list while sign-in is still being
 * restored; a confirmed sign-out clears the cache, the record with it, however
 * it came about. Drafts go only when the person signs out (`sign-out.ts`), so
 * a session that ended by itself costs no unsent words. "Not heard from" changes nothing: the saved data
 * stays for the next launch, behind the sign-in screen.
 *
 * The cache runs its calls in the order they are made, and this asks for a
 * clear the moment the state changes. Started before any screen, it is always
 * ahead of what a screen of the next account reads or writes.
 */
import type { EventCache } from "../cache/cache";
import type { Auth } from "./auth";

export function rememberSignIn(
  auth: Pick<Auth, "state" | "subscribe" | "unconfirmed">,
  cache: Pick<EventCache, "clear" | "markSignedIn">,
  /** Whatever else this launch holds for the account, forgotten at the same moments. */
  forget: () => void = () => undefined,
): () => void {
  let known: "signed_in" | "signed_out" | null = null;
  function hear() {
    const state = auth.state();
    if (state === "loading" || state === known || auth.unconfirmed?.() === true) {
      return;
    }
    // Also on the way in: a request the last account had in flight may have saved its answer after the sign-out.
    if (state === "signed_out" || known === "signed_out") {
      void cache.clear().catch(() => undefined);
      forget();
    }
    if (state === "signed_in") {
      void cache.markSignedIn().catch(() => undefined);
    }
    known = state;
  }
  const unsubscribe = auth.subscribe(hear);
  hear();
  return unsubscribe;
}
