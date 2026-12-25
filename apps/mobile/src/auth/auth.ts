/**
 * Sign-in behind one small interface, so the method can change without the
 * screens or the requests knowing. Two implementations: the local stack's
 * stand-in (`stand-in.ts`) and Clerk (`clerk.ts`), which a deployment always
 * uses. The token is a credential: it never goes in a URL, a log line, an
 * error message, or the SQLite cache.
 */

export type AuthState = "loading" | "signed_in" | "signed_out";

/** An account a person signs in with through the browser. */
export type SignInProvider = "github" | "google";

export interface Auth {
  /** Whether this build can sign in at all. */
  readonly available: boolean;
  state(): AuthState;
  /**
   * True while "signed_out" means only that the method could not be asked, as
   * when Clerk never loaded: the person is sent to sign-in, but has not been
   * signed out. Absent: every "signed_out" is a real one. A change is heard
   * through `subscribe`.
   */
  unconfirmed?(): boolean;
  /** Hears every change of state; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** Reads a token the device already holds; called once at start. */
  restore(): Promise<void>;
  /**
   * The accounts sign-in offers, first the main one. Absent or empty: one
   * plain sign-in with no account to choose, as the stand-in's.
   */
  readonly providers?: readonly SignInProvider[];
  /** Signs in, with `provider` where `providers` lists any; false when it did not finish. */
  signIn(provider?: SignInProvider): Promise<boolean>;
  /** The token to send now, or `null` when signed out; while "loading" it waits for the restore. */
  token(): Promise<string | null>;
  /**
   * Replaces a token the server refused, waiting for the restore as `token`
   * does. Callers ask once per refusal; false means no fresh one could be had,
   * and the app is then signed out.
   */
  refresh(): Promise<boolean>;
  signOut(): Promise<void>;
  /**
   * The signed-in person's picture, for display only, or `null` when the
   * method knows none; a change is heard through `subscribe`.
   */
  pictureUrl?(): string | null;
}

/** Where the token is kept between launches: the platform's secure store. */
export interface TokenStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}
