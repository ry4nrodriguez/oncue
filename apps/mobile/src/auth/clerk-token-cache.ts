/**
 * The token cache Clerk's provider is given: Clerk's own secure-store cache,
 * which keeps Clerk's device token between launches, wrapped so sign-out can
 * delete every key Clerk read or wrote in it without naming Clerk's internal
 * key. Where Clerk offers no cache (the web), a launch-long map stands in.
 */
import type { TokenCache } from "@clerk/expo";

export type ForgettingTokenCache = TokenCache & {
  /** Deletes every key this launch has seen; one that cannot be deleted does not stop the rest. */
  forgetAll(): Promise<void>;
};

function memoryCache(): TokenCache {
  const values = new Map<string, string>();
  return {
    getToken: async (key) => values.get(key) ?? null,
    saveToken: async (key, token) => {
      values.set(key, token);
    },
    clearToken: (key) => {
      values.delete(key);
    },
  };
}

export function forgettingTokenCache(base: TokenCache | undefined): ForgettingTokenCache {
  const cache = base ?? memoryCache();
  const seen = new Set<string>();
  return {
    getToken(key) {
      seen.add(key);
      return cache.getToken(key);
    },
    saveToken(key, token) {
      seen.add(key);
      return cache.saveToken(key, token);
    },
    async clearToken(key) {
      await cache.clearToken?.(key);
    },
    async forgetAll() {
      const keys = [...seen];
      await Promise.allSettled(
        keys.map(async (key) => {
          if (cache.clearToken !== undefined) {
            await cache.clearToken(key);
          } else {
            // A cache with no delete is overwritten with nothing a request would send.
            await cache.saveToken(key, "");
          }
        }),
      );
    },
  };
}
