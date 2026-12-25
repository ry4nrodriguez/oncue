/**
 * The `ClerkPort` made from what Clerk's Expo SDK hands a component: the
 * loaded Clerk object (`useClerk`) and the browser hand-off (`useSSO`). The
 * types are the few members used, so a test passes plain objects and this file
 * loads none of Clerk's code.
 */
import type { SignInProvider } from "./auth";
import type { ClerkPort, HandOffOutcome } from "./clerk";

/** The part of Clerk's loaded object the port reads. */
export type ClerkObject = {
  readonly isSignedIn: boolean;
  readonly session:
    | { getToken(options?: { skipCache?: boolean }): Promise<string | null> }
    | null
    | undefined;
  readonly user: { readonly imageUrl: string } | null | undefined;
  signOut(): Promise<unknown>;
  addListener(listener: () => void): () => void;
};

/** What `useSSO().startSSOFlow` answers, in the members read here. */
export type HandOffResult = {
  readonly createdSessionId: string | null;
  readonly setActive?: ((params: { session: string }) => Promise<void>) | undefined;
  readonly authSessionResult: { readonly type: string } | null;
};

export type StartHandOff = (params: {
  readonly strategy: "oauth_github" | "oauth_google";
}) => Promise<HandOffResult>;

const STRATEGY: Readonly<Record<SignInProvider, "oauth_github" | "oauth_google">> = {
  github: "oauth_github",
  google: "oauth_google",
};

/** The browser closed by the person, rather than a sign-in that went wrong. */
const BACKED_OUT = new Set(["cancel", "dismiss"]);

export function clerkPort(clerk: ClerkObject, startHandOff: StartHandOff): ClerkPort {
  return {
    signedIn: () => clerk.isSignedIn,
    async getToken(fresh) {
      const session = clerk.session;
      if (session === null || session === undefined) {
        return null;
      }
      const token = await session.getToken(fresh ? { skipCache: true } : undefined);
      return typeof token === "string" && token.length > 0 ? token : null;
    },
    async handOff(provider): Promise<HandOffOutcome> {
      const result = await startHandOff({ strategy: STRATEGY[provider] });
      if (result.createdSessionId !== null && result.setActive !== undefined) {
        await result.setActive({ session: result.createdSessionId });
        return "signed_in";
      }
      const ended = result.authSessionResult?.type;
      return ended !== undefined && BACKED_OUT.has(ended) ? "cancelled" : "incomplete";
    },
    async signOut() {
      await clerk.signOut();
    },
    subscribe: (listener) => clerk.addListener(() => listener()),
    imageUrl: () => clerk.user?.imageUrl ?? null,
  };
}
