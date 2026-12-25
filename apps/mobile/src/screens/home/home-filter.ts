/**
 * The home list's filter, kept outside the screen so the side menu can choose
 * one ("Needs you") and go back to the list it sits over, with no route
 * parameter to reconcile with the list's own pills.
 */
import { useSyncExternalStore } from "react";
import type { ListFilter } from "../../sessions/SessionListView";

let current: ListFilter = "all";
const listeners = new Set<() => void>();

export function setHomeFilter(next: ListFilter): void {
  if (next === current) {
    return;
  }
  current = next;
  for (const listener of listeners) {
    listener();
  }
}

export function homeFilter(): ListFilter {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHomeFilter(): ListFilter {
  return useSyncExternalStore(subscribe, homeFilter, homeFilter);
}
