import { Redirect, useRouter } from "expo-router";
import { useEffect } from "react";
import { SessionsScreen } from "../src/screens/SessionsScreen";
import { useServices, useSignedInScreens } from "../src/services";

/** Once per launch: the app opens on "What would you like to build?", with the list behind it. */
let openedNewSession = false;

/**
 * Home: the session list. It stays out of the root stack's guarded screens,
 * because the stack falls back to it whenever a guarded screen goes away;
 * signed out, it sends the person to sign-in. Signed in, the first time it
 * is drawn after a launch it opens the new-session screen over itself, so
 * the app starts where a session is started and Back returns to the list.
 */
export default function Home() {
  const { auth } = useServices();
  const signedIn = useSignedInScreens(auth);
  const router = useRouter();
  useEffect(() => {
    if (signedIn && !openedNewSession) {
      openedNewSession = true;
      router.push({ pathname: "/new", params: { launch: "1" } });
    }
  }, [signedIn, router]);
  if (!signedIn) {
    return <Redirect href="/sign-in" />;
  }
  return <SessionsScreen />;
}

/** For tests: launch again. */
export function resetLaunchForTests(): void {
  openedNewSession = false;
}
