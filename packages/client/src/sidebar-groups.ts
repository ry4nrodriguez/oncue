/**
 * Turns `GET /api/sessions` rows into record 13's sidebar: Pinned, Working,
 * one folder per repository, and Archived, with status marks. The marks'
 * inputs are projected into `session_index`, so D1 answers without opening a
 * session object. How folders and sessions are ordered is the owner's choice
 * (`sidebar-preferences.ts`).
 */

import { isRuntimeId, type RuntimeId } from "@oncue/protocol";
import type { SessionListRow } from "./api/sessions";
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  type FolderSort,
  type SessionSort,
  type SidebarPreferences,
} from "./api/sidebar-preferences";
import { activityOf, runOpen, type SessionActivity } from "./session-activity";

export type SessionSummary = {
  readonly sessionId: string;
  readonly title: string;
  /** What the row's status mark says (`session-activity.ts`). */
  readonly activity: SessionActivity;
  readonly pinned: boolean;
  /** Archived sessions sit in their own group, read-only until restored. */
  readonly archived: boolean;
  /** Whether the current run has not ended, so archiving asks before cancelling it. */
  readonly runOpen: boolean;
  /** The harness the session runs, marked on its row; `null` when the list does not say. */
  readonly runtime: RuntimeId | null;
  /** The repository's full name, which is also its folder; `null` for a session without one. */
  readonly repository: string | null;
  /** The branch the session pushes to, else the one it started from; `null` when neither is known. */
  readonly branch: string | null;
  /** When the session was last worked on, and when it was created, as epoch milliseconds. */
  readonly lastActiveAt: number;
  readonly createdAt: number;
};

export interface SidebarFolder {
  /** The repository's full name, or the key of the folder for sessions without one. */
  readonly key: string;
  /** What the folder is called: the repository's own name. */
  readonly name: string;
  /** The repository's full name; `null` for the folder of sessions without one. */
  readonly repository: string | null;
  readonly sessions: readonly SessionSummary[];
  readonly collapsed: boolean;
  /** Something inside is working, needs the owner, or finished unseen. */
  readonly marked: boolean;
  readonly working: boolean;
  readonly lastActiveAt: number;
}

/**
 * What the sidebar lists (`sidebar-groups.ts`). An open session sits in
 * Pinned or in its repository's folder; Working repeats the ones that are
 * working or waiting on the owner.
 */
export type SidebarGroups = {
  readonly pinned: readonly SessionSummary[];
  readonly working: readonly SessionSummary[];
  readonly folders: readonly SidebarFolder[];
  readonly archived: readonly SessionSummary[];
};

export type SeenRuns = ReadonlyMap<string, string>;

/** The folder that holds sessions started without a repository. */
export const NO_REPOSITORY_FOLDER = "(none)";
export const NO_REPOSITORY_NAME = "No repository";

function activityTime(row: Pick<SessionListRow, "lastActivityAt" | "createdAt">): number {
  const at = Date.parse(row.lastActivityAt ?? row.createdAt);
  return Number.isNaN(at) ? 0 : at;
}

function createdTime(row: Pick<SessionListRow, "createdAt">): number {
  const at = Date.parse(row.createdAt);
  return Number.isNaN(at) ? 0 : at;
}

function summaryOf(row: SessionListRow, pinned: boolean, activity: SessionActivity) {
  return {
    sessionId: row.sessionId,
    title: row.title ?? "Untitled session",
    activity,
    pinned,
    archived: row.state === "archived",
    runOpen: runOpen(row),
    runtime: isRuntimeId(row.runtime) ? row.runtime : null,
    repository: row.repositoryFullName,
    // The branch the session pushes to once it has one, else the one it started from.
    branch: row.taskBranch ?? row.baseBranch ?? null,
    lastActiveAt: activityTime(row),
    createdAt: createdTime(row),
  } satisfies SessionSummary;
}

/** A repository's own name, without its owner. */
export function folderName(key: string): string {
  return key === NO_REPOSITORY_FOLDER ? NO_REPOSITORY_NAME : key.slice(key.lastIndexOf("/") + 1);
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

/**
 * Orders sessions as the owner chose. Under "last active" the working ones
 * come first in the order they were created, not by their latest event, so
 * two sessions that are both streaming do not keep swapping places.
 */
export function sortSessions(
  sessions: readonly SessionSummary[],
  sort: SessionSort,
): readonly SessionSummary[] {
  const sorted = [...sessions];
  if (sort === "name") {
    return sorted.sort((a, b) => byName(a.title, b.title) || b.createdAt - a.createdAt);
  }
  if (sort === "newest") {
    return sorted.sort((a, b) => b.createdAt - a.createdAt);
  }
  return sorted.sort((a, b) => {
    const aWorking = a.activity.kind === "working";
    const bWorking = b.activity.kind === "working";
    if (aWorking !== bWorking) {
      return aWorking ? -1 : 1;
    }
    return aWorking ? b.createdAt - a.createdAt : b.lastActiveAt - a.lastActiveAt;
  });
}

/**
 * Orders folders as the owner chose. In their own order, a folder they have
 * not placed yet sits above the ones they have, newest activity first. Under
 * "last active" a folder with a working session comes first, by name, for the
 * reason `sortSessions` gives.
 */
export function sortFolders(
  folders: readonly SidebarFolder[],
  sort: FolderSort,
  order: readonly string[],
): readonly SidebarFolder[] {
  const sorted = [...folders];
  const lastActive = (a: SidebarFolder, b: SidebarFolder) => {
    if (a.working !== b.working) {
      return a.working ? -1 : 1;
    }
    return a.working ? byName(a.name, b.name) : b.lastActiveAt - a.lastActiveAt;
  };
  if (sort === "name") {
    return sorted.sort((a, b) => byName(a.name, b.name) || byName(a.key, b.key));
  }
  if (sort === "manual") {
    const place = new Map(order.map((key, index) => [key, index]));
    return sorted.sort((a, b) => {
      const aPlace = place.get(a.key);
      const bPlace = place.get(b.key);
      if (aPlace === undefined || bPlace === undefined) {
        return aPlace === bPlace ? lastActive(a, b) : aPlace === undefined ? -1 : 1;
      }
      return aPlace - bPlace;
    });
  }
  return sorted.sort(lastActive);
}

const NO_SEEN: SeenRuns = new Map();

export interface GroupOptions {
  /** How the owner arranged the sidebar; the defaults when absent. */
  readonly preferences?: SidebarPreferences;
  /** The run each session was last seen ending (`seen-runs.ts`). */
  readonly seen?: SeenRuns;
  /** The session on screen, which never shows a "not opened yet" mark. */
  readonly openSessionId?: string | null;
  /** What the owner typed into the search box: only sessions whose title holds it are listed. */
  readonly query?: string;
}

/** Whether a session's status mark says something: working, needs you, or finished and not opened. */
function marked(session: SessionSummary): boolean {
  return session.activity.kind !== "idle";
}

/**
 * The sidebar's contents. An open session is in exactly one of Pinned, its
 * repository's folder, or (archived) Archived; Working repeats the ones that
 * are working or waiting on the user, wherever else they sit, so they are
 * all in one place.
 */
export function groupSessions(
  rows: readonly SessionListRow[],
  {
    preferences = DEFAULT_SIDEBAR_PREFERENCES,
    seen = NO_SEEN,
    openSessionId = null,
    query = "",
  }: GroupOptions = {},
): SidebarGroups {
  const pins = new Set(preferences.pins);
  const needle = query.trim().toLowerCase();
  const pinned: SessionSummary[] = [];
  const working: SessionSummary[] = [];
  const archived: SessionSummary[] = [];
  const byFolder = new Map<string, SessionSummary[]>();
  for (const row of rows) {
    const activity = activityOf(row, seen.get(row.sessionId), row.sessionId === openSessionId);
    const summary = summaryOf(row, pins.has(row.sessionId), activity);
    if (needle.length > 0 && !summary.title.toLowerCase().includes(needle)) {
      continue;
    }
    if (summary.archived) {
      archived.push(summary);
      continue;
    }
    if (activity.kind === "working" || activity.kind === "needs_you") {
      working.push(summary);
    }
    if (summary.pinned) {
      pinned.push(summary);
      continue;
    }
    const key = summary.repository ?? NO_REPOSITORY_FOLDER;
    byFolder.set(key, [...(byFolder.get(key) ?? []), summary]);
  }
  const collapsed = new Set(preferences.collapsedFolders);
  const folders: SidebarFolder[] = [...byFolder].map(([key, sessions]) => ({
    key,
    name: folderName(key),
    repository: key === NO_REPOSITORY_FOLDER ? null : key,
    sessions: sortSessions(sessions, preferences.sessionSort),
    // A search opens every folder it finds something in.
    collapsed: needle.length === 0 && collapsed.has(key),
    marked: sessions.some(marked),
    working: sessions.some((session) => session.activity.kind === "working"),
    lastActiveAt: Math.max(...sessions.map((session) => session.lastActiveAt)),
  }));
  return {
    pinned: sortSessions(pinned, preferences.sessionSort),
    // Always newest first: this section is about what is happening now.
    working: [...working].sort((a, b) => b.lastActiveAt - a.lastActiveAt),
    folders: sortFolders(folders, preferences.folderSort, preferences.folderOrder),
    archived: sortSessions(archived, "last_active"),
  };
}

/** The folder order after `moved` is dropped where `target` sits: before it, or after it. */
export function reorderFolders(
  shown: readonly string[],
  moved: string,
  target: string,
  after: boolean,
): readonly string[] {
  if (moved === target || !shown.includes(moved) || !shown.includes(target)) {
    return shown;
  }
  const rest = shown.filter((key) => key !== moved);
  const at = rest.indexOf(target) + (after ? 1 : 0);
  return [...rest.slice(0, at), moved, ...rest.slice(at)];
}

/** "just now", "5m ago", "3h ago", "2d ago", then the date: when a session was last worked on. */
export function lastWorked(at: number, now: number = Date.now()): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days < 14) {
    return `${days}d ago`;
  }
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
