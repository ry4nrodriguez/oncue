/**
 * The workspace's model keys as the session screen needs them (record 15):
 * the working ones, and those that stopped working and can be replaced. Read
 * from `GET /api/me` when the screen opens, again when a run pauses on its
 * model (a rejected key changes the list), when the app returns to the
 * foreground, and every 10 seconds while the screen waits on a key being
 * replaced elsewhere. Each read is one D1 query that wakes no session object.
 */
import type { InactiveModelConnection, ModelConnectionSummary } from "@oncue/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { readMe } from "../../api/routes";
import type { Services } from "../../services";

export const KEY_WAIT_READ_MS = 10_000;

export type ModelKeys = {
  /** Null until the first read answers. */
  readonly active: readonly ModelConnectionSummary[] | null;
  readonly inactive: readonly InactiveModelConnection[];
  /** Counts the reads that answered, so a screen can tell a read made since something happened. */
  readonly revision: number;
  readonly refresh: () => void;
};

export function useModelKeys(services: Services, waitingOnKey: boolean): ModelKeys {
  const [state, setState] = useState<{
    readonly active: readonly ModelConnectionSummary[] | null;
    readonly inactive: readonly InactiveModelConnection[];
    readonly revision: number;
  }>({ active: null, inactive: [], revision: 0 });
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const refresh = useCallback(() => {
    void readMe(services.api).then(
      (result) => {
        if (!live.current || result.kind !== "allowed" || result.setup.kind !== "ready") {
          return;
        }
        const { modelConnections, inactiveModelConnections } = result.setup;
        setState((current) => ({
          active: modelConnections,
          inactive: inactiveModelConnections ?? [],
          revision: current.revision + 1,
        }));
      },
      () => undefined,
    );
  }, [services]);

  useEffect(() => {
    refresh();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        refresh();
      }
    });
    return () => subscription.remove();
  }, [refresh]);

  useEffect(() => {
    if (!waitingOnKey) {
      return;
    }
    const timer = setInterval(refresh, KEY_WAIT_READ_MS);
    return () => clearInterval(timer);
  }, [waitingOnKey, refresh]);

  return { ...state, refresh };
}
