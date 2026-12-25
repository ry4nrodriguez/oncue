import { describe, expect, it } from "vitest";
import type { SessionListRow } from "./api/sessions";
import { DEFAULT_SIDEBAR_PREFERENCES, type SidebarPreferences } from "./api/sidebar-preferences";
import {
  folderName,
  groupSessions,
  lastWorked,
  NO_REPOSITORY_FOLDER,
  reorderFolders,
  sortFolders,
  sortSessions,
} from "./sidebar-groups";

function row(overrides: Partial<SessionListRow>): SessionListRow {
  return {
    sessionId: "s1",
    title: "Fix the bug",
    state: "active",
    lastActivityAt: "2026-09-03T11:58:00.000Z",
    createdAt: "2026-09-03T10:00:00.000Z",
    repositoryFullName: "acme/widgets",
    taskBranch: null,
    waitingForUser: false,
    currentRunId: null,
    currentRunState: null,
    ...overrides,
  };
}

function prefs(overrides: Partial<SidebarPreferences>): SidebarPreferences {
  return { ...DEFAULT_SIDEBAR_PREFERENCES, ...overrides };
}

const ids = (sessions: readonly { readonly sessionId: string }[]) =>
  sessions.map((session) => session.sessionId);

describe("groupSessions", () => {
  it("puts each open session in its repository's folder, and archived ones apart", () => {
    const groups = groupSessions([
      row({ sessionId: "a", repositoryFullName: "acme/widgets" }),
      row({ sessionId: "b", repositoryFullName: "acme/api" }),
      row({ sessionId: "c", repositoryFullName: "acme/widgets" }),
      row({ sessionId: "gone", state: "archived" }),
    ]);
    expect(Object.keys(groups).sort()).toEqual(["archived", "folders", "pinned", "working"]);
    expect(groups.folders.map((folder) => [folder.key, folder.name, ids(folder.sessions)])).toEqual(
      expect.arrayContaining([
        ["acme/widgets", "widgets", ["a", "c"]],
        ["acme/api", "api", ["b"]],
      ]),
    );
    expect(ids(groups.archived)).toEqual(["gone"]);
    expect(groups.pinned).toEqual([]);
    expect(groups.working).toEqual([]);
  });

  it("repeats under Working the sessions that are working or waiting on the owner, newest first", () => {
    const groups = groupSessions([
      row({ sessionId: "idle" }),
      row({
        sessionId: "working",
        currentRunId: "r1",
        currentRunState: "running",
        lastActivityAt: "2026-09-03T12:00:00.000Z",
      }),
      row({
        sessionId: "waiting",
        waitingForUser: true,
        lastActivityAt: "2026-09-03T12:05:00.000Z",
      }),
      row({ sessionId: "paused", currentRunId: "r2", currentRunState: "paused" }),
      // An archived session is read-only: never under Working.
      row({ sessionId: "gone", state: "archived", waitingForUser: true }),
    ]);
    expect(groups.working.map((s) => [s.sessionId, s.activity.kind])).toEqual([
      ["waiting", "needs_you"],
      ["working", "working"],
      ["paused", "needs_you"],
    ]);
    // Each is still in its folder too, so a folder is always complete.
    expect(ids(groups.folders[0]?.sessions ?? []).sort()).toEqual([
      "idle",
      "paused",
      "waiting",
      "working",
    ]);
  });

  it("keeps a pinned session under Pinned and out of its folder, and still under Working while it works", () => {
    const groups = groupSessions(
      [
        row({ sessionId: "pinned", currentRunId: "r1", currentRunState: "running" }),
        row({ sessionId: "other" }),
        // Archiving takes a session out of Pinned; restoring puts it back.
        row({ sessionId: "pinned-gone", state: "archived" }),
      ],
      { preferences: prefs({ pins: ["pinned", "pinned-gone"] }) },
    );
    expect(groups.pinned.map((s) => [s.sessionId, s.pinned, s.activity.kind])).toEqual([
      ["pinned", true, "working"],
    ]);
    expect(ids(groups.working)).toEqual(["pinned"]);
    expect(ids(groups.folders[0]?.sessions ?? [])).toEqual(["other"]);
    expect(groups.archived.map((s) => [s.sessionId, s.pinned])).toEqual([["pinned-gone", true]]);
  });

  it("drops a folder whose only sessions are pinned or archived", () => {
    const groups = groupSessions(
      [row({ sessionId: "p" }), row({ sessionId: "gone", state: "archived" })],
      { preferences: prefs({ pins: ["p"] }) },
    );
    expect(groups.folders).toEqual([]);
  });

  it("gives sessions without a repository their own folder", () => {
    const groups = groupSessions([row({ sessionId: "bare", repositoryFullName: null })]);
    expect(groups.folders.map((f) => [f.key, f.name, f.repository])).toEqual([
      [NO_REPOSITORY_FOLDER, "No repository", null],
    ]);
    expect(folderName("acme/widgets")).toBe("widgets");
    expect(folderName("solo")).toBe("solo");
  });

  it("says what a folder needs to show while folded: whether anything inside is marked or working", () => {
    const groups = groupSessions(
      [
        row({ sessionId: "quiet", repositoryFullName: "acme/quiet" }),
        row({
          sessionId: "busy",
          repositoryFullName: "acme/busy",
          currentRunId: "r1",
          currentRunState: "running",
        }),
        row({
          sessionId: "done",
          repositoryFullName: "acme/done",
          currentRunId: "r2",
          currentRunState: "verified",
        }),
      ],
      { preferences: prefs({ collapsedFolders: ["acme/busy"], folderSort: "name" }) },
    );
    expect(groups.folders.map((f) => [f.name, f.collapsed, f.marked, f.working])).toEqual([
      ["busy", true, true, true],
      // Finished and not opened yet is a mark too.
      ["done", false, true, false],
      ["quiet", false, false, false],
    ]);
  });

  it("carries what a row and its card show: harness, repository, branch and times", () => {
    const [pushed, started, unknown] =
      groupSessions(
        [
          row({
            sessionId: "pushed",
            runtime: "codex",
            taskBranch: "oncue/fix-1a2b",
            baseBranch: "main",
            lastActivityAt: "2026-09-03T12:00:00.000Z",
          }),
          row({
            sessionId: "started",
            runtime: "not-a-harness",
            baseBranch: "develop",
            lastActivityAt: "2026-09-03T11:00:00.000Z",
          }),
          row({ sessionId: "unknown", lastActivityAt: null, title: null }),
        ],
        { preferences: prefs({ sessionSort: "newest" }) },
      ).folders[0]?.sessions ?? [];
    expect([pushed?.runtime, pushed?.branch, pushed?.repository]).toEqual([
      "codex",
      "oncue/fix-1a2b",
      "acme/widgets",
    ]);
    expect(pushed?.lastActiveAt).toBe(Date.parse("2026-09-03T12:00:00.000Z"));
    // Before the first push the branch is the one the session started from.
    expect([started?.runtime, started?.branch]).toEqual([null, "develop"]);
    // No activity yet reads as when it was created; no title reads as a default.
    expect([unknown?.branch, unknown?.title]).toEqual([null, "Untitled session"]);
    expect(unknown?.lastActiveAt).toBe(Date.parse("2026-09-03T10:00:00.000Z"));
  });

  it("says which rows have a run still open, which archiving would cancel", () => {
    const sessions =
      groupSessions(
        [
          row({ sessionId: "none" }),
          row({ sessionId: "queued", currentRunId: "r1", currentRunState: "queued" }),
          row({ sessionId: "paused", currentRunId: "r2", currentRunState: "paused" }),
          row({ sessionId: "ended", currentRunId: "r3", currentRunState: "verified" }),
        ],
        { preferences: prefs({ sessionSort: "name" }) },
      ).folders[0]?.sessions ?? [];
    expect(Object.fromEntries(sessions.map((s) => [s.sessionId, s.runOpen]))).toEqual({
      none: false,
      queued: true,
      paused: true,
      ended: false,
    });
  });

  it("marks an ended run finished until it is seen, and never on the session on screen", () => {
    const ended = row({ sessionId: "ended", currentRunId: "r1", currentRunState: "verified" });
    const kind = (options: Parameters<typeof groupSessions>[1]) =>
      groupSessions([ended], options).folders[0]?.sessions[0]?.activity.kind;
    expect(kind({})).toBe("finished");
    expect(kind({ seen: new Map([["ended", "r1"]]) })).toBe("idle");
    expect(kind({ openSessionId: "ended" })).toBe("idle");
  });

  it("lists only the sessions a search matches, and opens the folders it finds them in", () => {
    const rows = [
      row({ sessionId: "a", title: "Fix the login bug", repositoryFullName: "acme/widgets" }),
      row({ sessionId: "b", title: "Add a health check", repositoryFullName: "acme/api" }),
      row({ sessionId: "c", title: "LOGIN copy", state: "archived" }),
    ];
    const preferences = prefs({ collapsedFolders: ["acme/widgets"] });
    const found = groupSessions(rows, { preferences, query: "  login " });
    expect(found.folders.map((f) => [f.key, f.collapsed, ids(f.sessions)])).toEqual([
      ["acme/widgets", false, ["a"]],
    ]);
    expect(ids(found.archived)).toEqual(["c"]);
    expect(groupSessions(rows, { preferences, query: "nothing like it" }).folders).toEqual([]);
    // With no search the owner's fold stands.
    expect(
      groupSessions(rows, { preferences }).folders.find((f) => f.key === "acme/widgets")?.collapsed,
    ).toBe(true);
  });

  it("returns an empty sidebar for no rows", () => {
    expect(groupSessions([])).toEqual({ pinned: [], working: [], folders: [], archived: [] });
  });
});

describe("sortSessions", () => {
  const sessions = () =>
    groupSessions(
      [
        row({
          sessionId: "old",
          title: "beta",
          createdAt: "2026-09-01T10:00:00.000Z",
          lastActivityAt: "2026-09-03T12:00:00.000Z",
        }),
        row({
          sessionId: "new",
          title: "Alpha",
          createdAt: "2026-09-03T10:00:00.000Z",
          lastActivityAt: "2026-09-03T11:00:00.000Z",
        }),
        row({
          sessionId: "mid",
          title: "gamma",
          createdAt: "2026-09-02T10:00:00.000Z",
          lastActivityAt: "not a time",
        }),
      ],
      { preferences: prefs({ sessionSort: "newest" }) },
    ).folders[0]?.sessions ?? [];

  it("orders by last activity, by creation, or by name, as the owner chose", () => {
    // An unreadable time sorts last rather than failing.
    expect(ids(sortSessions(sessions(), "last_active"))).toEqual(["old", "new", "mid"]);
    expect(ids(sortSessions(sessions(), "newest"))).toEqual(["new", "mid", "old"]);
    // Case does not decide the order.
    expect(ids(sortSessions(sessions(), "name"))).toEqual(["new", "old", "mid"]);
  });

  it("under last active, lists working sessions first in the order they were created, so two that are streaming do not swap", () => {
    const build = (firstLatest: boolean) =>
      groupSessions([
        row({
          sessionId: "w-old",
          currentRunId: "r1",
          currentRunState: "running",
          createdAt: "2026-09-01T10:00:00.000Z",
          lastActivityAt: firstLatest ? "2026-09-03T12:00:05.000Z" : "2026-09-03T12:00:00.000Z",
        }),
        row({
          sessionId: "w-new",
          currentRunId: "r2",
          currentRunState: "running",
          createdAt: "2026-09-02T10:00:00.000Z",
          lastActivityAt: firstLatest ? "2026-09-03T12:00:00.000Z" : "2026-09-03T12:00:05.000Z",
        }),
        row({ sessionId: "idle", lastActivityAt: "2026-09-03T13:00:00.000Z" }),
      ]).folders[0]?.sessions ?? [];
    // The same order whichever of the two spoke last, and ahead of an idle session active later.
    expect(ids(build(true))).toEqual(["w-new", "w-old", "idle"]);
    expect(ids(build(false))).toEqual(["w-new", "w-old", "idle"]);
  });

  it("breaks a tie in names by the newer session", () => {
    const [a, b] = sessions();
    const same = [
      { ...(a as NonNullable<typeof a>), title: "Same", sessionId: "newer" },
      { ...(b as NonNullable<typeof b>), title: "same", sessionId: "older" },
    ];
    expect(ids(sortSessions(same, "name"))).toEqual(["newer", "older"]);
  });
});

describe("sortFolders", () => {
  const folders = () =>
    groupSessions([
      row({
        sessionId: "z",
        repositoryFullName: "acme/zebra",
        lastActivityAt: "2026-09-03T12:00:00.000Z",
      }),
      row({
        sessionId: "a",
        repositoryFullName: "acme/apple",
        lastActivityAt: "2026-09-03T10:00:00.000Z",
      }),
      row({
        sessionId: "m",
        repositoryFullName: "other/Mango",
        lastActivityAt: "2026-09-03T11:00:00.000Z",
      }),
    ]).folders;
  const names = (sorted: readonly { readonly name: string }[]) => sorted.map((f) => f.name);

  it("orders by last activity, or by name", () => {
    expect(names(sortFolders(folders(), "last_active", []))).toEqual(["zebra", "Mango", "apple"]);
    expect(names(sortFolders(folders(), "name", []))).toEqual(["apple", "Mango", "zebra"]);
  });

  it("in the owner's order, puts a folder they have not placed above the ones they have", () => {
    expect(
      names(sortFolders(folders(), "manual", ["acme/apple", "other/Mango", "acme/zebra"])),
    ).toEqual(["apple", "Mango", "zebra"]);
    // zebra and Mango are new: above apple, the newer activity first.
    expect(names(sortFolders(folders(), "manual", ["acme/apple", "gone/away"]))).toEqual([
      "zebra",
      "Mango",
      "apple",
    ]);
  });

  it("under last active, lists folders with a working session first, by name, so they do not swap", () => {
    const busy = groupSessions([
      row({
        sessionId: "b",
        repositoryFullName: "acme/b",
        currentRunId: "r1",
        currentRunState: "running",
        lastActivityAt: "2026-09-03T12:00:09.000Z",
      }),
      row({
        sessionId: "a",
        repositoryFullName: "acme/a",
        currentRunId: "r2",
        currentRunState: "running",
        lastActivityAt: "2026-09-03T12:00:00.000Z",
      }),
      row({
        sessionId: "c",
        repositoryFullName: "acme/c",
        lastActivityAt: "2026-09-04T12:00:00.000Z",
      }),
    ]).folders;
    expect(names(busy)).toEqual(["a", "b", "c"]);
  });

  it("orders two repositories of one name by their owners", () => {
    const twins = groupSessions(
      [
        row({ sessionId: "1", repositoryFullName: "zed/app" }),
        row({ sessionId: "2", repositoryFullName: "abe/app" }),
      ],
      { preferences: prefs({ folderSort: "name" }) },
    ).folders;
    expect(twins.map((f) => f.key)).toEqual(["abe/app", "zed/app"]);
  });
});

describe("reorderFolders", () => {
  const shown = ["a", "b", "c", "d"];

  it("drops a folder before or after another", () => {
    expect(reorderFolders(shown, "d", "b", false)).toEqual(["a", "d", "b", "c"]);
    expect(reorderFolders(shown, "a", "c", true)).toEqual(["b", "c", "a", "d"]);
    expect(reorderFolders(shown, "b", "a", false)).toEqual(["b", "a", "c", "d"]);
  });

  it("changes nothing for a folder dropped on itself or one that is not shown", () => {
    expect(reorderFolders(shown, "b", "b", true)).toBe(shown);
    expect(reorderFolders(shown, "x", "b", true)).toBe(shown);
    expect(reorderFolders(shown, "b", "x", true)).toBe(shown);
  });
});

describe("lastWorked", () => {
  const now = Date.parse("2026-09-20T12:00:00.000Z");
  const ago = (ms: number) => lastWorked(now - ms, now);

  it("says how long ago in the largest unit that fits, then the date", () => {
    expect(ago(20_000)).toBe("just now");
    expect(ago(5 * 60_000)).toBe("5m ago");
    expect(ago(59 * 60_000)).toBe("59m ago");
    expect(ago(3 * 3_600_000)).toBe("3h ago");
    expect(ago(2 * 86_400_000)).toBe("2d ago");
    expect(ago(13 * 86_400_000)).toBe("13d ago");
    expect(ago(20 * 86_400_000)).toBe(
      new Date(now - 20 * 86_400_000).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      }),
    );
  });

  it("reads the clock when none is given", () => {
    expect(lastWorked(Date.now())).toBe("just now");
  });
});
