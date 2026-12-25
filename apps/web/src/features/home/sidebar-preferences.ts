/**
 * How the owner arranged the sidebar: pins, folder order, folded folders,
 * sorting, and which sections show. The account holds it, so it follows them
 * to another browser; this browser keeps a copy so the sidebar paints at once
 * and still works when the account cannot be reached.
 */

import {
  DEFAULT_SIDEBAR_PREFERENCES,
  parseSidebarPreferences,
  type SidebarPreferences,
} from "@oncue/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getSidebarPreferences, putSidebarPreferences } from "@/lib/api/sidebar-preferences";
import { readPins } from "./pins";

const PREFIX = "oncue.sidebar.";

/** How long changes gather before one write, so dragging or several quick choices send once. */
export const SAVE_DELAY_MS = 400;

function key(workspaceId: string): string {
  return `${PREFIX}${workspaceId}`;
}

/** This browser's copy, or `null` when it has none. Never throws. */
export function readCachedPreferences(workspaceId: string | null): SidebarPreferences | null {
  if (workspaceId === null) {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(key(workspaceId));
    return raw === null ? null : parseSidebarPreferences(JSON.parse(raw));
  } catch {
    // Blocked storage or a hand-edited value: no copy, never an error.
    return null;
  }
}

export function writeCachedPreferences(workspaceId: string, preferences: SidebarPreferences): void {
  try {
    window.localStorage.setItem(key(workspaceId), JSON.stringify(preferences));
  } catch {
    // A convenience here, never the source of truth.
  }
}

/**
 * What the sidebar starts from before the account answers: this browser's
 * copy, else the defaults with the pins this browser kept before pins moved
 * to the account.
 */
export function startingPreferences(workspaceId: string | null): SidebarPreferences {
  return (
    readCachedPreferences(workspaceId) ?? {
      ...DEFAULT_SIDEBAR_PREFERENCES,
      pins: [...readPins(workspaceId)],
    }
  );
}

/**
 * The account's answer, joined with this browser's: the account wins, except
 * that an account with nothing saved yet takes the pins this browser held, so
 * moving pins to the account loses none.
 */
export function joinPreferences(
  fromAccount: SidebarPreferences,
  local: SidebarPreferences,
): { readonly preferences: SidebarPreferences; readonly save: boolean } {
  const untouched = JSON.stringify(fromAccount) === JSON.stringify(DEFAULT_SIDEBAR_PREFERENCES);
  if (untouched && local.pins.length > 0) {
    return { preferences: { ...fromAccount, pins: local.pins }, save: true };
  }
  return { preferences: fromAccount, save: false };
}

export type UpdateSidebarPreferences = (
  change: (current: SidebarPreferences) => SidebarPreferences,
) => void;

export interface SidebarPreferencesApi {
  readonly read: typeof getSidebarPreferences;
  readonly write: typeof putSidebarPreferences;
}

const ACCOUNT: SidebarPreferencesApi = {
  read: getSidebarPreferences,
  write: putSidebarPreferences,
};

export function useSidebarPreferences(
  workspaceId: string | null,
  api: SidebarPreferencesApi = ACCOUNT,
): { readonly preferences: SidebarPreferences; readonly update: UpdateSidebarPreferences } {
  const [preferences, setPreferences] = useState(() => startingPreferences(workspaceId));
  // The latest value, for the delayed write and for changes made in one tick.
  const latest = useRef(preferences);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const save = useCallback(
    (next: SidebarPreferences) => {
      if (workspaceId === null) {
        return;
      }
      writeCachedPreferences(workspaceId, next);
      if (timer.current !== null) {
        clearTimeout(timer.current);
      }
      timer.current = setTimeout(() => {
        timer.current = null;
        void api.write(latest.current);
      }, SAVE_DELAY_MS);
    },
    [workspaceId, api],
  );

  useEffect(() => {
    const local = startingPreferences(workspaceId);
    latest.current = local;
    setPreferences(local);
    if (workspaceId === null) {
      return;
    }
    let current = true;
    void api.read().then((answer) => {
      // A change made while the read was out is newer than its answer.
      if (!current || answer.kind !== "read" || timer.current !== null) {
        return;
      }
      const joined = joinPreferences(answer.preferences, latest.current);
      latest.current = joined.preferences;
      setPreferences(joined.preferences);
      writeCachedPreferences(workspaceId, joined.preferences);
      if (joined.save) {
        save(joined.preferences);
      }
    });
    return () => {
      current = false;
    };
  }, [workspaceId, api, save]);

  // A pending write is sent when the page goes away rather than lost.
  useEffect(
    () => () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
        void api.write(latest.current);
      }
    },
    [api],
  );

  const update = useCallback<UpdateSidebarPreferences>(
    (change) => {
      const next = change(latest.current);
      latest.current = next;
      setPreferences(next);
      save(next);
    },
    [save],
  );

  return { preferences, update };
}

/** Adds or removes one entry of a list, keeping the others in order. */
export function toggled(list: readonly string[], entry: string): readonly string[] {
  return list.includes(entry) ? list.filter((other) => other !== entry) : [...list, entry];
}
