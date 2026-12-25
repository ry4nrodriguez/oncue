/**
 * Where a browser kept pinned sessions before pins moved to the account
 * (`sidebar-preferences.ts`). Still read once, so those pins are carried over.
 */
const PREFIX = "oncue.pins.";
const EMPTY: ReadonlySet<string> = new Set();

function key(workspaceId: string): string {
  return `${PREFIX}${workspaceId}`;
}

export function readPins(workspaceId: string | null): ReadonlySet<string> {
  if (workspaceId === null) {
    return EMPTY;
  }
  try {
    const raw = window.localStorage.getItem(key(workspaceId));
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return new Set(
      Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [],
    );
  } catch {
    // Blocked storage or a hand-edited value: no pins, never an error.
    return EMPTY;
  }
}

export function writePins(workspaceId: string, pins: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(key(workspaceId), JSON.stringify([...pins]));
  } catch {
    // Storage is a convenience here, never a source of truth.
  }
}
