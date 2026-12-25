// The shape, defaults, and bounds of a workspace's sidebar preferences. Pure:
// the route and the store both go through here, so a value is checked the
// same way whether it arrives from a browser or from a stored row.

import { isPlainObject } from "../broker/providers/adapter";
import { safeJsonParse } from "../json";

export const FOLDER_SORTS = ["manual", "last_active", "name"] as const;
export type FolderSort = (typeof FOLDER_SORTS)[number];

export const SESSION_SORTS = ["last_active", "newest", "name"] as const;
export type SessionSort = (typeof SESSION_SORTS)[number];

export interface SidebarPreferences {
  /** Repository full names, in the person's own order. */
  readonly folderOrder: readonly string[];
  /** Repository full names of the folders folded shut. */
  readonly collapsedFolders: readonly string[];
  readonly folderSort: FolderSort;
  readonly sessionSort: SessionSort;
  readonly showWorking: boolean;
  readonly showArchived: boolean;
  /** Pinned session ids. */
  readonly pins: readonly string[];
}

export const DEFAULT_SIDEBAR_PREFERENCES: SidebarPreferences = {
  folderOrder: [],
  collapsedFolders: [],
  folderSort: "last_active",
  sessionSort: "last_active",
  showWorking: true,
  showArchived: false,
  pins: [],
};

/** A list over its bound is refused, never cut short, so a save is all or nothing. */
export const SIDEBAR_LIMITS = { folders: 200, folderChars: 200, pins: 500, pinChars: 100 } as const;

export type SidebarPreferencesField = keyof SidebarPreferences;

/** The `reason` a refused field is named by, in the routes' usual spelling. */
const REASONS: Readonly<Record<SidebarPreferencesField, string>> = {
  folderOrder: "folder_order",
  collapsedFolders: "collapsed_folders",
  folderSort: "folder_sort",
  sessionSort: "session_sort",
  showWorking: "show_working",
  showArchived: "show_archived",
  pins: "pins",
};

/** Null when the list is not one, is over `maxEntries`, or holds anything but a string of 1 to `maxChars`. */
function stringList(value: unknown, maxEntries: number, maxChars: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxEntries) {
    return null;
  }
  const kept = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > maxChars) {
      return null;
    }
    kept.add(entry);
  }
  // A set keeps first insertion order, so a repeat leaves the first where it was.
  return [...kept];
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

const PARSERS: {
  readonly [K in SidebarPreferencesField]: (value: unknown) => SidebarPreferences[K] | null;
} = {
  folderOrder: (value) => stringList(value, SIDEBAR_LIMITS.folders, SIDEBAR_LIMITS.folderChars),
  collapsedFolders: (value) =>
    stringList(value, SIDEBAR_LIMITS.folders, SIDEBAR_LIMITS.folderChars),
  folderSort: (value) => oneOf(value, FOLDER_SORTS),
  sessionSort: (value) => oneOf(value, SESSION_SORTS),
  showWorking: flag,
  showArchived: flag,
  pins: (value) => stringList(value, SIDEBAR_LIMITS.pins, SIDEBAR_LIMITS.pinChars),
};

/**
 * Builds the complete object from `source`, key by key: an absent field takes
 * its default, an unknown key is never read, and a field that does not parse
 * takes its default and is named in `refused`.
 */
function build(source: Record<string, unknown>): {
  readonly preferences: SidebarPreferences;
  readonly refused: readonly string[];
} {
  const refused: string[] = [];
  const take = <K extends SidebarPreferencesField>(key: K): SidebarPreferences[K] => {
    // Own keys only, so nothing inherited is ever read as a preference.
    const raw = Object.hasOwn(source, key) ? source[key] : undefined;
    if (raw === undefined) {
      return DEFAULT_SIDEBAR_PREFERENCES[key];
    }
    const parsed = PARSERS[key](raw);
    if (parsed === null) {
      refused.push(REASONS[key]);
      return DEFAULT_SIDEBAR_PREFERENCES[key];
    }
    return parsed;
  };
  const preferences: SidebarPreferences = {
    folderOrder: take("folderOrder"),
    collapsedFolders: take("collapsedFolders"),
    folderSort: take("folderSort"),
    sessionSort: take("sessionSort"),
    showWorking: take("showWorking"),
    showArchived: take("showArchived"),
    pins: take("pins"),
  };
  return { preferences, refused };
}

export type NormaliseSidebarPreferencesResult =
  | { readonly ok: true; readonly preferences: SidebarPreferences }
  | { readonly ok: false; readonly reason: string };

/**
 * What a browser sent, checked strictly: the first field of the wrong type or
 * over its bound refuses the whole object, so nothing is saved half-read.
 */
export function normaliseSidebarPreferences(input: unknown): NormaliseSidebarPreferencesResult {
  if (!isPlainObject(input)) {
    return { ok: false, reason: "preferences" };
  }
  const { preferences, refused } = build(input);
  const [reason] = refused;
  return reason === undefined ? { ok: true, preferences } : { ok: false, reason };
}

/**
 * A stored row's `preferences`, read leniently: a row that is not JSON, not an
 * object, or written by an older or newer shape still reads, with the default
 * for whatever is missing or invalid, so a stored record never fails a request.
 */
export function readStoredSidebarPreferences(stored: unknown): SidebarPreferences {
  if (typeof stored !== "string") {
    return DEFAULT_SIDEBAR_PREFERENCES;
  }
  const parsed = safeJsonParse(stored);
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    return DEFAULT_SIDEBAR_PREFERENCES;
  }
  return build(parsed.value).preferences;
}
