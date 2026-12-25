/**
 * The session screen's commands, bound to its socket: one `CommandLedger`
 * per screen, fed the session's answers and the socket's state on every
 * change. `send` takes an action from `session-commands.ts`; `stateOf` says
 * where it stands in plain states; `retry` is the person's tap on a command
 * that was not sent. Nothing is ever written again without that tap.
 */
import type { SessionConnection, Timers } from "@oncue/client";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { type ActionState, type CommandLedger, createCommandLedger } from "./command-ledger";
import type { SessionAction } from "./session-commands";

export type ActionPlatform = {
  readonly timers: Timers;
  readonly newId: () => string;
};

export type SessionActions = {
  /** Sends the action's command once, or says why not; a second press while it is out sends nothing. */
  readonly send: (action: SessionAction, reuse?: string) => ActionState;
  readonly retry: (key: string) => ActionState;
  readonly stateOf: (key: string) => ActionState;
  readonly forget: (key: string) => void;
  /** Changes whenever any action's state does, for a memo that reads `stateOf`. */
  readonly version: number;
};

export function useSessionActions(
  connection: Pick<SessionConnection, "view" | "connection" | "sendCommand">,
  platform: ActionPlatform,
): SessionActions {
  const { view, sendCommand } = connection;
  // The ledger reads the latest `sendCommand` through this holder, so it is made once per screen.
  const [holder] = useState(() => ({ send: sendCommand }));
  holder.send = sendCommand;
  const [ledger] = useState<CommandLedger>(() =>
    createCommandLedger({
      send: (command) => holder.send(command),
      timers: platform.timers,
      newId: platform.newId,
    }),
  );
  useEffect(() => () => ledger.dispose(), [ledger]);
  useEffect(() => {
    ledger.observe(view.commands, connection.connection);
  }, [ledger, view.commands, connection.connection]);
  const version = useSyncExternalStore(ledger.subscribe, ledger.version, ledger.version);
  const send = useCallback(
    (action: SessionAction, reuse?: string) => ledger.issue(action.key, action.build, reuse),
    [ledger],
  );
  return {
    send,
    retry: ledger.retry,
    stateOf: ledger.state,
    forget: ledger.forget,
    version,
  };
}

/**
 * What a state says to the person, or null when there is nothing to say.
 * A refusal is the object's own detail.
 */
export function actionProblem(state: ActionState): string | null {
  switch (state.kind) {
    case "idle":
    case "sending":
    case "sent":
      return null;
    case "failed":
      return `Not accepted: ${state.detail}.`;
    case "not_sent":
      switch (state.why) {
        case "no_connection":
          return "Not sent: OnCue is reconnecting. Tap to try again.";
        case "dropped":
          return "Not sent: the connection dropped before OnCue had it. Tap to try again.";
        case "unanswered":
          return "OnCue didn't confirm it. Tap to try again; it won't happen twice.";
      }
  }
}
