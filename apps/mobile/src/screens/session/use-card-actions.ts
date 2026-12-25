/**
 * One card's answers as the screen's command ledger sees them: whether one is
 * on its way or accepted (the card's buttons are then off), and the newest
 * refusal or failure to send, in words, with the tap that tries it again. A
 * retry writes the same command under the same id; nothing is written again
 * without that tap.
 */
import { useCallback, useState } from "react";
import type { ActionState } from "../../actions/command-ledger";
import type { SessionAction } from "../../actions/session-commands";
import { actionProblem, type SessionActions } from "../../actions/use-session-actions";

export type CardActions = {
  /** Sends one of the card's answers; a press while another is out sends nothing. */
  readonly send: (action: SessionAction) => ActionState;
  /** An answer is on its way, or was accepted and the card waits for its event. */
  readonly busy: boolean;
  /** Why the last answer did not land, or null. */
  readonly problem: string | null;
  /** Writes the answer that was not sent again, under its own id; null when there is none. */
  readonly retry: (() => void) | null;
};

export function useCardActions(actions: SessionActions): CardActions {
  // The keys this card has sent, newest last; the ledger holds their states.
  const [keys, setKeys] = useState<readonly string[]>([]);
  const states = keys.map((key) => ({ key, state: actions.stateOf(key) }));
  const busy = states.some(({ state }) => state.kind === "sending" || state.kind === "sent");
  const latest = states.at(-1);
  const problem = latest === undefined || busy ? null : actionProblem(latest.state);
  const retryKey = latest !== undefined && latest.state.kind === "not_sent" ? latest.key : null;
  const send = useCallback(
    (action: SessionAction): ActionState => {
      if (busy) {
        return actions.stateOf(action.key);
      }
      const result = actions.send(action);
      setKeys((current) => [...current.filter((key) => key !== action.key), action.key]);
      return result;
    },
    [actions, busy],
  );
  const retry = useCallback(() => {
    if (retryKey !== null) {
      actions.retry(retryKey);
    }
  }, [actions, retryKey]);
  return { send, busy, problem, retry: retryKey === null || busy ? null : retry };
}
