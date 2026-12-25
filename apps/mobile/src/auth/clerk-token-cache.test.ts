import type { TokenCache } from "@clerk/expo";
import { describe, expect, it } from "@jest/globals";
import { forgettingTokenCache } from "./clerk-token-cache";

function storeCache(initial: Record<string, string> = {}, refuse: string[] = []) {
  const values = new Map(Object.entries(initial));
  const cache: TokenCache = {
    getToken: async (key) => values.get(key) ?? null,
    saveToken: async (key, token) => {
      values.set(key, token);
    },
    clearToken: async (key) => {
      if (refuse.includes(key)) {
        throw new Error("locked");
      }
      values.delete(key);
    },
  };
  return { cache, values };
}

describe("Clerk's token cache with sign-out's forgetting", () => {
  it("passes reads and writes through, and forgets every key it saw", async () => {
    const base = storeCache({ device: "jwt_old", unrelated: "keep" });
    const cache = forgettingTokenCache(base.cache);
    expect(await cache.getToken("device")).toBe("jwt_old");
    await cache.saveToken("device", "jwt_new");
    await cache.saveToken("other", "value");
    expect(base.values.get("device")).toBe("jwt_new");
    await cache.forgetAll();
    expect([...base.values.keys()]).toEqual(["unrelated"]);
  });

  it("forgets the rest when one key cannot be deleted", async () => {
    const base = storeCache({}, ["stuck"]);
    const cache = forgettingTokenCache(base.cache);
    await cache.saveToken("stuck", "a");
    await cache.saveToken("device", "b");
    await cache.forgetAll();
    expect([...base.values.keys()]).toEqual(["stuck"]);
  });

  it("overwrites a key with nothing where the cache has no delete", async () => {
    const values = new Map<string, string>();
    const cache = forgettingTokenCache({
      getToken: async (key) => values.get(key) ?? null,
      saveToken: async (key, token) => {
        values.set(key, token);
      },
    });
    await cache.saveToken("device", "jwt");
    await cache.clearToken?.("device");
    expect(values.get("device")).toBe("jwt");
    await cache.forgetAll();
    expect(values.get("device")).toBe("");
  });

  it("keeps tokens in memory for the launch where Clerk offers no cache", async () => {
    const cache = forgettingTokenCache(undefined);
    await cache.saveToken("device", "jwt");
    expect(await cache.getToken("device")).toBe("jwt");
    await cache.clearToken?.("device");
    expect(await cache.getToken("device")).toBeNull();
    await cache.saveToken("device", "jwt");
    await cache.forgetAll();
    expect(await cache.getToken("device")).toBeNull();
  });
});
