import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfigContext, ExpoConfig } from "expo/config";
import { slotPorts } from "../../scripts/dev-ports.mjs";
import {
  type Deployment,
  DICTATION_PLUGIN,
  parseDeployment,
  publishableKeyFromEnvFile,
  resolveAppConfig,
} from "./config/app-config.ts";

/** The gitignored deployment file; absent on a clone, which builds for the local stack. */
function readDeployment(): Deployment | null {
  const path = join(__dirname, "deployment.json");
  if (!existsSync(path)) {
    return null;
  }
  return parseDeployment(JSON.parse(readFileSync(path, "utf8")));
}

/**
 * The publishable key for Clerk against a local stack: the environment's, or
 * the web app's own from its gitignored `.env.local`. Read only when asked for.
 */
function localClerkKey(): string | undefined {
  const given = process.env.ONCUE_MOBILE_CLERK_PUBLISHABLE_KEY?.trim();
  if (given !== undefined && given !== "") {
    return given;
  }
  const path = join(__dirname, "..", "web", ".env.local");
  return existsSync(path) ? publishableKeyFromEnvFile(readFileSync(path, "utf8")) : undefined;
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const resolved = resolveAppConfig({
    deployment: readDeployment(),
    originOverride: process.env.ONCUE_MOBILE_ORIGIN,
    appPort: slotPorts(process.env).app,
    signInOverride: process.env.ONCUE_MOBILE_SIGN_IN,
    localClerkKey,
  });
  return {
    ...config,
    name: "OnCue",
    slug: "oncue",
    scheme: "oncue",
    version: "0.0.0",
    orientation: "portrait",
    userInterfaceStyle: "automatic",
    // The in-app mark (`OnCueMark`) at 1024 points, opaque because iOS refuses an icon with alpha.
    icon: "./assets/icon.png",
    ios: {
      bundleIdentifier: resolved.bundleIdentifier,
      ...(resolved.appleTeamId === null ? {} : { appleTeamId: resolved.appleTeamId }),
    },
    android: { package: resolved.bundleIdentifier },
    plugins: [
      "expo-router",
      "expo-secure-store",
      "expo-sqlite",
      ["expo-speech-recognition", DICTATION_PLUGIN],
    ],
    extra: { ...config.extra, oncue: resolved.extra },
  };
};
