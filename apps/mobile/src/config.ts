import Constants from "expo-constants";
import type { OncueExtra } from "../config/app-config.ts";

/** What this build talks to, as `app.config.ts` decided it. */
export type AppConfig = OncueExtra;

/** Reads `expo.extra.oncue`; `null` when the build carries none or a malformed one. */
export function parseAppConfig(extra: unknown): AppConfig | null {
  if (typeof extra !== "object" || extra === null) {
    return null;
  }
  const oncue = (extra as Record<string, unknown>).oncue;
  if (typeof oncue !== "object" || oncue === null) {
    return null;
  }
  const record = oncue as Record<string, unknown>;
  const origin = record.origin;
  const signIn = record.signIn;
  if (typeof origin !== "string" || (signIn !== "stand-in" && signIn !== "clerk")) {
    return null;
  }
  const key = record.clerkPublishableKey;
  if (typeof key === "string" && key !== "") {
    return { origin, signIn, clerkPublishableKey: key };
  }
  // Clerk cannot start without its key, and the stand-in is never its fallback.
  return signIn === "clerk" ? null : { origin, signIn };
}

export function readAppConfig(): AppConfig | null {
  return parseAppConfig(Constants.expoConfig?.extra);
}
