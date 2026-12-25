/**
 * What the app is built against, decided when Expo reads `app.config.ts`.
 * Tracked files describe the local stack only: with no `deployment.json` the
 * app targets the local stack on the slot's app port and signs in with the
 * dev server's stand-in. A deployment file names a real origin, and the
 * stand-in, whose route exists only on a local stack, is then never offered.
 * `ONCUE_MOBILE_SIGN_IN=clerk` tries Clerk's sign-in against a local stack
 * before any deploy, with the publishable key the web app's own local file
 * holds, or one given in `ONCUE_MOBILE_CLERK_PUBLISHABLE_KEY`.
 */

/** A deployment's public values, from the gitignored `apps/mobile/deployment.json`. */
export type Deployment = {
  readonly controlPlaneOrigin: string;
  readonly clerkPublishableKey: string;
  readonly bundleIdentifier: string;
  readonly appleTeamId: string;
};

export type SignInMethod = "stand-in" | "clerk";

/** What the running app reads from `expo.extra.oncue`. */
export type OncueExtra = {
  readonly origin: string;
  readonly signIn: SignInMethod;
  /** Public by construction; absent on the local stack, which needs no Clerk application. */
  readonly clerkPublishableKey?: string;
};

export type ResolvedConfig = {
  readonly extra: OncueExtra;
  readonly bundleIdentifier: string;
  readonly appleTeamId: string | null;
};

/** The local build's identifier: a neutral placeholder, never a deployment's. */
export const LOCAL_BUNDLE_IDENTIFIER = "dev.oncue.local";

/**
 * Dictation's config plugin: what iOS says when it asks for the microphone
 * and for speech recognition, and the Android recognizer the app may see.
 */
export const DICTATION_PLUGIN = {
  microphonePermission:
    "OnCue listens while you dictate a message and turns it into text. It doesn't save a recording.",
  speechRecognitionPermission:
    "If this iPhone can't turn speech into text by itself, OnCue uses Apple's speech service, which receives the audio. OnCue's servers get only the text you send.",
  androidSpeechServicePackages: ["com.google.android.googlequicksearchbox"],
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * A private IPv4 address (10/8, 172.16/12, 192.168/16): the Mac's address on
 * the home network, which a real phone in Expo Go reaches and `localhost`
 * cannot. Never a public host, so the stand-in still reaches only a local stack.
 */
function isPrivateNetworkHost(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
    return false;
  }
  const [a, b] = parts.map(Number) as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function requiredString(record: Record<string, unknown>, key: keyof Deployment): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`deployment.json: "${key}" must be a non-empty string`);
  }
  return value.trim();
}

/** An origin with nothing after it: `scheme://host[:port]`. */
function bareOrigin(value: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} is not a URL`);
  }
  if (url.origin !== value.replace(/\/$/, "")) {
    throw new Error(`${what} must be an origin alone, with no path, query, or credentials`);
  }
  return url;
}

export function parseDeployment(raw: unknown): Deployment {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("deployment.json must hold one JSON object");
  }
  const record = raw as Record<string, unknown>;
  const deployment: Deployment = {
    controlPlaneOrigin: requiredString(record, "controlPlaneOrigin"),
    clerkPublishableKey: requiredString(record, "clerkPublishableKey"),
    bundleIdentifier: requiredString(record, "bundleIdentifier"),
    appleTeamId: requiredString(record, "appleTeamId"),
  };
  const origin = bareOrigin(deployment.controlPlaneOrigin, 'deployment.json: "controlPlaneOrigin"');
  if (origin.protocol !== "https:") {
    throw new Error('deployment.json: "controlPlaneOrigin" must be an https origin');
  }
  return { ...deployment, controlPlaneOrigin: origin.origin };
}

/**
 * The local stack's origin: the slot's app port, or `override` when it names
 * another loopback port, such as the network-interrupting proxy's, or the
 * Mac's private network address for a phone on the same Wi-Fi.
 */
export function localOrigin(override: string | undefined, appPort: number): string {
  if (override === undefined || override.trim() === "") {
    return `http://localhost:${appPort}`;
  }
  const url = bareOrigin(override.trim(), "ONCUE_MOBILE_ORIGIN");
  if (
    url.protocol !== "http:" ||
    !(LOOPBACK_HOSTS.has(url.hostname) || isPrivateNetworkHost(url.hostname))
  ) {
    throw new Error(
      "ONCUE_MOBILE_ORIGIN must be an http origin on localhost, 127.0.0.1, or a private network address: it points the stand-in at a local stack, never a deployment",
    );
  }
  return url.origin;
}

/** A Clerk publishable key's shape: `pk_test_` or `pk_live_` and the encoded Frontend API host. */
const PUBLISHABLE_KEY = /^pk_(test|live)_[A-Za-z0-9+/=_-]+$/;

/**
 * `VITE_CLERK_PUBLISHABLE_KEY` from the web app's gitignored `.env.local`,
 * the same key the browser uses; `undefined` when the file names none.
 */
export function publishableKeyFromEnvFile(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?VITE_CLERK_PUBLISHABLE_KEY\s*=\s*(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const value = (match[1] ?? "")
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2")
      .trim();
    return value === "" ? undefined : value;
  }
  return undefined;
}

/** The sign-in a local build asked for in `ONCUE_MOBILE_SIGN_IN`; unset is the stand-in. */
function localSignIn(value: string | undefined): SignInMethod {
  const asked = value?.trim() ?? "";
  if (asked === "" || asked === "stand-in") {
    return "stand-in";
  }
  if (asked === "clerk") {
    return "clerk";
  }
  throw new Error('ONCUE_MOBILE_SIGN_IN must be "stand-in" or "clerk"');
}

export function resolveAppConfig(input: {
  readonly deployment: Deployment | null;
  readonly originOverride: string | undefined;
  readonly appPort: number;
  /** `ONCUE_MOBILE_SIGN_IN`: unset or `stand-in`, or `clerk` to try Clerk against the local stack. */
  readonly signInOverride?: string | undefined;
  /** The publishable key for a local Clerk build; read only when one is asked for. */
  readonly localClerkKey?: () => string | undefined;
}): ResolvedConfig {
  const { deployment, originOverride, appPort } = input;
  if (deployment !== null) {
    if (originOverride !== undefined && originOverride.trim() !== "") {
      throw new Error(
        "ONCUE_MOBILE_ORIGIN is for the local stack and cannot be combined with deployment.json",
      );
    }
    const asked = input.signInOverride?.trim() ?? "";
    if (asked !== "" && localSignIn(asked) !== "clerk") {
      throw new Error(
        "ONCUE_MOBILE_SIGN_IN=stand-in reaches only a local stack and cannot be combined with deployment.json",
      );
    }
    return {
      extra: {
        origin: deployment.controlPlaneOrigin,
        signIn: "clerk",
        clerkPublishableKey: deployment.clerkPublishableKey,
      },
      bundleIdentifier: deployment.bundleIdentifier,
      appleTeamId: deployment.appleTeamId,
    };
  }
  const origin = localOrigin(originOverride, appPort);
  if (localSignIn(input.signInOverride) === "stand-in") {
    return {
      extra: { origin, signIn: "stand-in" },
      bundleIdentifier: LOCAL_BUNDLE_IDENTIFIER,
      appleTeamId: null,
    };
  }
  const key = input.localClerkKey?.()?.trim();
  if (key === undefined || key === "") {
    throw new Error(
      "ONCUE_MOBILE_SIGN_IN=clerk needs a Clerk publishable key: VITE_CLERK_PUBLISHABLE_KEY in apps/web/.env.local, or ONCUE_MOBILE_CLERK_PUBLISHABLE_KEY",
    );
  }
  if (!PUBLISHABLE_KEY.test(key)) {
    // The value is never repeated: a wrong paste may be some other credential.
    throw new Error("the Clerk publishable key for ONCUE_MOBILE_SIGN_IN=clerk is not one");
  }
  return {
    extra: { origin, signIn: "clerk", clerkPublishableKey: key },
    bundleIdentifier: LOCAL_BUNDLE_IDENTIFIER,
    appleTeamId: null,
  };
}
