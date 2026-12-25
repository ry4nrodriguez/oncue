/**
 * The sessions list, kept as live as the web sidebar keeps it: the saved copy
 * first, then `GET /api/sessions` (a D1 read that wakes no session object) on
 * open, on pull, on return to the screen or the foreground, and, while the
 * list is on screen and the app in the foreground, whenever the workspace
 * socket says the list changed. While that socket is up the list is also read
 * every `FALLBACK_POLL_MS`, for a change it did not tell of; while it is down,
 * every `WORKING_POLL_MS` while some run is working and every `IDLE_POLL_MS`
 * while none is. Under a session screen, or in the background, there is no
 * socket and nothing is read; returning to the list reads at once.
 * Reads never overlap; one asked for mid-flight runs once afterwards.
 */
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  type ForegroundSignal,
  isWorking,
  type SeenRuns,
  type SessionListRow,
  type SetupState,
  type SidebarPreferences,
  type SocketFactory,
  type Timers,
} from "@oncue/client";
import { useWorkspaceChanges } from "@oncue/client/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { noteGitHubLogin } from "../account/github-picture";
import type { Api } from "../api/request";
import { listSessions, readMe, readSidebarPreferences } from "../api/routes";
import type { EventCache } from "../cache/cache";
import { phoneSocket, workspaceSocketPlatform } from "../platform/ports";
import { useServices } from "../services";
import type { ListProblem } from "./SessionListView";

/** The web sidebar's pace while something works (record 01 counts what it costs). */
export const WORKING_POLL_MS = 4000;

/** The slower read while nothing works, for a session started in the browser. */
export const IDLE_POLL_MS = 15_000;

/** The slow read that recovers a lost signal, as the web list's. */
export const FALLBACK_POLL_MS = 5 * 60_000;

export type SessionListState = {
  readonly rows: readonly SessionListRow[] | null;
  readonly preferences: SidebarPreferences;
  readonly seen: SeenRuns;
  readonly setup: SetupState | null;
  readonly problem: ListProblem;
  readonly refreshing: boolean;
};

export function pollDelayFor(rows: readonly SessionListRow[] | null, live = false): number {
  if (live && rows !== null) {
    return FALLBACK_POLL_MS;
  }
  return rows?.some(isWorking) === true ? WORKING_POLL_MS : IDLE_POLL_MS;
}

export function useSessionList(deps: {
  readonly api: Api;
  readonly cache: EventCache;
  readonly foreground: ForegroundSignal;
  readonly timers: Timers;
  readonly isOffline: () => boolean;
  /** Whether the list is the screen on show; under a session screen it reads nothing. */
  readonly visible: boolean;
  /** Opens the workspace socket; a test passes a fake. */
  readonly createSocket?: SocketFactory;
}): SessionListState & {
  /** A pull: shows the spinner until the answer. */
  readonly refresh: () => void;
  /** A quiet read, as on returning to the screen. */
  readonly reload: () => void;
} {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const [state, setState] = useState<SessionListState>({
    rows: null,
    preferences: DEFAULT_SIDEBAR_PREFERENCES,
    seen: new Map(),
    setup: null,
    problem: null,
    refreshing: false,
  });
  const [attempts, setAttempts] = useState(0);
  const [foreground, setForeground] = useState(() => !deps.foreground.isBackground());
  const inFlight = useRef(false);
  const again = useRef<boolean | null>(null);
  const mounted = useRef(true);
  const answered = useRef(false);

  /** `full` reads the account and preferences too: on open, on pull, on return. */
  const load = useCallback((full: boolean) => {
    if (inFlight.current) {
      again.current = (again.current ?? false) || full;
      return;
    }
    inFlight.current = true;
    const { api, cache } = depsRef.current;
    void (async () => {
      const [list, me, preferences] = await Promise.all([
        listSessions(api),
        full ? readMe(api) : Promise.resolve(null),
        full ? readSidebarPreferences(api) : Promise.resolve(null),
      ]);
      if (list.kind === "listed") {
        await cache.writeSessions(list.sessions).catch(() => undefined);
      }
      if (me?.kind === "allowed") {
        noteGitHubLogin(me.githubLogin);
      }
      const seen = await cache.readSeenRuns().catch(() => null);
      inFlight.current = false;
      if (!mounted.current) {
        return;
      }
      if (list.kind === "listed") {
        answered.current = true;
      }
      setState((current) => ({
        rows: list.kind === "listed" ? list.sessions : current.rows,
        preferences: preferences?.kind === "read" ? preferences.preferences : current.preferences,
        seen: seen ?? current.seen,
        setup: me?.kind === "allowed" ? me.setup : current.setup,
        problem:
          me?.kind === "blocked"
            ? "blocked"
            : list.kind === "unreachable"
              ? depsRef.current.isOffline()
                ? "offline"
                : "unreachable"
              : null,
        refreshing: false,
      }));
      setAttempts((count) => count + 1);
      const next = again.current;
      again.current = null;
      if (next !== null) {
        load(next);
      }
    })();
  }, []);

  // The saved list first, unless an answer has already come.
  useEffect(() => {
    mounted.current = true;
    const { cache } = depsRef.current;
    void Promise.all([cache.readSessions(), cache.readSeenRuns()]).then(
      ([rows, seen]) => {
        if (mounted.current && !answered.current) {
          setState((current) => ({ ...current, rows: current.rows ?? rows, seen }));
        }
      },
      () => undefined,
    );
    load(true);
    return () => {
      mounted.current = false;
    };
  }, [load]);

  useEffect(
    () =>
      depsRef.current.foreground.subscribe(
        () => {
          setForeground(true);
          if (depsRef.current.visible) {
            load(true);
          }
        },
        () => setForeground(false),
      ),
    [load],
  );

  const services = useServices();
  const { live } = useWorkspaceChanges({
    key: services.config.origin,
    enabled: foreground && deps.visible,
    platform: workspaceSocketPlatform(services, deps.timers, deps.createSocket ?? phoneSocket),
    onRead: () => load(false),
  });

  const delay = foreground && deps.visible ? pollDelayFor(state.rows, live) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempts` re-arms the timer after every read.
  useEffect(() => {
    if (delay === null) {
      return;
    }
    const { timers } = depsRef.current;
    const timer = timers.setTimer(() => load(false), delay);
    return () => timers.clearTimer(timer);
  }, [delay, attempts, load]);

  const refresh = useCallback(() => {
    setState((current) => ({ ...current, refreshing: true }));
    load(true);
  }, [load]);
  const reload = useCallback(() => load(true), [load]);

  return { ...state, refresh, reload };
}
