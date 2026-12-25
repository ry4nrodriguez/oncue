/**
 * The sidebar's `GET /api/sessions` list, read from D1 (never by waking a
 * session object): on mount, identity revalidation, route change, focus, and
 * visibility; when the open session's run changes; and when the workspace
 * socket says the list changed, on this device or another. `pollDelayFor` is
 * the timer behind that: `FALLBACK_POLL_MS`, for a change the socket did not
 * tell of, and while the socket is down the paces from before there was one.
 * Requests never overlap; one asked for mid-flight runs once afterwards.
 */

import type { SessionListRow } from "@oncue/client";
import { isWorking, KEEPALIVE_INTERVAL_MS, KEEPALIVE_TIMEOUT_MS } from "@oncue/client";
import { useWorkspaceChanges } from "@oncue/client/react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { listSessions } from "@/lib/api/sessions";
import { browserNetwork, browserSocket, browserTimers } from "@/lib/platform";

export const WORKING_POLL_MS = 4000;
/** A hidden tab's slower read, for its badge; record 01 counts what it costs. */
export const HIDDEN_POLL_MS = 30_000;
/** The slow read that recovers a lost signal; record 01 counts what it costs. */
export const FALLBACK_POLL_MS = 5 * 60_000;

/**
 * How long to wait before the next read, or `null` for none. A hidden tab
 * reads only while some run is working, for its badge; `live` says the socket
 * is telling of changes.
 */
export function pollDelayFor(
  rows: readonly SessionListRow[] | null,
  hidden = false,
  live = false,
): number | null {
  if (rows === null) {
    return null;
  }
  const working = rows.some(isWorking);
  if (!working && hidden) {
    return null;
  }
  if (!working || live) {
    return FALLBACK_POLL_MS;
  }
  return hidden ? HIDDEN_POLL_MS : WORKING_POLL_MS;
}

function tabVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/**
 * `key` changes when the list must be read from scratch (another workspace);
 * `trigger` changes when the list on screen should be read again (a
 * navigation, an identity revision). `rows` is `null` until the first answer
 * for this key.
 */
export function useSessionList(
  key: string,
  trigger: string,
): {
  readonly rows: readonly SessionListRow[] | null;
  readonly refresh: (delayMs?: number) => void;
} {
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly rows: readonly SessionListRow[];
  } | null>(null);
  // Bumped after every attempt, answered or not, so the poll re-arms even
  // when a read failed and the rows did not change.
  const [attempts, setAttempts] = useState(0);
  const keyRef = useRef(key);
  keyRef.current = key;
  const inFlight = useRef(false);
  const again = useRef(false);
  const mounted = useRef(true);

  const load = useCallback(() => {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    const askedFor = keyRef.current;
    void listSessions().then((result) => {
      inFlight.current = false;
      if (!mounted.current) {
        return;
      }
      // Discard an answer for a key that has since changed.
      if (result.kind === "listed" && askedFor === keyRef.current) {
        setLoaded({ key: askedFor, rows: result.sessions });
      }
      setAttempts((count) => count + 1);
      if (again.current) {
        again.current = false;
        load();
      }
    });
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key and the trigger are triggers, not inputs.
  useEffect(() => {
    load();
  }, [key, trigger, load]);

  const { live, probe } = useWorkspaceChanges({
    key,
    enabled: true,
    platform: {
      createSocket: browserSocket,
      origin: window.location.origin,
      timers: browserTimers,
      network: browserNetwork,
      keepalive: { intervalMs: KEEPALIVE_INTERVAL_MS, timeoutMs: KEEPALIVE_TIMEOUT_MS },
    },
    onRead: load,
    // A hidden tab shows only its badge, which no activity line changes.
    wantsSoon: tabVisible,
  });

  const [hidden, setHidden] = useState(() => !tabVisible());
  useEffect(() => {
    const onVisible = () => {
      setHidden(!tabVisible());
      if (tabVisible()) {
        load();
        probe();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [load, probe]);

  const rows = loaded?.key === key ? loaded.rows : null;
  const delay = pollDelayFor(rows, hidden, live);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempts` re-arms the timer after every read.
  useEffect(() => {
    if (delay === null) {
      return;
    }
    const timer = window.setTimeout(() => {
      // A tab hidden since this timer was set moves to the slower pace first.
      if (!hidden && !tabVisible()) {
        setHidden(true);
        return;
      }
      load();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [delay, attempts, load, hidden]);

  const pending = useRef<number | null>(null);
  const refresh = useCallback(
    (delayMs = 0) => {
      if (pending.current !== null) {
        window.clearTimeout(pending.current);
      }
      pending.current = window.setTimeout(() => {
        pending.current = null;
        load();
      }, delayMs);
    },
    [load],
  );
  useEffect(
    () => () => {
      if (pending.current !== null) {
        window.clearTimeout(pending.current);
      }
    },
    [],
  );

  return { rows, refresh };
}

/** What archiving answered, as the menu needs it. */
export type ArchiveOutcome =
  | { readonly kind: "done" }
  /** A run is open; the user is asked before it is cancelled. */
  | { readonly kind: "run_open" }
  | { readonly kind: "error"; readonly message: string };

/**
 * What a session's screen and its sidebar menu ask of the shell: the list is
 * read again soon after a run changes, and a run that ended on screen is
 * marked seen; archiving, restoring, and deleting update the list at once.
 */
export interface SessionListActions {
  readonly runChanged: (sessionId: string, run: { runId: string; ended: boolean } | null) => void;
  /** A card opened or closed on the open session, which changes its "needs you" (record 17). */
  readonly waitingChanged?: () => void;
  readonly archive: (sessionId: string, cancelOpenRun: boolean) => Promise<ArchiveOutcome>;
  /** Resolves to null once restored, or the sentence to show. */
  readonly unarchive: (sessionId: string) => Promise<string | null>;
  /** Resolves to null once the session is closed and queued for erasure, or the sentence to show. */
  readonly remove: (sessionId: string) => Promise<string | null>;
}

const NO_SHELL = "This screen can't change sessions.";

const NO_ACTIONS: SessionListActions = {
  runChanged: () => {},
  waitingChanged: () => {},
  archive: async () => ({ kind: "error", message: NO_SHELL }),
  unarchive: async () => NO_SHELL,
  remove: async () => NO_SHELL,
};

export const SessionListContext = createContext<SessionListActions>(NO_ACTIONS);

export function useSessionListActions(): SessionListActions {
  return useContext(SessionListContext);
}

/**
 * The list as the shell shows it: sessions deleted here are gone at once, and
 * an archive or restore made here shows before the next read confirms it.
 * Each override lapses once the server's rows agree.
 */
export function applyLocalChanges(
  rows: readonly SessionListRow[],
  removed: ReadonlySet<string>,
  states: ReadonlyMap<string, SessionListRow["state"]>,
): readonly SessionListRow[] {
  if (removed.size === 0 && states.size === 0) {
    return rows;
  }
  return rows
    .filter((row) => !removed.has(row.sessionId))
    .map((row) => {
      const state = states.get(row.sessionId);
      return state === undefined || state === row.state ? row : { ...row, state };
    });
}

/** The overrides still needed once the server's rows arrive: any the server already agrees with lapse. */
export function settleLocalChanges(
  rows: readonly SessionListRow[],
  removed: ReadonlySet<string>,
  states: ReadonlyMap<string, SessionListRow["state"]>,
): {
  readonly removed: ReadonlySet<string>;
  readonly states: ReadonlyMap<string, SessionListRow["state"]>;
} {
  const listed = new Map(rows.map((row) => [row.sessionId, row.state]));
  const stillRemoved = new Set([...removed].filter((sessionId) => listed.has(sessionId)));
  const stillStated = new Map(
    [...states].filter(([sessionId, state]) => listed.get(sessionId) !== state),
  );
  return {
    removed: stillRemoved.size === removed.size ? removed : stillRemoved,
    states: stillStated.size === states.size ? states : stillStated,
  };
}
