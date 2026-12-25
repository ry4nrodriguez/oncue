import { describe, expect, it, jest } from "@jest/globals";
import type { CommittedEvent } from "@oncue/protocol";
import { createDraftStore } from "../actions/drafts";
import { createEventCache } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { signOutAndForget } from "./sign-out";

const ROW = {
  sessionId: "sess_1",
  title: "A session",
  state: "active" as const,
  lastActivityAt: null,
  createdAt: "2026-11-30T10:00:00.000Z",
  repositoryFullName: null,
  taskBranch: null,
  waitingForUser: false,
  currentRunId: null,
  currentRunState: null,
};

describe("signing out", () => {
  it("forgets the cache and every draft, then the token", async () => {
    const db = memoryDatabase();
    const cache = await createEventCache(db);
    const drafts = await createDraftStore(db);
    await cache.writeSessions([ROW]);
    await cache.append("sess_1", [] as CommittedEvent[]);
    await drafts.write("sess_1", { text: "half a thought", pendingCommandId: "cmd_1" });
    const signOut = jest.fn(async () => undefined);

    await signOutAndForget({ auth: { signOut }, cache, drafts: async () => drafts });

    expect(await cache.readSessions()).toBeNull();
    expect(await drafts.read("sess_1")).toBeNull();
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("still signs out when the cache or the drafts cannot be cleared", async () => {
    const signOut = jest.fn(async () => undefined);
    await signOutAndForget({
      auth: { signOut },
      cache: { clear: async () => Promise.reject(new Error("disk")) },
      drafts: async () => Promise.reject(new Error("no database")),
    });
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});
