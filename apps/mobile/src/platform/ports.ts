/**
 * The phone's implementations of the client package's ports. This is the one
 * module that reaches React Native's and Expo's globals on the package's
 * behalf, as `apps/web/src/lib/platform.ts` does for the browser.
 */
import {
  type ClientSocket,
  type ForegroundSignal,
  KEEPALIVE_INTERVAL_MS,
  KEEPALIVE_TIMEOUT_MS,
  type NetworkSignal,
  type SocketFactory,
  type Timers,
  type WorkspaceSocketPlatform,
} from "@oncue/client";
import { addNetworkStateListener, getNetworkStateAsync, type NetworkState } from "expo-network";
import * as SecureStore from "expo-secure-store";
import { AppState, type AppStateStatus } from "react-native";
import type { HttpFetch } from "../api/request";
import type { Auth, TokenStore } from "../auth/auth";
import type { AppConfig } from "../config";

export const phoneTimers: Timers = {
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout> | undefined),
};

/** Offline only when the platform says it has no connection at all; anything less sure is online. */
export function offlineFrom(state: Pick<NetworkState, "isConnected">): boolean {
  return state.isConnected === false;
}

/**
 * `expo-network`'s word on the connection. The first answer arrives a moment
 * after launch, and until then the phone counts as online, so a socket is
 * tried rather than held back on a guess.
 */
export function createPhoneNetwork(): NetworkSignal {
  let offline = false;
  void getNetworkStateAsync().then(
    (state) => {
      offline = offlineFrom(state);
    },
    () => undefined,
  );
  return {
    isOffline: () => offline,
    subscribe: (onOnline, onOffline) => {
      const subscription = addNetworkStateListener((state) => {
        const next = offlineFrom(state);
        offline = next;
        if (next) {
          onOffline();
        } else {
          onOnline();
        }
      });
      return () => subscription.remove();
    },
  };
}

/**
 * React Native's `AppState`. Only `background` counts as away: `inactive` is
 * a passing state (the app switcher, a system sheet) in which the socket lives.
 */
export const phoneForeground: ForegroundSignal = {
  isBackground: () => AppState.currentState === "background",
  subscribe: (onForeground, onBackground) => {
    const subscription = AppState.addEventListener("change", (state: AppStateStatus) => {
      if (state === "active") {
        onForeground();
      } else if (state === "background") {
        onBackground();
      }
    });
    return () => subscription.remove();
  },
};

/**
 * React Native's WebSocket, with the sign-in header on its handshake. React
 * Native also puts the URL's own origin in `Origin`, which the Worker accepts
 * beside a bearer on an upgrade only (record 05).
 */
export function phoneSocket(url: string, headers?: Readonly<Record<string, string>>): ClientSocket {
  const socket = new WebSocket(
    url,
    undefined,
    headers === undefined ? undefined : { headers: { ...headers } },
  );
  // React Native types a message event's `data` as optional, which the port's
  // structural type cannot express; the socket is otherwise the port's shape.
  return socket as unknown as ClientSocket;
}

/** The session list's socket as the phone opens it: the bearer the session socket sends, and its keepalive. */
export function workspaceSocketPlatform(
  services: {
    readonly config: Pick<AppConfig, "origin">;
    readonly auth: Pick<Auth, "token" | "refresh">;
    readonly network: NetworkSignal;
  },
  timers: Timers,
  createSocket: SocketFactory,
): WorkspaceSocketPlatform {
  const { config, auth, network } = services;
  return {
    createSocket,
    origin: config.origin,
    timers,
    network,
    keepalive: { intervalMs: KEEPALIVE_INTERVAL_MS, timeoutMs: KEEPALIVE_TIMEOUT_MS },
    credentials: {
      headers: async () => {
        const token = await auth.token();
        if (token === null) {
          throw new Error("signed out");
        }
        return { Authorization: `Bearer ${token}` };
      },
      refresh: () => auth.refresh(),
    },
  };
}

/** The platform's secure store, for the sign-in token alone. */
export const secureTokenStore: TokenStore = {
  getItemAsync: (key) => SecureStore.getItemAsync(key),
  setItemAsync: (key, value) => SecureStore.setItemAsync(key, value),
  deleteItemAsync: (key) => SecureStore.deleteItemAsync(key),
};

/** React Native's `fetch`, called with exactly what the request wrapper sets. */
export const phoneFetch: HttpFetch = (url, init) =>
  fetch(url, { ...init, headers: { ...init.headers } });
