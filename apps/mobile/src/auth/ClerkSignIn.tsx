/**
 * Clerk's provider at the root of a Clerk build, and the one component that
 * joins Clerk's React world to the app's `Auth` object: once Clerk has loaded
 * it attaches a port (`clerk-port.ts`), and it takes it back if Clerk goes
 * away. Loaded only by a Clerk build (`app/_layout.tsx`), so the stand-in's
 * build never runs Clerk's code.
 *
 * Only modules Expo Go ships are used: Clerk's JavaScript client, the secure
 * store for the token cache, and `expo-auth-session` with `expo-web-browser`
 * for the GitHub or Google hand-off in the system browser.
 */
import { ClerkProvider, useAuth, useClerk, useSSO } from "@clerk/expo";
import { tokenCache } from "@clerk/expo/token-cache";
import { type ReactNode, useEffect, useRef } from "react";
import type { ClerkAuth } from "./clerk";
import { clerkPort, type StartHandOff } from "./clerk-port";
import { type ForgettingTokenCache, forgettingTokenCache } from "./clerk-token-cache";

/** The cache the provider keeps Clerk's device token in, made once per launch. */
export function clerkTokenCache(): ForgettingTokenCache {
  return forgettingTokenCache(tokenCache);
}

function ClerkBridge(props: { readonly auth: ClerkAuth }) {
  const clerk = useClerk();
  const { isLoaded } = useAuth();
  const { startSSOFlow } = useSSO();
  // The hand-off closes over Clerk's sign-in as of the last render, so the port always calls the newest.
  const handOff = useRef<StartHandOff>(startSSOFlow);
  handOff.current = startSSOFlow;
  useEffect(() => {
    if (!isLoaded) {
      return undefined;
    }
    return props.auth.attach(clerkPort(clerk, (params) => handOff.current(params)));
  }, [isLoaded, clerk, props.auth]);
  return null;
}

export function ClerkSignIn(props: {
  readonly publishableKey: string;
  readonly auth: ClerkAuth;
  readonly cache: ForgettingTokenCache;
  readonly children: ReactNode;
}) {
  return (
    <ClerkProvider publishableKey={props.publishableKey} tokenCache={props.cache}>
      <ClerkBridge auth={props.auth} />
      {props.children}
    </ClerkProvider>
  );
}
