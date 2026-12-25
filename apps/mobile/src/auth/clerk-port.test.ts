import { describe, expect, it } from "@jest/globals";
import { type ClerkObject, clerkPort, type HandOffResult } from "./clerk-port";

function clerkObject(
  input: {
    isSignedIn?: boolean;
    token?: string | null;
    imageUrl?: string;
    noSession?: boolean;
  } = {},
) {
  const calls = { getToken: [] as unknown[], signOut: 0, listeners: [] as Array<() => void> };
  const clerk: ClerkObject = {
    isSignedIn: input.isSignedIn ?? true,
    session:
      input.noSession === true
        ? null
        : {
            getToken: async (options) => {
              calls.getToken.push(options);
              return input.token === undefined ? "tok_1" : input.token;
            },
          },
    user: input.imageUrl === undefined ? null : { imageUrl: input.imageUrl },
    signOut: async () => {
      calls.signOut += 1;
    },
    addListener: (listener) => {
      calls.listeners.push(listener);
      return () => undefined;
    },
  };
  return { clerk, calls };
}

describe("the port onto Clerk's loaded objects", () => {
  it("asks the session for its cached token, or a fresh one when told", async () => {
    const { clerk, calls } = clerkObject();
    const port = clerkPort(clerk, async () => {
      throw new Error("unused");
    });
    expect(port.signedIn()).toBe(true);
    expect(await port.getToken(false)).toBe("tok_1");
    expect(await port.getToken(true)).toBe("tok_1");
    expect(calls.getToken).toEqual([undefined, { skipCache: true }]);
  });

  it("gives no token with no session, or an empty one", async () => {
    const none = clerkPort(clerkObject({ noSession: true }).clerk, async () => {
      throw new Error("unused");
    });
    expect(await none.getToken(false)).toBeNull();
    const empty = clerkPort(clerkObject({ token: "" }).clerk, async () => {
      throw new Error("unused");
    });
    expect(await empty.getToken(true)).toBeNull();
  });

  it("starts the provider's OAuth strategy and makes the created session active", async () => {
    const started: unknown[] = [];
    const activated: unknown[] = [];
    const port = clerkPort(clerkObject().clerk, async (params) => {
      started.push(params);
      return {
        createdSessionId: "sess_1",
        setActive: async (active) => {
          activated.push(active);
        },
        authSessionResult: { type: "success" },
      } satisfies HandOffResult;
    });
    expect(await port.handOff("github")).toBe("signed_in");
    expect(await port.handOff("google")).toBe("signed_in");
    expect(started).toEqual([{ strategy: "oauth_github" }, { strategy: "oauth_google" }]);
    expect(activated).toEqual([{ session: "sess_1" }, { session: "sess_1" }]);
  });

  it("tells a browser the person closed from a sign-in that did not finish", async () => {
    const answer = (type: string | null): HandOffResult => ({
      createdSessionId: null,
      authSessionResult: type === null ? null : { type },
    });
    for (const [type, outcome] of [
      ["cancel", "cancelled"],
      ["dismiss", "cancelled"],
      ["success", "incomplete"],
      ["locked", "incomplete"],
      [null, "incomplete"],
    ] as const) {
      const port = clerkPort(clerkObject().clerk, async () => answer(type));
      expect(await port.handOff("github")).toBe(outcome);
    }
  });

  it("signs out of Clerk, hears its changes, and reads the user's picture", async () => {
    const { clerk, calls } = clerkObject({ imageUrl: "https://img.clerk.com/me" });
    const port = clerkPort(clerk, async () => {
      throw new Error("unused");
    });
    await port.signOut();
    expect(calls.signOut).toBe(1);
    let heard = 0;
    port.subscribe(() => {
      heard += 1;
    });
    calls.listeners[0]?.();
    expect(heard).toBe(1);
    expect(port.imageUrl()).toBe("https://img.clerk.com/me");
    expect(clerkPort(clerkObject().clerk, async () => answerNever()).imageUrl()).toBeNull();
  });
});

function answerNever(): HandOffResult {
  throw new Error("unused");
}
