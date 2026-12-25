/**
 * The composer's choice of outside connections (record 06, "Tool
 * connections"). On Home the choice is held here until the session is
 * created, preselected from the repository's default; in a session it is the
 * object's own, read and set over HTTP. Nothing here is a permission: the
 * Worker checks every id it is sent.
 */

import {
  type ConnectionChoicesResult,
  choicesStillListed,
  connectionLabel,
  type ListToolConnectionsResult,
  pickableConnections,
  SESSION_CONNECTION_COPY,
  type SessionConnectionChoice,
  toggleChoice,
} from "@oncue/client";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  readRepositoryConnectionDefaults,
  readSessionConnections,
  setRepositoryConnectionDefaults,
  setSessionConnections,
} from "@/lib/api/session-connections";
import { listToolConnections } from "@/lib/api/tool-connections";
import type { AddMenuConnection, AddMenuConnections } from "./AddMenu";

type ReadList = Extract<ListToolConnectionsResult, { kind: "read" }>;

const NO_CHOICES: readonly SessionConnectionChoice[] = [];

/** The menu's rows: the connections a person may pick, named for them. */
export function connectionRows(list: ReadList): readonly AddMenuConnection[] {
  return pickableConnections(list.connections).map((row) => ({
    connectionId: row.connectionId,
    label: connectionLabel(row, list.providers),
    needsReconnect: row.status === "reauth_required",
  }));
}

/** Why a save did not take, in the words both apps use. */
export function choiceFailureCopy(result: ConnectionChoicesResult): string {
  return result.kind === "refused"
    ? SESSION_CONNECTION_COPY.refused
    : SESSION_CONNECTION_COPY.unreachable;
}

function sameIds(
  a: readonly SessionConnectionChoice[],
  b: readonly SessionConnectionChoice[],
): boolean {
  const ids = new Set(a.map((choice) => choice.connectionId));
  return a.length === b.length && b.every((choice) => ids.has(choice.connectionId));
}

/** The workspace's connection list, read once per mount; null until read, or when it cannot be. */
function useConnectionList(): ReadList | null {
  const [list, setList] = useState<ReadList | null>(null);
  useEffect(() => {
    let live = true;
    void listToolConnections().then((result) => {
      if (live && result.kind === "read") {
        setList(result);
      }
    });
    return () => {
      live = false;
    };
  }, []);
  return list;
}

export interface HomeConnections {
  /** Undefined until the list is read, so no menu group flashes empty. */
  readonly menu: AddMenuConnections | undefined;
  /** What the create request sends. */
  readonly choices: readonly SessionConnectionChoice[];
}

/**
 * Home's choice for the session about to start. A repository's default fills
 * it in until the person changes it; another repository starts from its own.
 */
export function useHomeConnections(repositoryConnectionId: string | undefined): HomeConnections {
  const list = useConnectionList();
  const [defaults, setDefaults] = useState<{
    readonly repositoryConnectionId: string;
    readonly choices: readonly SessionConnectionChoice[];
  } | null>(null);
  const [chosen, setChosen] = useState<{
    readonly repositoryConnectionId: string | undefined;
    readonly choices: readonly SessionConnectionChoice[];
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setNotice(null);
    if (repositoryConnectionId === undefined) {
      return;
    }
    let live = true;
    void readRepositoryConnectionDefaults(repositoryConnectionId).then((result) => {
      if (live && result.kind === "read") {
        setDefaults({ repositoryConnectionId, choices: result.connections });
      }
    });
    return () => {
      live = false;
    };
  }, [repositoryConnectionId]);

  const repositoryDefaults =
    defaults !== null && defaults.repositoryConnectionId === repositoryConnectionId
      ? defaults.choices
      : null;
  const held =
    chosen !== null && chosen.repositoryConnectionId === repositoryConnectionId
      ? chosen.choices
      : (repositoryDefaults ?? NO_CHOICES);
  // A connection removed or turned off since it was picked is never sent.
  const choices = useMemo(
    () => (list === null ? NO_CHOICES : choicesStillListed(held, list.connections)),
    [held, list],
  );

  const onToggle = useCallback(
    (connectionId: string, on: boolean) => {
      const next = toggleChoice(choices, connectionId, on);
      setNotice(on && next === choices ? SESSION_CONNECTION_COPY.tooMany : null);
      setChosen({ repositoryConnectionId, choices: next });
    },
    [choices, repositoryConnectionId],
  );

  const onDefaultChange = useCallback(
    (on: boolean) => {
      if (repositoryConnectionId === undefined) {
        return;
      }
      const saving = on ? choices : NO_CHOICES;
      void setRepositoryConnectionDefaults(repositoryConnectionId, saving).then((result) => {
        if (result.kind === "read") {
          setNotice(null);
          setDefaults({ repositoryConnectionId, choices: result.connections });
        } else {
          setNotice(choiceFailureCopy(result));
        }
      });
    },
    [choices, repositoryConnectionId],
  );

  const menu = useMemo((): AddMenuConnections | undefined => {
    if (list === null) {
      return undefined;
    }
    return {
      rows: connectionRows(list),
      chosen: new Set(choices.map((choice) => choice.connectionId)),
      onToggle,
      notice,
      ...(repositoryDefaults === null
        ? {}
        : {
            repositoryDefault: {
              on: repositoryDefaults.length > 0 && sameIds(repositoryDefaults, choices),
              onChange: onDefaultChange,
            },
          }),
    };
  }, [list, choices, onToggle, notice, repositoryDefaults, onDefaultChange]);

  return { menu, choices };
}

/**
 * A running session's choice, which the object holds. A change shows at once
 * and goes back to what the object holds when it is refused, so the chips
 * never claim a connection the agent cannot use.
 */
export function useSessionConnections(
  sessionId: string | undefined,
): AddMenuConnections | undefined {
  const list = useConnectionList();
  const [held, setHeld] = useState<readonly SessionConnectionChoice[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setHeld(null);
    setNotice(null);
    if (sessionId === undefined) {
      return;
    }
    let live = true;
    void readSessionConnections(sessionId).then((result) => {
      if (live && result.kind === "read") {
        setHeld(result.connections);
      }
    });
    return () => {
      live = false;
    };
  }, [sessionId]);

  const onToggle = useCallback(
    (connectionId: string, on: boolean) => {
      if (held === null || list === null || sessionId === undefined) {
        return;
      }
      const current = choicesStillListed(held, list.connections);
      const next = toggleChoice(current, connectionId, on);
      if (on && next === current) {
        setNotice(SESSION_CONNECTION_COPY.tooMany);
        return;
      }
      setNotice(null);
      setHeld(next);
      void setSessionConnections(sessionId, next).then((result) => {
        if (result.kind === "read") {
          setHeld(result.connections);
        } else {
          setHeld(held);
          setNotice(choiceFailureCopy(result));
        }
      });
    },
    [held, list, sessionId],
  );

  return useMemo((): AddMenuConnections | undefined => {
    if (list === null || held === null) {
      return undefined;
    }
    return {
      rows: connectionRows(list),
      chosen: new Set(held.map((choice) => choice.connectionId)),
      onToggle,
      notice,
    };
  }, [list, held, onToggle, notice]);
}
