/**
 * The outside connections a session may use, as both composers offer them:
 * the workspace's list (read when the choice is shown), the rule for turning
 * one on or off within the limit, and a running session's own choice, which
 * the Worker holds. Nothing here is a permission: the Worker checks every id.
 */
import {
  type ConnectionChoicesResult,
  choicesStillListed,
  SESSION_CONNECTION_COPY,
  type SessionConnectionChoice,
  type ToolConnectionProvider,
  type ToolConnectionRow,
  toggleChoice,
} from "@oncue/client";
import { CONNECTION_LIMITS } from "@oncue/protocol";
import { useCallback, useEffect, useState } from "react";
import type { Api } from "../../api/request";
import { readSessionConnections, setSessionConnections } from "../../api/session-connections";
import { listToolConnections } from "../../api/tool-connections";

export type ConnectionList =
  | { readonly kind: "loading" }
  | {
      readonly kind: "read";
      readonly rows: readonly ToolConnectionRow[];
      readonly providers: readonly ToolConnectionProvider[];
    }
  | { readonly kind: "unreachable" };

/** The workspace's connections, read once `active` and again on `reload`. */
export function useConnectionList(
  api: Api,
  active: boolean,
): { readonly list: ConnectionList; readonly reload: () => void } {
  const [list, setList] = useState<ConnectionList>({ kind: "loading" });
  const load = useCallback(
    async (live: () => boolean) => {
      const result = await listToolConnections(api);
      if (!live()) {
        return;
      }
      if (result.kind === "read") {
        setList({ kind: "read", rows: result.connections, providers: result.providers });
      } else {
        // A list already read stays on screen rather than vanishing on one failed reread.
        setList((current) => (current.kind === "read" ? current : { kind: "unreachable" }));
      }
    },
    [api],
  );
  useEffect(() => {
    if (!active) {
      return;
    }
    let live = true;
    void load(() => live);
    return () => {
      live = false;
    };
  }, [active, load]);
  const reload = useCallback(() => void load(() => true), [load]);
  return { list, reload };
}

/** The choice minus connections the list no longer offers, once the list is read. */
export function listedChoice(
  choices: readonly SessionConnectionChoice[],
  list: ConnectionList,
): readonly SessionConnectionChoice[] {
  return list.kind === "read" ? choicesStillListed(choices, list.rows) : choices;
}

/** The choice after one switch moves, or `too_many` when turning it on would pass the limit. */
export function toggled(
  choices: readonly SessionConnectionChoice[],
  connectionId: string,
  on: boolean,
): readonly SessionConnectionChoice[] | "too_many" {
  const already = choices.some((choice) => choice.connectionId === connectionId);
  if (on && !already && choices.length >= CONNECTION_LIMITS.maxChosen) {
    return "too_many";
  }
  return on === already ? choices : toggleChoice(choices, connectionId, on);
}

/** Whether two choices turn on the same connections at the same access. */
export function sameChoice(
  a: readonly SessionConnectionChoice[],
  b: readonly SessionConnectionChoice[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const access = new Map(a.map((choice) => [choice.connectionId, choice.access]));
  return b.every((choice) => access.get(choice.connectionId) === choice.access);
}

/** The words for a change that did not take; null for one that did. */
export function choiceProblem(result: ConnectionChoicesResult): string | null {
  switch (result.kind) {
    case "read":
      return null;
    case "refused":
      return SESSION_CONNECTION_COPY.refused;
    default:
      return SESSION_CONNECTION_COPY.unreachable;
  }
}

/** The composer's count of what is on: "Off", "1 on". */
export function choiceCount(choices: readonly SessionConnectionChoice[]): string {
  return choices.length === 0 ? "Off" : `${choices.length} on`;
}

/** What a choice section draws and how it answers, for the Add sheet. */
export type ConnectionsChoice = {
  readonly list: ConnectionList;
  /** Null while the session's own choice is being read. */
  readonly chosen: readonly SessionConnectionChoice[] | null;
  readonly onToggle: (connectionId: string, on: boolean) => void;
  /** Why the last change did not take, in words. */
  readonly problem: string | null;
  /** A change is on its way, so the switches wait for its answer. */
  readonly busy: boolean;
  /** Present only with a repository chosen for a new session. */
  readonly repositoryDefault?: {
    readonly on: boolean;
    readonly disabled: boolean;
    readonly onChange: (on: boolean) => void;
  };
};

/**
 * A running session's choice: read while the sheet is open, and each switch
 * sends the whole new list. The Worker's answer is what is shown; a change it
 * refused, or that got no answer, leaves the previous choice in place.
 */
export function useSessionConnections(
  api: Api,
  sessionId: string,
  open: boolean,
): ConnectionsChoice {
  const { list, reload } = useConnectionList(api, open);
  const [chosen, setChosen] = useState<readonly SessionConnectionChoice[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    let live = true;
    setProblem(null);
    void readSessionConnections(api, sessionId).then((result) => {
      if (!live) {
        return;
      }
      if (result.kind === "read") {
        setChosen(result.connections);
      } else {
        setProblem(choiceProblem(result));
      }
    });
    return () => {
      live = false;
    };
  }, [api, sessionId, open]);

  const onToggle = (connectionId: string, on: boolean) => {
    if (busy || chosen === null) {
      return;
    }
    const next = toggled(listedChoice(chosen, list), connectionId, on);
    if (next === "too_many") {
      setProblem(SESSION_CONNECTION_COPY.tooMany);
      return;
    }
    setBusy(true);
    setProblem(null);
    void setSessionConnections(api, sessionId, next)
      .then((result) => {
        if (result.kind === "read") {
          setChosen(result.connections);
          return;
        }
        setProblem(choiceProblem(result));
        if (result.kind === "refused") {
          // The list the switch came from is out of date: read it again.
          reload();
        }
      })
      .finally(() => setBusy(false));
  };

  return {
    list,
    chosen: chosen === null ? null : listedChoice(chosen, list),
    onToggle,
    problem,
    busy,
  };
}
