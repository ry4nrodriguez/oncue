import { describe, expect, it } from "@jest/globals";
import type { TokenStore } from "./auth";
import { createStandInAuth, STAND_IN_TOKEN_KEY, type TokenFetch } from "./stand-in";

function memoryStore(initial: string | null = null): TokenStore & { value: string | null } {
  const store = {
    value: initial,
    getItemAsync: async () => store.value,
    setItemAsync: async (_key: string, value: string) => {
      store.value = value;
    },
    deleteItemAsync: async () => {
      store.value = null;
    },
  };
  return store;
}

/** Answers each call with the next of `answers`: a token, a refusal, or a thrown failure. */
function tokenServer(answers: Array<string | "refuse" | "throw">) {
  const calls: Array<{ url: string; init: unknown }> = [];
  const fetch: TokenFetch = async (url, init) => {
    calls.push({ url, init });
    const answer = answers.shift() ?? "refuse";
    if (answer === "throw") {
      throw new Error("network down");
    }
    return answer === "refuse"
      ? { ok: false, json: async () => ({ error: "not_found" }) }
      : { ok: true, json: async () => ({ token: answer, subject: "user_1" }) };
  };
  return { fetch, calls };
}

const ORIGIN = "http://localhost:6273";

describe("the stand-in sign-in", () => {
  it("fetches a token from the dev route without cookies and keeps it in the secure store", async () => {
    const store = memoryStore();
    const server = tokenServer(["tok_1"]);
    const auth = createStandInAuth({ origin: ORIGIN, fetch: server.fetch, store });
    await auth.restore();
    expect(auth.state()).toBe("signed_out");
    expect(await auth.token()).toBeNull();

    expect(await auth.signIn()).toBe(true);
    expect(server.calls).toEqual([
      { url: `${ORIGIN}/dev/bearer-token`, init: { method: "GET", credentials: "omit" } },
    ]);
    expect(auth.state()).toBe("signed_in");
    expect(await auth.token()).toBe("tok_1");
    expect(store.value).toBe("tok_1");
  });

  it("restores a kept token at launch", async () => {
    const auth = createStandInAuth({
      origin: ORIGIN,
      fetch: tokenServer([]).fetch,
      store: memoryStore("tok_kept"),
    });
    await auth.restore();
    expect(auth.state()).toBe("signed_in");
    expect(await auth.token()).toBe("tok_kept");
    expect(STAND_IN_TOKEN_KEY).toBe("oncue.stand-in-token");
  });

  it("holds a token and a refresh asked for during the restore until it is done", async () => {
    const server = tokenServer(["tok_2"]);
    const auth = createStandInAuth({
      origin: ORIGIN,
      fetch: server.fetch,
      store: memoryStore("tok_1"),
    });
    const token = auth.token();
    const refreshed = auth.refresh();
    expect(auth.state()).toBe("loading");
    expect(server.calls).toEqual([]);
    await auth.restore();
    expect(await token).toBe("tok_1");
    expect(await refreshed).toBe(true);
  });

  it("stays signed out when the sign-out comes before a slow restore", async () => {
    let read: (token: string) => void = () => undefined;
    const store: TokenStore = {
      ...memoryStore(),
      getItemAsync: () =>
        new Promise((resolve) => {
          read = resolve;
        }),
    };
    const auth = createStandInAuth({ origin: ORIGIN, fetch: tokenServer([]).fetch, store });
    const restored = auth.restore();
    await auth.signOut();
    read("tok_old");
    await restored;
    expect(auth.state()).toBe("signed_out");
    expect(await auth.token()).toBeNull();
  });

  it("replaces a refused token once, and several refusals at once share that one fetch", async () => {
    const server = tokenServer(["tok_2"]);
    const auth = createStandInAuth({
      origin: ORIGIN,
      fetch: server.fetch,
      store: memoryStore("tok_1"),
    });
    await auth.restore();
    const [a, b] = await Promise.all([auth.refresh(), auth.refresh()]);
    expect([a, b]).toEqual([true, true]);
    expect(server.calls).toHaveLength(1);
    expect(await auth.token()).toBe("tok_2");
  });

  it("signs out when no fresh token can be had", async () => {
    for (const failure of ["refuse", "throw"] as const) {
      const store = memoryStore("tok_1");
      const auth = createStandInAuth({
        origin: ORIGIN,
        fetch: tokenServer([failure]).fetch,
        store,
      });
      await auth.restore();
      let changes = 0;
      auth.subscribe(() => {
        changes += 1;
      });
      expect(await auth.refresh()).toBe(false);
      expect(auth.state()).toBe("signed_out");
      expect(await auth.token()).toBeNull();
      expect(store.value).toBeNull();
      expect(changes).toBe(1);
    }
  });

  it("refuses a sign-in whose answer carries no token", async () => {
    const auth = createStandInAuth({
      origin: ORIGIN,
      fetch: async () => ({ ok: true, json: async () => ({ subject: "user_1" }) }),
      store: memoryStore(),
    });
    await auth.restore();
    expect(await auth.signIn()).toBe(false);
    expect(auth.state()).toBe("signed_out");
  });

  it("forgets the token on sign-out, and keeps working when the store refuses", async () => {
    const store = memoryStore();
    const auth = createStandInAuth({ origin: ORIGIN, fetch: tokenServer(["tok_1"]).fetch, store });
    await auth.restore();
    await auth.signIn();
    await auth.signOut();
    expect(auth.state()).toBe("signed_out");
    expect(store.value).toBeNull();

    const broken: TokenStore = {
      getItemAsync: async () => {
        throw new Error("locked");
      },
      setItemAsync: async () => {
        throw new Error("locked");
      },
      deleteItemAsync: async () => undefined,
    };
    const fragile = createStandInAuth({
      origin: ORIGIN,
      fetch: tokenServer(["tok_9"]).fetch,
      store: broken,
    });
    await fragile.restore();
    expect(fragile.state()).toBe("signed_out");
    expect(await fragile.signIn()).toBe(true);
    expect(await fragile.token()).toBe("tok_9");
  });
});
