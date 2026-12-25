/**
 * What every screen reaches: the build's configuration, sign-in, the request
 * wrapper, the local cache, and the platform's ports. Made once at launch in
 * `app/_layout.tsx`; a test passes its own.
 */
import type { NetworkSignal } from "@oncue/client";
import { createContext, type ReactNode, useContext, useSyncExternalStore } from "react";
import type { PhoneApi } from "./api/request";
import type { Auth, AuthState } from "./auth/auth";
import type { EventCache } from "./cache/cache";
import type { AppConfig } from "./config";

export type Services = {
  readonly config: AppConfig;
  readonly auth: Auth;
  /** The bearer request wrapper, with the raw routes (files, artifacts, uploads) beside the JSON ones. */
  readonly api: PhoneApi;
  readonly cache: EventCache;
  readonly network: NetworkSignal;
};

const ServicesContext = createContext<Services | null>(null);

export function ServicesProvider(props: {
  readonly value: Services;
  readonly children: ReactNode;
}) {
  return <ServicesContext.Provider value={props.value}>{props.children}</ServicesContext.Provider>;
}

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (services === null) {
    throw new Error("useServices needs a ServicesProvider above it");
  }
  return services;
}

export function useAuthState(auth: Auth): AuthState {
  return useSyncExternalStore(auth.subscribe, auth.state, auth.state);
}

/**
 * Whether the signed-in screens may be shown. "loading" counts, because
 * launch shows no screen while sign-in is being restored unless the phone was
 * last signed in (`app/_layout.tsx`).
 */
export function useSignedInScreens(auth: Auth): boolean {
  return useAuthState(auth) !== "signed_out";
}
