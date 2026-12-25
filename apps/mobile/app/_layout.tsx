import { StatusBar } from "expo-status-bar";
import { type ReactNode, useEffect, useState } from "react";
import { createApi } from "../src/api/request";
import type { Auth } from "../src/auth/auth";
import { type ClerkAuth, createClerkAuth } from "../src/auth/clerk";
import type { ForgettingTokenCache } from "../src/auth/clerk-token-cache";
import { loadClerkSignIn } from "../src/auth/load-clerk";
import { rememberSignIn } from "../src/auth/remember";
import { createStandInAuth } from "../src/auth/stand-in";
import { openEventCache } from "../src/cache/open";
import { EmptyState, Screen } from "../src/components/common";
import { type AppConfig, readAppConfig } from "../src/config";
import { Routes } from "../src/navigation/Routes";
import { createPhoneNetwork, phoneFetch, secureTokenStore } from "../src/platform/ports";
import { forgetUnsent } from "../src/screens/new-session/unsent";
import { type Services, ServicesProvider } from "../src/services";

/** Clerk's provider and its token cache, loaded only by a Clerk build. */
type ClerkRoot = {
  readonly Provider: typeof import("../src/auth/ClerkSignIn").ClerkSignIn;
  readonly cache: ForgettingTokenCache;
};

type SignIn =
  | { readonly kind: "stand-in"; readonly auth: Auth }
  | {
      readonly kind: "clerk";
      readonly auth: ClerkAuth;
      readonly publishableKey: string;
      readonly root: Promise<ClerkRoot>;
    };

/**
 * The build's sign-in, made once per launch before anything renders; `null`
 * for a Clerk build with no publishable key, which `parseAppConfig` refuses.
 */
function makeSignIn(config: AppConfig): SignIn | null {
  if (config.signIn === "stand-in") {
    return {
      kind: "stand-in",
      auth: createStandInAuth({
        origin: config.origin,
        fetch: phoneFetchToken,
        store: secureTokenStore,
      }),
    };
  }
  const publishableKey = config.clerkPublishableKey;
  if (publishableKey === undefined) {
    return null;
  }
  let cache: ForgettingTokenCache | null = null;
  const auth = createClerkAuth({
    providers: ["github", "google"],
    forgetDevice: async () => {
      await cache?.forgetAll();
    },
  });
  const root = loadClerkSignIn().then((module) => {
    cache = module.clerkTokenCache();
    return { Provider: module.ClerkSignIn, cache };
  });
  return { kind: "clerk", auth, publishableKey, root };
}

/**
 * Made once per launch: the cache opened and sign-in restored. A phone last
 * signed in does not wait for the restore, so its saved list shows at once.
 */
async function boot(config: AppConfig, auth: Auth): Promise<Services> {
  const restored = auth.restore();
  const cache = await openEventCache();
  rememberSignIn(auth, cache, forgetUnsent);
  if (!(await cache.wasSignedIn().catch(() => false))) {
    await restored;
  }
  return {
    config,
    auth,
    api: createApi({ origin: config.origin, fetch: phoneFetch, auth }),
    cache,
    network: createPhoneNetwork(),
  };
}

function phoneFetchToken(
  url: string,
  init: { readonly method: "GET"; readonly credentials: "omit" },
) {
  return fetch(url, { ...init });
}

export default function RootLayout() {
  const [config] = useState(readAppConfig);
  const [signIn] = useState(() => (config === null ? null : makeSignIn(config)));
  const [clerkRoot, setClerkRoot] = useState<ClerkRoot | null>(null);
  const [services, setServices] = useState<Services | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (config === null || signIn === null) {
      return;
    }
    // A Clerk build's restore waits for the provider below, which renders once its module loads.
    if (signIn.kind === "clerk") {
      void signIn.root.then(setClerkRoot, () => setFailed("Sign-in could not be loaded."));
    }
    void boot(config, signIn.auth).then(setServices, () =>
      setFailed("The phone's storage could not be opened."),
    );
  }, [config, signIn]);
  // Clerk's provider goes around the screens, so they wait for its module: added later, it would mount them anew.
  const rooted = signIn?.kind !== "clerk" || clerkRoot !== null;
  const content = (
    <>
      <StatusBar style="auto" />
      {services !== null && rooted ? (
        <ServicesProvider value={services}>
          <Routes services={services} />
        </ServicesProvider>
      ) : (
        <Screen>
          <EmptyState
            title={signIn === null || failed !== null ? "OnCue can't start" : "Starting OnCue"}
            sentence={
              signIn === null
                ? "This build carries no configuration. Rebuild it from app.config.ts."
                : (failed ?? "Opening what this phone saved.")
            }
          />
        </Screen>
      )}
    </>
  );
  return withClerk(signIn, clerkRoot, content);
}

function withClerk(signIn: SignIn | null, root: ClerkRoot | null, content: ReactNode) {
  if (signIn?.kind !== "clerk" || root === null) {
    return content;
  }
  return (
    <root.Provider publishableKey={signIn.publishableKey} auth={signIn.auth} cache={root.cache}>
      {content}
    </root.Provider>
  );
}
