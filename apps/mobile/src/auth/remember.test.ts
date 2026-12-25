/** The watcher against the real cache, so what is proved is what the phone's file holds. */
import { describe, expect, it } from "@jest/globals";
import type { SessionListRow } from "@oncue/client";
import { createApi } from "../api/request";
import { createEventCache } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import type { AuthState } from "./auth";
import { rememberSignIn } from "./remember";
import { createStandInAuth } from "./stand-in";

const row = (sessionId: string): SessionListRow => ({
  sessionId,
  title: sessionId,
  state: "active",
  lastActivityAt: null,
  createdAt: "2026-11-30T10:00:00.000Z",
  repositoryFullName: null,
  taskBranch: null,
  waitingForUser: false,
  currentRunId: null,
  currentRunState: null,
});

function scriptedAuth() {
  let state: AuthState = "loading";
  let unconfirmed = false;
  const listeners = new Set<() => void>();
  return {
    state: () => state,
    unconfirmed: () => unconfirmed,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    become(next: AuthState, notHeard = false) {
      state = next;
      unconfirmed = notHeard;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

/** A phone last signed in, with one saved session, launching again. */
async function launched() {
  const cache = await createEventCache(memoryDatabase());
  await cache.writeSessions([row("old")]);
  await cache.markSignedIn();
  const auth = scriptedAuth();
  const stop = rememberSignIn(auth, cache);
  const saved = async () => (await cache.readSessions())?.map((entry) => entry.sessionId) ?? null;
  return { cache, auth, stop, saved };
}

describe("remembering sign-in", () => {
  it("records a confirmed sign-in and keeps what was saved, also for a phone with no record yet", async () => {
    const { cache, auth, saved } = await launched();
    auth.become("signed_in");
    expect(await saved()).toEqual(["old"]);

    const upgraded = await createEventCache(memoryDatabase());
    await upgraded.writeSessions([row("old")]);
    const other = scriptedAuth();
    rememberSignIn(other, upgraded);
    expect(await upgraded.wasSignedIn()).toBe(false);
    other.become("signed_in");
    expect(await upgraded.wasSignedIn()).toBe(true);
    expect(await upgraded.readSessions()).toHaveLength(1);
    expect(await cache.wasSignedIn()).toBe(true);
  });

  it("clears the data and the record on a confirmed sign-out, at launch or later", async () => {
    for (const before of ["loading", "signed_in"] as const) {
      const { cache, auth, saved } = await launched();
      auth.become(before);
      auth.become("signed_out");
      expect(await saved()).toBeNull();
      expect(await cache.wasSignedIn()).toBe(false);
    }
  });

  it("clears when the server refuses the token, with or without a fresh one to try", async () => {
    for (const fresh of [true, false]) {
      const { cache, saved, stop } = await launched();
      stop();
      const auth = createStandInAuth({
        origin: "http://localhost:6273",
        fetch: async () => ({ ok: fresh, json: async () => ({ token: "tok_2" }) }),
        store: {
          getItemAsync: async () => "tok_1",
          setItemAsync: async () => undefined,
          deleteItemAsync: async () => undefined,
        },
      });
      rememberSignIn(auth, cache);
      await auth.restore();
      expect(await saved()).toEqual(["old"]);
      const api = createApi({
        origin: "http://localhost:6273",
        fetch: async () => ({ status: 401, json: async () => null }),
        auth,
      });
      expect(await api.request("/api/sessions")).toEqual({ kind: "signed_out" });
      expect(await saved()).toBeNull();
      expect(await cache.wasSignedIn()).toBe(false);
    }
  });

  it("has the launch forget what it holds on a confirmed sign-out, and not before", async () => {
    const { cache, stop } = await launched();
    stop();
    const auth = scriptedAuth();
    let forgotten = 0;
    rememberSignIn(auth, cache, () => {
      forgotten += 1;
    });
    auth.become("signed_out", true);
    auth.become("signed_in");
    expect(forgotten).toBe(0);
    auth.become("signed_out");
    expect(forgotten).toBe(1);
  });

  it("hears a sign-out settled before it started", async () => {
    const { cache, stop } = await launched();
    stop();
    const auth = scriptedAuth();
    auth.become("signed_out");
    rememberSignIn(auth, cache);
    expect(await cache.wasSignedIn()).toBe(false);
  });

  it("keeps everything while sign-in has not been heard from, until it is", async () => {
    const { cache, auth, saved } = await launched();
    auth.become("signed_out", true);
    expect(await cache.wasSignedIn()).toBe(true);
    auth.become("signed_in");
    expect(await saved()).toEqual(["old"]);
    auth.become("signed_out", true);
    auth.become("signed_out", false);
    expect(await saved()).toBeNull();
    expect(await cache.wasSignedIn()).toBe(false);
  });

  it("never wipes what the next account writes, however soon it signs in", async () => {
    const { cache, auth, saved } = await launched();
    auth.become("signed_in");
    auth.become("signed_out");
    auth.become("signed_in");
    void cache.writeSessions([row("new")]);
    expect(await saved()).toEqual(["new"]);
    expect(await cache.wasSignedIn()).toBe(true);
  });

  it("clears an answer saved after the sign-out before the next account can read it", async () => {
    const { cache, auth, saved } = await launched();
    auth.become("signed_in");
    auth.become("signed_out");
    await cache.writeSessions([row("late")]);
    auth.become("signed_in");
    expect(await saved()).toBeNull();
    expect(await cache.wasSignedIn()).toBe(true);
  });
});
