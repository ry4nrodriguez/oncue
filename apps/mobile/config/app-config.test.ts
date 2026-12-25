import { describe, expect, it } from "@jest/globals";
import {
  DICTATION_PLUGIN,
  LOCAL_BUNDLE_IDENTIFIER,
  localOrigin,
  parseDeployment,
  publishableKeyFromEnvFile,
  resolveAppConfig,
} from "./app-config.ts";

const EXAMPLE = {
  controlPlaneOrigin: "https://oncue.example.com",
  clerkPublishableKey: "pk_test_placeholder",
  bundleIdentifier: "com.example.oncue",
  appleTeamId: "ABCDE12345",
};

describe("dictation's permissions", () => {
  it("says in OnCue's own words why it wants the microphone and speech recognition", () => {
    for (const words of [
      DICTATION_PLUGIN.microphonePermission,
      DICTATION_PLUGIN.speechRecognitionPermission,
    ]) {
      expect(words).toMatch(/OnCue/);
      // The package's own sentences, which say nothing about where the audio goes.
      expect(words).not.toMatch(/^Allow \$\(PRODUCT_NAME\)/);
    }
    expect(DICTATION_PLUGIN.speechRecognitionPermission).toMatch(/Apple.*receives the audio/);
  });
});

describe("the app's configuration", () => {
  it("targets the slot's local stack with the stand-in when no deployment file exists", () => {
    expect(
      resolveAppConfig({ deployment: null, originOverride: undefined, appPort: 6273 }),
    ).toEqual({
      extra: { origin: "http://localhost:6273", signIn: "stand-in" },
      bundleIdentifier: LOCAL_BUNDLE_IDENTIFIER,
      appleTeamId: null,
    });
  });

  it("takes a deployment's origin and never offers the stand-in there", () => {
    const resolved = resolveAppConfig({
      deployment: parseDeployment(EXAMPLE),
      originOverride: undefined,
      appPort: 5173,
    });
    expect(resolved.extra).toEqual({
      origin: "https://oncue.example.com",
      signIn: "clerk",
      clerkPublishableKey: "pk_test_placeholder",
    });
    expect(resolved.bundleIdentifier).toBe("com.example.oncue");
    expect(resolved.appleTeamId).toBe("ABCDE12345");
  });

  it("refuses a local origin override beside a deployment file", () => {
    expect(() =>
      resolveAppConfig({
        deployment: parseDeployment(EXAMPLE),
        originOverride: "http://localhost:6274",
        appPort: 5173,
      }),
    ).toThrow("cannot be combined");
  });

  it("lets the override name another loopback port, and nothing else", () => {
    expect(localOrigin("http://localhost:6274", 6273)).toBe("http://localhost:6274");
    expect(localOrigin("http://127.0.0.1:6274/", 6273)).toBe("http://127.0.0.1:6274");
    expect(localOrigin("  ", 6273)).toBe("http://localhost:6273");
    expect(() => localOrigin("https://oncue.example.com", 6273)).toThrow(
      "localhost, 127.0.0.1, or a private network address",
    );
    expect(() => localOrigin("http://localhost:6274/api", 6273)).toThrow("origin alone");
    expect(() => localOrigin("not a url", 6273)).toThrow("not a URL");
  });

  it("lets the override name the Mac's private network address, for a phone on the same Wi-Fi", () => {
    expect(localOrigin("http://10.0.0.5:6373", 6373)).toBe("http://10.0.0.5:6373");
    expect(localOrigin("http://172.16.4.2:6373", 6373)).toBe("http://172.16.4.2:6373");
    expect(localOrigin("http://172.31.255.1:6373", 6373)).toBe("http://172.31.255.1:6373");
    expect(localOrigin("http://192.168.1.20:6373", 6373)).toBe("http://192.168.1.20:6373");
    for (const outside of [
      "http://172.15.0.1:6373",
      "http://172.32.0.1:6373",
      "http://192.169.1.20:6373",
      "http://8.8.8.8:6373",
      "http://oncue.local:6373",
    ]) {
      expect(() => localOrigin(outside, 6373)).toThrow("private network address");
    }
    expect(() => localOrigin("https://10.0.0.5:6373", 6373)).toThrow("http origin");
  });

  it("refuses a deployment file that is incomplete or not https", () => {
    expect(() => parseDeployment(null)).toThrow("one JSON object");
    expect(() => parseDeployment({ ...EXAMPLE, appleTeamId: "" })).toThrow('"appleTeamId"');
    expect(() =>
      parseDeployment({ ...EXAMPLE, controlPlaneOrigin: "http://oncue.example.com" }),
    ).toThrow("https origin");
  });

  it("keeps the stand-in for a local build unless Clerk is asked for, and never reads a key for it", () => {
    let reads = 0;
    const localClerkKey = () => {
      reads += 1;
      return "pk_test_bG9jYWwuZXhhbXBsZSQ";
    };
    for (const signInOverride of [undefined, "", "stand-in", " stand-in "]) {
      expect(
        resolveAppConfig({
          deployment: null,
          originOverride: undefined,
          appPort: 6273,
          signInOverride,
          localClerkKey,
        }).extra,
      ).toEqual({ origin: "http://localhost:6273", signIn: "stand-in" });
    }
    expect(reads).toBe(0);
  });

  it("tries Clerk against the local stack with ONCUE_MOBILE_SIGN_IN=clerk and a local key", () => {
    const resolved = resolveAppConfig({
      deployment: null,
      originOverride: "http://127.0.0.1:6274",
      appPort: 6273,
      signInOverride: "clerk",
      localClerkKey: () => " pk_test_bG9jYWwuZXhhbXBsZSQ ",
    });
    expect(resolved).toEqual({
      extra: {
        origin: "http://127.0.0.1:6274",
        signIn: "clerk",
        clerkPublishableKey: "pk_test_bG9jYWwuZXhhbXBsZSQ",
      },
      bundleIdentifier: LOCAL_BUNDLE_IDENTIFIER,
      appleTeamId: null,
    });
  });

  it("refuses a local Clerk build with no key, or a value that is not a publishable key, without repeating it", () => {
    const base = {
      deployment: null,
      originOverride: undefined,
      appPort: 6273,
      signInOverride: "clerk",
    };
    expect(() => resolveAppConfig(base)).toThrow("needs a Clerk publishable key");
    expect(() => resolveAppConfig({ ...base, localClerkKey: () => "  " })).toThrow(
      "needs a Clerk publishable key",
    );
    for (const wrong of ["sk_test_short", "whsec_x", "pk_test_", "pk_other_abc", "pk_test_a b"]) {
      let message = "";
      try {
        resolveAppConfig({ ...base, localClerkKey: () => wrong });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("is not one");
      expect(message).not.toContain(wrong);
    }
  });

  it("refuses an unknown sign-in, and the stand-in beside a deployment, where Clerk stays the only method", () => {
    expect(() =>
      resolveAppConfig({
        deployment: null,
        originOverride: undefined,
        appPort: 6273,
        signInOverride: "magic",
      }),
    ).toThrow('"stand-in" or "clerk"');
    const deployment = parseDeployment(EXAMPLE);
    expect(() =>
      resolveAppConfig({
        deployment,
        originOverride: undefined,
        appPort: 5173,
        signInOverride: "stand-in",
      }),
    ).toThrow("cannot be combined with deployment.json");
    const asked = resolveAppConfig({
      deployment,
      originOverride: undefined,
      appPort: 5173,
      signInOverride: "clerk",
      localClerkKey: () => "pk_test_bG9jYWwuZXhhbXBsZSQ",
    });
    // The deployment's own key, never the local one.
    expect(asked.extra).toEqual({
      origin: "https://oncue.example.com",
      signIn: "clerk",
      clerkPublishableKey: "pk_test_placeholder",
    });
  });

  it("reads the web app's publishable key from its local env file", () => {
    expect(publishableKeyFromEnvFile("VITE_CLERK_PUBLISHABLE_KEY=pk_test_abc\n")).toBe(
      "pk_test_abc",
    );
    expect(
      publishableKeyFromEnvFile(
        '# comment\nOTHER=1\r\nexport VITE_CLERK_PUBLISHABLE_KEY = "pk_test_q" \n',
      ),
    ).toBe("pk_test_q");
    expect(publishableKeyFromEnvFile("VITE_CLERK_PUBLISHABLE_KEY='pk_live_s'")).toBe("pk_live_s");
    expect(publishableKeyFromEnvFile("VITE_CLERK_PUBLISHABLE_KEY=\n")).toBeUndefined();
    expect(
      publishableKeyFromEnvFile("# VITE_CLERK_PUBLISHABLE_KEY=pk_test_x\nNOPE=1"),
    ).toBeUndefined();
  });
});
