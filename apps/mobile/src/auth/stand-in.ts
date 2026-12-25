/**
 * The local stack's stand-in sign-in. The dev server answers
 * `GET /dev/bearer-token` with a signed stand-in session token, which the
 * Worker verifies on its real bearer path; the route exists only while the
 * Worker runs with `ONCUE_ENV=local`, so this is built only for a local origin
 * (`config/app-config.ts`). A stand-in token lasts an hour, and a refused one
 * is replaced by asking the route again.
 */
import type { Auth, AuthState, TokenStore } from "./auth";

export const STAND_IN_TOKEN_KEY = "oncue.stand-in-token";

/** The part of `fetch` the stand-in needs; `credentials: "omit"` keeps the shared cookie store out. */
export type TokenFetch = (
  url: string,
  init: { readonly method: "GET"; readonly credentials: "omit" },
) => Promise<{ readonly ok: boolean; json(): Promise<unknown> }>;

function tokenOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const token = (body as Record<string, unknown>).token;
  return typeof token === "string" && token.length > 0 ? token : null;
}

export function createStandInAuth(input: {
  readonly origin: string;
  readonly fetch: TokenFetch;
  readonly store: TokenStore;
}): Auth {
  const { origin, fetch, store } = input;
  let current: string | null = null;
  let state: AuthState = "loading";
  // A sign-in or sign-out has answered, so a slower read of the store no longer may.
  let answered = false;
  let decide: () => void = () => undefined;
  /** Resolves once the state is first anything but "loading". */
  const decided = new Promise<void>((resolve) => {
    decide = resolve;
  });
  const listeners = new Set<() => void>();
  // Several requests refused together share one refresh.
  let refreshing: Promise<boolean> | null = null;

  function setState(next: AuthState) {
    if (next === state) {
      return;
    }
    state = next;
    decide();
    for (const listener of listeners) {
      listener();
    }
  }

  /** Asks the dev server for a token; `null` on any failure, whose details are not kept. */
  async function mint(): Promise<string | null> {
    try {
      const response = await fetch(`${origin}/dev/bearer-token`, {
        method: "GET",
        credentials: "omit",
      });
      if (!response.ok) {
        return null;
      }
      return tokenOf(await response.json());
    } catch {
      return null;
    }
  }

  async function keep(token: string | null): Promise<boolean> {
    answered = true;
    current = token;
    try {
      if (token === null) {
        await store.deleteItemAsync(STAND_IN_TOKEN_KEY);
      } else {
        await store.setItemAsync(STAND_IN_TOKEN_KEY, token);
      }
    } catch {
      // A store that refuses leaves the token in memory for this launch only.
    }
    setState(token === null ? "signed_out" : "signed_in");
    return token !== null;
  }

  return {
    available: true,
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async restore() {
      let stored: string | null = null;
      try {
        stored = await store.getItemAsync(STAND_IN_TOKEN_KEY);
      } catch {
        stored = null;
      }
      if (answered) {
        return;
      }
      current = stored;
      setState(stored === null ? "signed_out" : "signed_in");
    },
    async signIn() {
      return keep(await mint());
    },
    async token() {
      await decided;
      return current;
    },
    refresh() {
      if (refreshing === null) {
        refreshing = decided
          .then(mint)
          .then((token) => keep(token))
          .finally(() => {
            refreshing = null;
          });
      }
      return refreshing;
    },
    async signOut() {
      await keep(null);
    },
  };
}
