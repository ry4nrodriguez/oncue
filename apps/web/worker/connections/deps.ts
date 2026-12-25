/**
 * What every caller of the connection machinery is given: the routes for a
 * signed-in person, and the session object for its sandbox's calls. Null when
 * the keyring is unset or malformed, so nothing can open a grant.
 */

import { cachedCredentialKeyring } from "../routes/credential-keyring";
import type { ConnectionDeps } from "./store";

export async function toolConnectionDeps(env: Env): Promise<ConnectionDeps | null> {
  const keyring = await cachedCredentialKeyring(env.ONCUE_BROKER_KEYRING);
  if (keyring.kind !== "ok") {
    return null;
  }
  return {
    db: env.DB,
    keyring: keyring.keyring,
    // Bound: workerd throws "Illegal invocation" when `fetch` loses its `this`.
    fetch: fetch.bind(globalThis),
    now: () => new Date(),
    newId: () => `tc_${crypto.randomUUID()}`,
    envName: env.ONCUE_ENV,
    release: env.ONCUE_RELEASE,
    doubleOrigin: env.ONCUE_NOTION_DOUBLE_ORIGIN,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
