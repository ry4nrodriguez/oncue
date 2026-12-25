import { describe, expect, it } from "@jest/globals";
import type { SignInProvider } from "./auth";
import { type ClerkPort, createClerkAuth, type HandOffOutcome, type Timers } from "./clerk";

/** A Clerk that answers as told: a session or none, tokens in order, and hand-offs. */
function fakeClerk(
  input: {
    signedIn?: boolean;
    tokens?: Array<string | null | "throw">;
    handOff?: HandOffOutcome | "throw";
    signOutThrows?: boolean;
    imageUrl?: string | null;
  } = {},
) {
  let signedIn = input.signedIn ?? false;
  let imageUrl = input.imageUrl ?? null;
  const tokens = [...(input.tokens ?? [])];
  const listeners = new Set<() => void>();
  const calls = {
    getToken: [] as boolean[],
    handOff: [] as SignInProvider[],
    signOut: 0,
  };
  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  const port: ClerkPort = {
    signedIn: () => signedIn,
    async getToken(fresh) {
      calls.getToken.push(fresh);
      const next = tokens.shift() ?? null;
      if (next === "throw") {
        throw new Error("network down");
      }
      return signedIn ? next : null;
    },
    async handOff(provider) {
      calls.handOff.push(provider);
      const outcome = input.handOff ?? "signed_in";
      if (outcome === "throw") {
        throw new Error("browser failed");
      }
      if (outcome === "signed_in") {
        signedIn = true;
        emit();
      }
      return outcome;
    },
    async signOut() {
      calls.signOut += 1;
      if (input.signOutThrows === true) {
        throw new Error("unreachable");
      }
      signedIn = false;
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    imageUrl: () => imageUrl,
  };
  return {
    port,
    calls,
    listeners,
    /** Clerk's own change, such as the session ending elsewhere or the user's picture changing. */
    change(next: { signedIn?: boolean; imageUrl?: string | null }) {
      if (next.signedIn !== undefined) {
        signedIn = next.signedIn;
      }
      if (next.imageUrl !== undefined) {
        imageUrl = next.imageUrl;
      }
      emit();
    },
  };
}

/** Timers the test fires by hand. */
function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 0;
  const timers: Timers = {
    setTimeout: (run) => {
      next += 1;
      pending.set(next, run);
      return next;
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    pending,
    fireAll() {
      for (const [id, run] of [...pending]) {
        pending.delete(id);
        run();
      }
    },
  };
}

function device() {
  const forgotten = { count: 0 };
  return {
    forgotten,
    forgetDevice: async () => {
      forgotten.count += 1;
    },
  };
}

describe("sign-in through Clerk", () => {
  it("loads, then restores a session Clerk already holds", async () => {
    const clerk = fakeClerk({ signedIn: true, tokens: ["tok_1"] });
    const auth = createClerkAuth({ ...device(), timers: manualTimers().timers });
    expect(auth.state()).toBe("loading");
    expect(auth.available).toBe(true);
    const restored = auth.restore();
    auth.attach(clerk.port);
    await restored;
    expect(auth.state()).toBe("signed_in");
    expect(await auth.token()).toBe("tok_1");
    expect(clerk.calls.getToken).toEqual([false]);
  });

  it("restores to signed out when Clerk holds no session, and gives no token", async () => {
    const clerk = fakeClerk();
    const auth = createClerkAuth(device());
    auth.attach(clerk.port);
    await auth.restore();
    expect(auth.state()).toBe("signed_out");
    expect(await auth.token()).toBeNull();
    expect(clerk.calls.getToken).toEqual([]);
  });

  it("stops waiting for a Clerk that does not load, and follows it once it does", async () => {
    const clock = manualTimers();
    const auth = createClerkAuth({ ...device(), timers: clock.timers, loadBoundMs: 1000 });
    const restored = auth.restore();
    clock.fireAll();
    await restored;
    expect(auth.state()).toBe("signed_out");
    expect(await auth.signIn("github")).toBe(false);
    let changes = 0;
    auth.subscribe(() => {
      changes += 1;
    });
    auth.attach(fakeClerk({ signedIn: true }).port);
    expect(auth.state()).toBe("signed_in");
    expect(changes).toBe(1);
  });

  it("signs in through the browser hand-off with the provider asked for, GitHub by default", async () => {
    const clerk = fakeClerk({ tokens: ["tok_gh"] });
    const auth = createClerkAuth({ ...device(), providers: ["github", "google"] });
    auth.attach(clerk.port);
    await auth.restore();
    expect(auth.providers).toEqual(["github", "google"]);
    let changes = 0;
    auth.subscribe(() => {
      changes += 1;
    });
    expect(await auth.signIn()).toBe(true);
    expect(clerk.calls.handOff).toEqual(["github"]);
    expect(auth.state()).toBe("signed_in");
    expect(changes).toBe(1);
    expect(await auth.token()).toBe("tok_gh");

    const other = fakeClerk();
    const second = createClerkAuth({ ...device(), providers: ["github", "google"] });
    second.attach(other.port);
    expect(await second.signIn("google")).toBe(true);
    expect(other.calls.handOff).toEqual(["google"]);
  });

  it("reports a hand-off the person backed out of, or that failed, as not signed in", async () => {
    for (const handOff of ["cancelled", "incomplete", "throw"] as const) {
      const auth = createClerkAuth(device());
      auth.attach(fakeClerk({ handOff }).port);
      await auth.restore();
      expect(await auth.signIn("github")).toBe(false);
      expect(auth.state()).toBe("signed_out");
    }
  });

  it("gets a fresh token once on refresh, and several refusals at once share it", async () => {
    const clerk = fakeClerk({ signedIn: true, tokens: ["tok_new"] });
    const auth = createClerkAuth(device());
    auth.attach(clerk.port);
    await auth.restore();
    const [a, b] = await Promise.all([auth.refresh(), auth.refresh()]);
    expect([a, b]).toEqual([true, true]);
    expect(clerk.calls.getToken).toEqual([true]);
    expect(auth.state()).toBe("signed_in");
  });

  it("signs out, forgetting the device, when a refresh is refused or cannot be had", async () => {
    for (const answer of [null, "throw"] as const) {
      const clerk = fakeClerk({ signedIn: true, tokens: [answer] });
      const phone = device();
      const auth = createClerkAuth(phone);
      auth.attach(clerk.port);
      await auth.restore();
      let changes = 0;
      auth.subscribe(() => {
        changes += 1;
      });
      expect(await auth.refresh()).toBe(false);
      expect(auth.state()).toBe("signed_out");
      expect(await auth.token()).toBeNull();
      expect(clerk.calls.signOut).toBe(1);
      expect(phone.forgotten.count).toBe(1);
      expect(changes).toBe(1);
    }
  });

  it("holds a token and a refresh asked for while Clerk loads until it has", async () => {
    const clerk = fakeClerk({ signedIn: true, tokens: ["tok_1", "tok_2"] });
    const auth = createClerkAuth({ ...device(), timers: manualTimers().timers });
    void auth.restore();
    const token = auth.token();
    const refreshed = auth.refresh();
    expect(auth.state()).toBe("loading");
    auth.attach(clerk.port);
    expect(await token).toBe("tok_1");
    expect(await refreshed).toBe(true);
    expect(auth.state()).toBe("signed_in");
  });

  it("answers them with nothing, and signs nothing out, when Clerk never loads", async () => {
    const clock = manualTimers();
    const phone = device();
    const auth = createClerkAuth({ ...phone, timers: clock.timers });
    void auth.restore();
    const token = auth.token();
    const refreshed = auth.refresh();
    clock.fireAll();
    expect(await token).toBeNull();
    expect(await refreshed).toBe(false);
    expect(phone.forgotten.count).toBe(0);
  });

  it("tells a sign-out Clerk confirms from not having heard from Clerk, and says when that changes", async () => {
    const clock = manualTimers();
    const auth = createClerkAuth({ ...device(), timers: clock.timers });
    expect(auth.unconfirmed?.()).toBe(false);
    void auth.restore();
    clock.fireAll();
    expect([auth.state(), auth.unconfirmed?.()]).toEqual(["signed_out", true]);
    let changes = 0;
    auth.subscribe(() => {
      changes += 1;
    });
    const detach = auth.attach(fakeClerk().port);
    expect([auth.state(), auth.unconfirmed?.()]).toEqual(["signed_out", false]);
    expect(changes).toBe(1);
    detach();
    expect(auth.unconfirmed?.()).toBe(true);
    await auth.signOut();
    expect(auth.unconfirmed?.()).toBe(false);
  });

  it("signs out at once while Clerk is loading, and ends its session when it loads", async () => {
    const clerk = fakeClerk({ signedIn: true, tokens: ["tok_1"] });
    const phone = device();
    const auth = createClerkAuth({ ...phone, timers: manualTimers().timers });
    void auth.restore();
    await auth.signOut();
    expect(auth.state()).toBe("signed_out");
    expect(await auth.token()).toBeNull();
    auth.attach(clerk.port);
    expect(auth.state()).toBe("signed_out");
    await Promise.resolve();
    expect(clerk.calls.signOut).toBe(1);
    await Promise.resolve();
    // Clerk may have saved its device token again while it loaded.
    expect(phone.forgotten.count).toBe(2);
    expect(await auth.signIn("github")).toBe(true);
    expect(clerk.calls.signOut).toBe(1);
  });

  it("refuses a refresh while signed out without asking Clerk", async () => {
    const clerk = fakeClerk();
    const auth = createClerkAuth(device());
    auth.attach(clerk.port);
    expect(await auth.refresh()).toBe(false);
    expect(clerk.calls.getToken).toEqual([]);
  });

  it("gives no token when Clerk cannot produce one, without signing out", async () => {
    const clerk = fakeClerk({ signedIn: true, tokens: ["throw"] });
    const auth = createClerkAuth(device());
    auth.attach(clerk.port);
    expect(await auth.token()).toBeNull();
    expect(auth.state()).toBe("signed_in");
  });

  it("signs out of Clerk and deletes the device's token cache", async () => {
    const clerk = fakeClerk({ signedIn: true });
    const phone = device();
    const auth = createClerkAuth(phone);
    auth.attach(clerk.port);
    await auth.signOut();
    expect(clerk.calls.signOut).toBe(1);
    expect(phone.forgotten.count).toBe(1);
    expect(auth.state()).toBe("signed_out");
  });

  it("stays signed out when Clerk cannot be reached to sign out, and clears that session before the next sign-in", async () => {
    const clerk = fakeClerk({ signedIn: true, tokens: ["tok_old"], signOutThrows: true });
    const phone = device();
    const auth = createClerkAuth(phone);
    auth.attach(clerk.port);
    await auth.signOut();
    expect(phone.forgotten.count).toBe(1);
    expect(auth.state()).toBe("signed_out");
    // Clerk still holds the session in memory, and a change it makes does not revive it.
    clerk.change({ imageUrl: "https://img.clerk.com/a" });
    expect(auth.state()).toBe("signed_out");
    expect(await auth.token()).toBeNull();
    expect(clerk.calls.getToken).toEqual([]);

    expect(await auth.signIn("github")).toBe(true);
    expect(clerk.calls.signOut).toBe(2);
    expect(auth.state()).toBe("signed_in");
  });

  it("follows Clerk when the session ends elsewhere", async () => {
    const clerk = fakeClerk({ signedIn: true });
    const auth = createClerkAuth(device());
    auth.attach(clerk.port);
    clerk.change({ signedIn: false });
    expect(auth.state()).toBe("signed_out");
  });

  it("offers the account's picture while signed in, https only, and hears it change", async () => {
    const clerk = fakeClerk({ signedIn: true, imageUrl: "https://img.clerk.com/one" });
    const auth = createClerkAuth(device());
    expect(auth.pictureUrl?.()).toBeNull();
    auth.attach(clerk.port);
    expect(auth.pictureUrl?.()).toBe("https://img.clerk.com/one");
    let changes = 0;
    auth.subscribe(() => {
      changes += 1;
    });
    clerk.change({ imageUrl: "https://img.clerk.com/two" });
    expect(auth.pictureUrl?.()).toBe("https://img.clerk.com/two");
    expect(changes).toBe(1);
    // An unchanged emission is not passed on.
    clerk.change({});
    expect(changes).toBe(1);
    for (const unsafe of ["http://img.clerk.com/x", "javascript:alert(1)", "not a url"]) {
      clerk.change({ imageUrl: unsafe });
      expect(auth.pictureUrl?.()).toBeNull();
    }
    clerk.change({ imageUrl: "https://img.clerk.com/three", signedIn: false });
    expect(auth.pictureUrl?.()).toBeNull();
  });

  it("lets a sign-out it still owes Clerk finish before a new sign-in starts", async () => {
    const clerk = fakeClerk({ signedIn: true });
    let finish: () => void = () => undefined;
    const order: string[] = [];
    const auth = createClerkAuth(device());
    await auth.signOut();
    auth.attach({
      ...clerk.port,
      signOut: () =>
        new Promise((resolve) => {
          order.push("leaving");
          finish = () => {
            order.push("left");
            void clerk.port.signOut().then(resolve);
          };
        }),
      handOff: (provider) => {
        order.push("browser");
        return clerk.port.handOff(provider);
      },
    });
    const signingIn = auth.signIn("github");
    await Promise.resolve();
    finish();
    expect(await signingIn).toBe(true);
    expect(order).toEqual(["leaving", "left", "browser"]);
    expect(auth.state()).toBe("signed_in");
  });

  it("lets go of Clerk when it is taken back", async () => {
    const clerk = fakeClerk({ signedIn: true });
    const auth = createClerkAuth(device());
    const detach = auth.attach(clerk.port);
    expect(clerk.listeners.size).toBe(1);
    detach();
    expect(clerk.listeners.size).toBe(0);
    expect(auth.state()).toBe("signed_out");
    expect(await auth.token()).toBeNull();
  });
});
