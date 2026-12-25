/**
 * Record 13's session sidebar: New session, search and the filter at the top,
 * then Pinned, Working, one folder per repository, and Archived when asked
 * for. Hovering the screen edge opens it, clicking the toggle pins it, and
 * the right edge resizes it.
 */

import type { SidebarGroups } from "@oncue/client";
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  reorderFolders,
  type SessionSummary,
  type SidebarPreferences,
} from "@oncue/client";
import { ChevronDown, PanelLeft, Plus, Search, X } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router";
import { Wordmark } from "@/components/brand/Wordmark";
import { UserMenu } from "@/features/auth/UserMenu";
import { cn } from "@/lib/utils";
import { SessionRow } from "./SessionRow";
import { SidebarFilter } from "./SidebarFilter";
import { FolderSection } from "./SidebarFolder";
import { SidebarMenuContext, useSidebarMenuHost } from "./sidebar-menu";
import { toggled, type UpdateSidebarPreferences } from "./sidebar-preferences";
import { ThemeToggle } from "./ThemeToggle";

export type { SessionSummary, SidebarFolder } from "@oncue/client";

export const EMPTY_GROUPS: SidebarGroups = { pinned: [], working: [], folders: [], archived: [] };

export const MIN_WIDTH = 200;
export const MAX_WIDTH = 420;

const HEADING =
  "flex w-full items-center justify-between rounded-md px-2 py-1 font-medium text-[11px] text-faint uppercase tracking-wide";

function Group({
  label,
  sessions,
  className,
  onTogglePin,
  defaultOpen = true,
}: {
  label: string;
  sessions: readonly SessionSummary[];
  className?: string | undefined;
  onTogglePin?: ((sessionId: string) => void) | undefined;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (sessions.length === 0) {
    return null;
  }

  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className={cn(HEADING, "transition-colors hover:bg-hover hover:text-muted-foreground")}
      >
        {label}
        <ChevronDown
          className={cn("size-3.5 transition-transform duration-200", open ? "" : "-rotate-90")}
          aria-hidden="true"
        />
      </button>
      {open ? (
        <div className="mt-0.5 space-y-0.5">
          {sessions.map((session) => (
            <SessionRow key={session.sessionId} session={session} onTogglePin={onTogglePin} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function Sidebar({
  pinned,
  width,
  groups,
  onToggle,
  onResizeStart,
  onTogglePin,
  preferences = DEFAULT_SIDEBAR_PREFERENCES,
  onPreferencesChange,
  query = "",
  onQueryChange,
}: {
  pinned: boolean;
  width: number;
  groups: SidebarGroups;
  onToggle: () => void;
  onResizeStart: (event: React.MouseEvent) => void;
  /** Pins or unpins a session from its row's menu; absent where nothing can remember a pin. */
  onTogglePin?: ((sessionId: string) => void) | undefined;
  /** How the owner arranged the sidebar. */
  preferences?: SidebarPreferences;
  /** Absent where nothing can remember an arrangement: folders then only fold for now. */
  onPreferencesChange?: UpdateSidebarPreferences | undefined;
  /** The search box's text; the caller lists only what matches it. */
  query?: string;
  onQueryChange?: ((query: string) => void) | undefined;
}) {
  // An open menu holds the sidebar revealed: the menu is portaled, so the
  // pointer inside it is not hovering the rail (`sidebar-menu.ts`).
  const { host: menuHost, menuOpen } = useSidebarMenuHost(pinned);
  const [searching, setSearching] = useState(false);
  const searchBox = useRef<HTMLInputElement | null>(null);
  // Folds made where nothing remembers them still fold, until the page reloads.
  const [localFolds, setLocalFolds] = useState<readonly string[]>([]);

  const shownKeys = groups.folders.map((folder) => folder.key);
  const toggleFolder = (key: string) => {
    if (onPreferencesChange === undefined) {
      setLocalFolds((current) => toggled(current, key));
    } else {
      onPreferencesChange((current) => ({
        ...current,
        collapsedFolders: toggled(current.collapsedFolders, key),
      }));
    }
  };
  // Any move makes the order the owner's own, starting from what is on screen.
  const placeFolders = (order: readonly string[]) =>
    onPreferencesChange?.((current) => ({ ...current, folderSort: "manual", folderOrder: order }));
  const closeSearch = () => {
    setSearching(false);
    onQueryChange?.("");
  };
  const sections = [
    groups.pinned.length > 0,
    preferences.showWorking && groups.working.length > 0,
    groups.folders.length > 0,
  ];
  const before = (index: number) => sections.slice(0, index).some(Boolean);

  return (
    <SidebarMenuContext.Provider value={menuHost}>
      <div className="group/rail absolute inset-y-0 left-0 z-40 w-3">
        <aside
          data-testid="sidebar"
          data-revealed={pinned || menuOpen ? "true" : undefined}
          style={{ width }}
          className={cn(
            "absolute inset-y-0 left-0 flex flex-col border-border border-r bg-panel transition-transform duration-200 ease-out",
            pinned
              ? "translate-x-0"
              : "-translate-x-full shadow-[0_0_40px_-8px_rgb(0_0_0/18%)] group-hover/rail:translate-x-0",
            !pinned && menuOpen ? "translate-x-0" : null,
          )}
        >
          <div className="flex h-12 shrink-0 items-center justify-between pr-2 pl-3">
            {/* The home screen's fire-field letterforms, small and still (`@oncue/client` `wordmark-bitmap.ts`). */}
            <Wordmark cell={2} className="text-text" />
            <button
              type="button"
              aria-label={pinned ? "Unpin sidebar" : "Pin sidebar open"}
              aria-pressed={pinned}
              onClick={onToggle}
              className="flex size-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-text"
            >
              <PanelLeft className="size-[18px]" aria-hidden="true" />
            </button>
          </div>

          <div className="flex items-center gap-0.5 px-2">
            <Link
              to="/"
              className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] text-text transition-colors hover:bg-hover"
            >
              <Plus className="size-[15px] shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">New session</span>
            </Link>
            {onQueryChange === undefined ? null : (
              <button
                type="button"
                aria-label="Search sessions"
                aria-expanded={searching}
                title="Search sessions"
                data-testid="sidebar-search-toggle"
                onClick={() => {
                  if (searching) {
                    closeSearch();
                  } else {
                    setSearching(true);
                    // After the box is on the page.
                    requestAnimationFrame(() => searchBox.current?.focus());
                  }
                }}
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-text",
                  searching && "bg-hover text-text",
                )}
              >
                <Search className="size-[15px]" aria-hidden="true" />
              </button>
            )}
            {onPreferencesChange === undefined ? null : (
              <SidebarFilter preferences={preferences} onChange={onPreferencesChange} />
            )}
          </div>

          {searching && onQueryChange !== undefined ? (
            <div className="relative mt-1.5 px-2">
              <input
                ref={searchBox}
                type="search"
                value={query}
                onChange={(event) => onQueryChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    closeSearch();
                  }
                }}
                placeholder="Search sessions"
                aria-label="Search sessions by name"
                data-testid="sidebar-search"
                className="w-full rounded-md border border-border bg-transparent py-1 pr-7 pl-2 text-[13px] text-text outline-none placeholder:text-faint focus:border-accent [&::-webkit-search-cancel-button]:hidden"
              />
              <button
                type="button"
                aria-label="Close search"
                onClick={closeSearch}
                className="absolute top-1/2 right-3 flex size-5 -translate-y-1/2 items-center justify-center rounded text-faint hover:text-text"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <div className="scroll-pill mt-3 flex-1 overflow-y-auto px-2 pb-2">
            <Group label="Pinned" sessions={groups.pinned} onTogglePin={onTogglePin} />
            {preferences.showWorking ? (
              <Group
                label="Working"
                sessions={groups.working}
                className={before(1) ? "mt-4" : undefined}
                onTogglePin={onTogglePin}
              />
            ) : null}
            {groups.folders.length === 0 ? null : (
              <div className={before(2) ? "mt-4" : undefined} data-testid="sidebar-folders">
                <p className={HEADING}>Repositories</p>
                <div className="mt-0.5 space-y-0.5">
                  {groups.folders.map((folder, index) => (
                    <FolderSection
                      key={folder.key}
                      folder={
                        onPreferencesChange === undefined && localFolds.includes(folder.key)
                          ? { ...folder, collapsed: true }
                          : folder
                      }
                      onToggle={() => toggleFolder(folder.key)}
                      onTogglePin={onTogglePin}
                      moves={
                        onPreferencesChange === undefined
                          ? undefined
                          : {
                              canMoveUp: index > 0,
                              canMoveDown: index < shownKeys.length - 1,
                              onMove: (direction) => {
                                const target = shownKeys[index + (direction === "up" ? -1 : 1)];
                                if (target !== undefined) {
                                  placeFolders(
                                    reorderFolders(
                                      shownKeys,
                                      folder.key,
                                      target,
                                      direction === "down",
                                    ),
                                  );
                                }
                              },
                              onDrop: (moved, after) =>
                                placeFolders(reorderFolders(shownKeys, moved, folder.key, after)),
                            }
                      }
                    />
                  ))}
                </div>
              </div>
            )}
            {query.trim().length > 0 &&
            groups.pinned.length === 0 &&
            groups.folders.length === 0 &&
            (!preferences.showArchived || groups.archived.length === 0) ? (
              <p className="px-2 py-1.5 text-[13px] text-faint" data-testid="sidebar-no-match">
                No session matches.
              </p>
            ) : null}
            {/* Out of the way until asked for in the filter (record 13). */}
            {preferences.showArchived ? (
              <Group
                label="Archived"
                sessions={groups.archived}
                className={sections.some(Boolean) ? "mt-4" : undefined}
                defaultOpen={query.trim().length > 0}
              />
            ) : null}
          </div>

          <div className="flex items-center gap-1 border-border border-t px-2 py-2">
            <UserMenu />
            <ThemeToggle />
          </div>

          <button
            type="button"
            aria-label="Resize sidebar"
            onMouseDown={onResizeStart}
            className="absolute inset-y-0 right-0 w-1 cursor-col-resize bg-transparent transition-colors hover:bg-border"
          />
        </aside>
      </div>
    </SidebarMenuContext.Provider>
  );
}
