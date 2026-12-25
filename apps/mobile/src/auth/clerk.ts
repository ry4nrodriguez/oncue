/**
 * Sign-in through Clerk, the method every deployment uses. Clerk's Expo SDK is
 * React-based, so this object holds no Clerk code: a component under Clerk's
 * provider (`ClerkSignIn.tsx`) hands it a `ClerkPort` once Clerk has loaded,
 * and everything else talks to the plain `Auth` interface as before.
 *
 * The token is Clerk's ordinary short-lived session token, which the Worker
 * verifies as a bearer (record 05, "Native clients"). Clerk keeps and renews
 * it; this object never stores it. What lasts between launches is Clerk's own
 * device token, in the secure store through the token cache, which sign-out
 * deletes.
 */
import type { Auth, AuthState, SignInProvider } from "./auth";

/** How a browser hand-off ended: a live session, the person backing out, or anything else. */
export type HandOffOutcome = "signed_in" | "cancelled" | "incomplete";

/** What this object needs from a loaded Clerk; `clerk-port.ts` makes one from Clerk's own objects. */
export interface ClerkPort {
  /** Whether Clerk holds an active session now. */
  signedIn(): boolean;
  /** A session token, Clerk's cached one unless `fresh`; `null` with no session. May throw. */
  getToken(fresh: boolean): Promise<string | null>;
  /** Opens the provider's sign-in in the browser and, when it returns, makes the session active. */
  handOff(provider: SignInProvider): Promise<HandOffOutcome>;
  signOut(): Promise<void>;
  /** Hears every change Clerk makes to its client, session, or user; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** The signed-in user's picture as Clerk gives it, or `null`. */
  imageUrl(): string | null;
}

export type ClerkAuth = Auth & {
  /** Gives the object a loaded Clerk; the function returned takes it back. */
  attach(port: ClerkPort): () => void;
};

/** How long launch waits for Clerk to load before showing sign-in without it. */
export const CLERK_LOAD_BOUND_MS = 15_000;

export type Timers = {
  readonly setTimeout: (run: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
};

const SYSTEM_TIMERS: Timers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Only an https address is drawn; anything else from the account is ignored. */
function safePicture(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

export function createClerkAuth(input: {
  /** Deletes what Clerk's token cache wrote to the device. */
  readonly forgetDevice: () => Promise<void>;
  readonly providers?: readonly SignInProvider[];
  readonly loadBoundMs?: number;
  readonly timers?: Timers;
}): ClerkAuth {
  const providers = input.providers ?? ["github"];
  const loadBoundMs = input.loadBoundMs ?? CLERK_LOAD_BOUND_MS;
  const timers = input.timers ?? SYSTEM_TIMERS;
  let port: ClerkPort | null = null;
  // Launch has stopped waiting for Clerk, so with none the app is signed out rather than loading.
  let settled = false;
  // Signed out while Clerk was not there to be told; it is told when it attaches.
  let owesSignOut = false;
  // A sign-out Clerk is still being told of; a new sign-in waits for it, or it would end the new session.
  let leaving: Promise<void> | null = null;
  // Set by sign-out until the next sign-in: a session Clerk still holds in
  // memory, because its sign-out could not reach Clerk, is never used again.
  let forgotten = false;
  const listeners = new Set<() => void>();
  let decide: () => void = () => undefined;
  /** Resolves once the state is first anything but "loading". */
  const decided = new Promise<void>((resolve) => {
    decide = resolve;
  });
  let refreshing: Promise<boolean> | null = null;
  let lastState: AuthState = "loading";
  let lastPicture: string | null = null;
  let lastUnconfirmed = false;

  function state(): AuthState {
    if (forgotten) {
      return "signed_out";
    }
    if (port === null) {
      return settled ? "signed_out" : "loading";
    }
    return port.signedIn() ? "signed_in" : "signed_out";
  }

  function unconfirmed(): boolean {
    return port === null && settled && !forgotten;
  }

  function picture(): string | null {
    return port !== null && state() === "signed_in" ? safePicture(port.imageUrl()) : null;
  }

  /** Tells listeners only when what they read has changed. */
  function update() {
    const nextState = state();
    const nextPicture = picture();
    const nextUnconfirmed = unconfirmed();
    if (
      nextState === lastState &&
      nextPicture === lastPicture &&
      nextUnconfirmed === lastUnconfirmed
    ) {
      return;
    }
    lastState = nextState;
    lastPicture = nextPicture;
    lastUnconfirmed = nextUnconfirmed;
    if (nextState !== "loading") {
      decide();
    }
    for (const listener of listeners) {
      listener();
    }
  }

  async function signOut(): Promise<void> {
    forgotten = true;
    update();
    const held = port;
    owesSignOut = held === null;
    try {
      await held?.signOut();
    } catch {
      // Unreachable Clerk: the device token below is deleted all the same.
    }
    try {
      await input.forgetDevice();
    } catch {
      // A store that refuses is not a reason to stay signed in.
    }
  }

  return {
    available: true,
    providers,
    state,
    unconfirmed,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attach(next) {
      port = next;
      const unsubscribe = next.subscribe(update);
      update();
      if (owesSignOut) {
        leaving = signOut();
      }
      return () => {
        unsubscribe();
        if (port === next) {
          port = null;
          settled = true;
          update();
        }
      };
    },
    async restore() {
      if (state() !== "loading") {
        return;
      }
      const handle = timers.setTimeout(() => {
        settled = true;
        update();
      }, loadBoundMs);
      await decided;
      timers.clearTimeout(handle);
    },
    async signIn(provider) {
      const held = port;
      if (held === null) {
        return false;
      }
      await leaving;
      if (forgotten && held.signedIn()) {
        // A session a failed sign-out left behind would make Clerk refuse a new one.
        await held.signOut().catch(() => undefined);
      }
      let outcome: HandOffOutcome;
      try {
        outcome = await held.handOff(provider ?? providers[0] ?? "github");
      } catch {
        return false;
      }
      if (outcome !== "signed_in" || !held.signedIn()) {
        return false;
      }
      forgotten = false;
      update();
      return true;
    },
    async token() {
      await decided;
      const held = port;
      if (held === null || state() !== "signed_in") {
        return null;
      }
      try {
        return await held.getToken(false);
      } catch {
        return null;
      }
    },
    refresh() {
      if (refreshing === null) {
        refreshing = (async () => {
          await decided;
          const held = port;
          if (held === null || state() !== "signed_in") {
            return false;
          }
          let fresh: string | null = null;
          try {
            fresh = await held.getToken(true);
          } catch {
            fresh = null;
          }
          if (fresh === null) {
            await signOut();
            return false;
          }
          return true;
        })().finally(() => {
          refreshing = null;
        });
      }
      return refreshing;
    },
    signOut,
    pictureUrl: picture,
  };
}
