/** The cache against a real SQLite engine (`memory-database.test-helper.ts`). */
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import type { HeldEvent, SessionListRow } from "@oncue/client";
import type { CommittedEvent } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { createEventCache } from "./cache";
import { memoryDatabase } from "./memory-database.test-helper";

const event = (sessionSequence: number): CommittedEvent =>
  makeCommittedEvent("message.started", {}, { sessionSequence });
const events = (...sequences: number[]) => sequences.map(event);
const sequencesOf = (list: readonly HeldEvent[]) => list.map((e) => e.sessionSequence);

function row(sessionId: string): SessionListRow {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    state: "active",
    lastActivityAt: "2026-11-30T12:00:00.000Z",
    createdAt: "2026-11-30T11:00:00.000Z",
    repositoryFullName: "acme/app",
    taskBranch: null,
    waitingForUser: false,
    currentRunId: null,
    currentRunState: null,
  };
}

describe("the event log", () => {
  it("appends what follows and reads it back in order", async () => {
    const cache = await createEventCache(memoryDatabase());
    expect(await cache.append("s1", events(1, 2, 3))).toEqual({
      kind: "written",
      count: 3,
      through: 3,
    });
    expect(await cache.append("s1", events(4))).toEqual({ kind: "written", count: 1, through: 4 });
    expect(sequencesOf(await cache.readEvents("s1"))).toEqual([1, 2, 3, 4]);
    expect(await cache.lastSequence("s1")).toBe(4);
    expect(await cache.lastSequence("other")).toBe(0);
  });

  it("writes nothing twice when a batch is replayed, or arrives out of order", async () => {
    const cache = await createEventCache(memoryDatabase());
    await cache.append("s1", events(2, 1));
    expect(await cache.append("s1", events(1, 2))).toEqual({
      kind: "written",
      count: 0,
      through: 2,
    });
    await cache.append("s1", events(3, 2, 4, 3));
    expect(sequencesOf(await cache.readEvents("s1"))).toEqual([1, 2, 3, 4]);
  });

  it("never writes a gap: the whole append is refused and the log is unchanged", async () => {
    const cache = await createEventCache(memoryDatabase());
    await cache.append("s1", events(1, 2));
    expect(await cache.append("s1", events(3, 5))).toEqual({
      kind: "gap",
      expected: 4,
      found: 5,
    });
    // Not even the 3 before the hole was kept.
    expect(sequencesOf(await cache.readEvents("s1"))).toEqual([1, 2]);
    expect(await cache.append("s1", events(3, 4))).toEqual({
      kind: "written",
      count: 2,
      through: 4,
    });
    expect(sequencesOf(await cache.readEvents("s1"))).toEqual([1, 2, 3, 4]);
    // A fresh log cannot start past its first sequence either.
    expect(await cache.append("s2", events(2))).toEqual({ kind: "gap", expected: 1, found: 2 });
    expect(await cache.readEvents("s2")).toEqual([]);
  });

  it("refuses a duplicate row by its primary key even if code tried to write one", async () => {
    const db = memoryDatabase();
    const cache = await createEventCache(db);
    await cache.append("s1", events(1));
    expect(() =>
      db.raw
        .prepare(
          "INSERT INTO session_event (session_id, session_sequence, event_json) VALUES (?, ?, ?)",
        )
        .run("s1", 1, "{}"),
    ).toThrow(/UNIQUE|PRIMARY KEY/);
  });

  it("keeps sessions apart, and runs concurrent appends one at a time", async () => {
    const cache = await createEventCache(memoryDatabase());
    await Promise.all([
      cache.append("a", events(1)),
      cache.append("b", events(1, 2)),
      cache.append("a", events(1, 2)),
      cache.append("a", events(3)),
    ]);
    expect(sequencesOf(await cache.readEvents("a"))).toEqual([1, 2, 3]);
    expect(sequencesOf(await cache.readEvents("b"))).toEqual([1, 2]);
  });

  it("reads back only the unbroken start when a stored row no longer parses", async () => {
    const db = memoryDatabase();
    const cache = await createEventCache(db);
    await cache.append("s1", events(1, 2, 3));
    db.raw.prepare("UPDATE session_event SET event_json = 'nope' WHERE session_sequence = 2").run();
    expect(sequencesOf(await cache.readEvents("s1"))).toEqual([1]);
  });

  it("keeps an event this build cannot read as it arrived, steps over it, and a newer build reads it", async () => {
    const db = memoryDatabase();
    const cache = await createEventCache(db);
    const newer = { ...event(2), type: "feature.from_a_newer_server" };
    expect(
      await cache.append("s1", [
        event(1),
        { kind: "unreadable", sessionSequence: 2, raw: newer },
        event(3),
      ]),
    ).toEqual({ kind: "written", count: 3, through: 3 });
    const read = await cache.readEvents("s1");
    expect(sequencesOf(read)).toEqual([1, 2, 3]);
    expect(read[1]).toEqual({ kind: "unreadable", sessionSequence: 2, raw: newer });
    // What is stored is the event itself, not a wrapper: a build that knows the type parses it.
    const stored = db.raw
      .prepare("SELECT event_json FROM session_event WHERE session_sequence = 2")
      .get() as { event_json: string };
    expect(JSON.parse(stored.event_json)).toEqual(newer);
    db.raw
      .prepare("UPDATE session_event SET event_json = ? WHERE session_sequence = 2")
      .run(JSON.stringify(event(2)));
    expect((await cache.readEvents("s1"))[1]).toEqual(event(2));
  });

  it("stops at a stored row whose sequence is not its own", async () => {
    const db = memoryDatabase();
    const cache = await createEventCache(db);
    await cache.append("s1", events(1, 2, 3));
    db.raw
      .prepare("UPDATE session_event SET event_json = ? WHERE session_sequence = 2")
      .run(JSON.stringify(event(5)));
    expect(sequencesOf(await cache.readEvents("s1"))).toEqual([1]);
  });

  it("holds no token: only events, the list, and seen runs are stored", async () => {
    const db = memoryDatabase();
    await createEventCache(db);
    const tables = db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((table) => (table as { name: string }).name);
    expect(tables).toEqual([
      "seen_run",
      "session_event",
      "session_list_read",
      "session_log",
      "session_row",
      "signed_in",
    ]);
  });

  it.each([0, 1, 100, 101, 350])(
    "appends %i events with at most 100 rows to a statement",
    async (count) => {
      const db = memoryDatabase();
      const cache = await createEventCache(db);
      await cache.append("s1", events(1));
      const run = jest.spyOn(db, "runAsync");
      const added = Array.from({ length: count }, (_, index) => event(index + 2));
      expect(await cache.append("s1", added)).toEqual({
        kind: "written",
        count,
        through: count + 1,
      });
      const inserts = run.mock.calls.filter(([sql]) => sql.includes("INTO session_event"));
      expect(inserts).toHaveLength(Math.ceil(count / 100));
      expect(await cache.readEvents("s1")).toEqual([event(1), ...added]);
      expect(await cache.lastSequence("s1")).toBe(count + 1);
    },
  );

  it("writes none of a batch when a later statement fails", async () => {
    const db = memoryDatabase();
    const cache = await createEventCache(db);
    await cache.append("s1", events(1));
    db.raw.exec(
      "CREATE TRIGGER full BEFORE INSERT ON session_event WHEN new.session_sequence = 150 BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const added = Array.from({ length: 200 }, (_, index) => event(index + 2));
    await expect(cache.append("s1", added)).rejects.toThrow("disk full");
    expect(sequencesOf(await cache.readEvents("s1"))).toEqual([1]);
    expect(await cache.lastSequence("s1")).toBe(1);
    db.raw.exec("DROP TRIGGER full");
    expect(await cache.append("s1", added)).toMatchObject({ kind: "written", count: 200 });
  });
});

describe("the record of being signed in", () => {
  it("is false until marked, may be marked twice, and goes with everything else", async () => {
    const cache = await createEventCache(memoryDatabase());
    expect(await cache.wasSignedIn()).toBe(false);
    await cache.markSignedIn();
    await cache.markSignedIn();
    expect(await cache.wasSignedIn()).toBe(true);
    await cache.clear();
    expect(await cache.wasSignedIn()).toBe(false);
  });

  it("goes even when the data cannot be cleared, so nothing left behind shows before sign-in is confirmed", async () => {
    const db = memoryDatabase();
    const cache = await createEventCache(db);
    await cache.writeSessions([row("a")]);
    await cache.markSignedIn();
    db.raw.exec(
      "CREATE TRIGGER stuck BEFORE DELETE ON session_row BEGIN SELECT RAISE(ABORT, 'stuck'); END",
    );
    await expect(cache.clear()).rejects.toThrow("stuck");
    expect(await cache.readSessions()).toHaveLength(1);
    expect(await cache.wasSignedIn()).toBe(false);
  });
});

describe("on a file with a write-ahead log", () => {
  const directory = mkdtempSync(join(tmpdir(), "oncue-cache-"));
  const file = join(directory, "cache.db");
  let db: ReturnType<typeof memoryDatabase> | null = null;
  afterEach(() => {
    db?.raw.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("leaves nothing in the log after a clear, and still clears when the log cannot be emptied", async () => {
    db = memoryDatabase(file);
    await db.execAsync("PRAGMA journal_mode = WAL");
    const cache = await createEventCache(db);
    await cache.writeSessions([row("secret-plan")]);
    expect(readFileSync(`${file}-wal`).includes("secret-plan")).toBe(true);
    await cache.clear();
    expect(statSync(`${file}-wal`).size).toBe(0);

    await cache.writeSessions([row("again")]);
    const { execAsync } = db;
    db.execAsync = async (sql) => {
      if (sql.includes("wal_checkpoint")) {
        throw new Error("database table is locked");
      }
      await execAsync(sql);
    };
    await cache.clear();
    expect(await cache.readSessions()).toBeNull();
  });
});

describe("the session list", () => {
  it("is unknown before the first read, and may then be empty", async () => {
    const cache = await createEventCache(memoryDatabase());
    expect(await cache.readSessions()).toBeNull();
    await cache.writeSessions([]);
    expect(await cache.readSessions()).toEqual([]);
  });

  it("reads back in its order through the list parser", async () => {
    const cache = await createEventCache(memoryDatabase());
    await cache.writeSessions([row("b"), row("a")]);
    expect((await cache.readSessions())?.map((r) => r.sessionId)).toEqual(["b", "a"]);
  });

  it("drops the log and the seen run of a session that is gone from the list", async () => {
    const cache = await createEventCache(memoryDatabase());
    await cache.writeSessions([row("keep"), row("gone")]);
    await cache.append("keep", events(1));
    await cache.append("gone", events(1, 2));
    await cache.markSeen("gone", "run_1");
    await cache.markSeen("keep", "run_2");
    await cache.writeSessions([row("keep")]);
    expect(await cache.readEvents("gone")).toEqual([]);
    expect(await cache.lastSequence("gone")).toBe(0);
    expect([...(await cache.readSeenRuns())]).toEqual([["keep", "run_2"]]);
    expect(sequencesOf(await cache.readEvents("keep"))).toEqual([1]);
  });

  it("counts the runs already ended in the first list it ever reads as seen, as the web does", async () => {
    const cache = await createEventCache(memoryDatabase());
    const ended = (sessionId: string, runId: string): SessionListRow => ({
      ...row(sessionId),
      currentRunId: runId,
      currentRunState: "completed",
    });
    await cache.writeSessions([ended("old", "run_old"), row("never")]);
    expect([...(await cache.readSeenRuns())]).toEqual([["old", "run_old"]]);
    // A run that ends after the first read is not seen until it is opened.
    await cache.writeSessions([ended("old", "run_old"), ended("later", "run_new")]);
    expect((await cache.readSeenRuns()).has("later")).toBe(false);
  });

  it("forgets everything on sign-out", async () => {
    const cache = await createEventCache(memoryDatabase());
    await cache.writeSessions([row("a")]);
    await cache.append("a", events(1));
    await cache.markSeen("a", "run_1");
    await cache.clear();
    expect(await cache.readSessions()).toBeNull();
    expect(await cache.readEvents("a")).toEqual([]);
    expect((await cache.readSeenRuns()).size).toBe(0);
  });
});
