/**
 * The light and dark switch the development gallery and its sheet share, so
 * the system sheet opened from the gallery draws in the scheme being reviewed.
 */
import { useSyncExternalStore } from "react";
import type { Scheme } from "../../theme/theme";

let pinned: Scheme | null = null;
const listeners = new Set<() => void>();

export function setGalleryScheme(scheme: Scheme | null): void {
  pinned = scheme;
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const read = () => pinned;

export function useGalleryScheme(): Scheme | null {
  return useSyncExternalStore(subscribe, read, read);
}
