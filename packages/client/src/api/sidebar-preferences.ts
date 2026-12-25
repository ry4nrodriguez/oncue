/**
 * The client's copy of the `/api/sidebar-preferences` contract: how the
 * owner arranged the sidebar, kept on their account so it follows them to
 * another device. A defensive parser that never throws; the Worker validates
 * every write again.
 */

export const FOLDER_SORTS = ["manual", "last_active", "name"] as const;
export type FolderSort = (typeof FOLDER_SORTS)[number];

export const SESSION_SORTS = ["last_active", "newest", "name"] as const;
export type SessionSort = (typeof SESSION_SORTS)[number];

export interface SidebarPreferences {
  /** Repository full names in the owner's order; a folder not listed sits above the ones that are. */
  readonly folderOrder: readonly string[];
  /** The folders the owner folded shut. */
  readonly collapsedFolders: readonly string[];
  readonly folderSort: FolderSort;
  readonly sessionSort: SessionSort;
  /** Whether the Working section is shown. */
  readonly showWorking: boolean;
  /** Whether archived sessions are listed. */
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

/** The Worker's bounds, so the app never sends a list it would refuse. */
export const SIDEBAR_LIMITS = { folders: 200, folderChars: 200, pins: 500, pinChars: 100 } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function strings(value: unknown, max: number, maxChars: number): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const kept = new Set<string>();
  for (const entry of value) {
    if (typeof entry === "string" && entry.length > 0 && entry.length <= maxChars) {
      kept.add(entry);
    }
    if (kept.size === max) {
      break;
    }
  }
  return [...kept];
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

/**
 * Pure. Never throws. Anything missing or unreadable takes its default, so a
 * cached copy from an older build and a newer Worker's extra fields both read.
 */
export function parseSidebarPreferences(value: unknown): SidebarPreferences {
  if (!isRecord(value)) {
    return DEFAULT_SIDEBAR_PREFERENCES;
  }
  return {
    folderOrder: strings(value.folderOrder, SIDEBAR_LIMITS.folders, SIDEBAR_LIMITS.folderChars),
    collapsedFolders: strings(
      value.collapsedFolders,
      SIDEBAR_LIMITS.folders,
      SIDEBAR_LIMITS.folderChars,
    ),
    folderSort: oneOf(value.folderSort, FOLDER_SORTS, DEFAULT_SIDEBAR_PREFERENCES.folderSort),
    sessionSort: oneOf(value.sessionSort, SESSION_SORTS, DEFAULT_SIDEBAR_PREFERENCES.sessionSort),
    showWorking:
      typeof value.showWorking === "boolean"
        ? value.showWorking
        : DEFAULT_SIDEBAR_PREFERENCES.showWorking,
    showArchived:
      typeof value.showArchived === "boolean"
        ? value.showArchived
        : DEFAULT_SIDEBAR_PREFERENCES.showArchived,
    pins: strings(value.pins, SIDEBAR_LIMITS.pins, SIDEBAR_LIMITS.pinChars),
  };
}

export type SidebarPreferencesResult =
  | { readonly kind: "read"; readonly preferences: SidebarPreferences }
  /** No answer, a refusal, or a Worker that has no such route: the device's own copy stands. */
  | { readonly kind: "unavailable" };

/** Pure. Never throws. */
export function parseSidebarPreferencesResponse(
  status: number,
  body: unknown,
): SidebarPreferencesResult {
  if (status !== 200 || !isRecord(body) || !isRecord(body.preferences)) {
    return { kind: "unavailable" };
  }
  return { kind: "read", preferences: parseSidebarPreferences(body.preferences) };
}
