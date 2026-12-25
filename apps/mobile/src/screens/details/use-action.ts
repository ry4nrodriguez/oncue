/**
 * One button's session command, bound to the send-once ledger: a press sends
 * it, a press on one that was not sent writes the same command again under
 * its id, and the state says whether it is out, landed, or why not.
 */
import type { ActionState } from "../../actions/command-ledger";
import type { SessionAction } from "../../actions/session-commands";
import { actionProblem, type SessionActions } from "../../actions/use-session-actions";

export type BoundAction = {
  readonly state: ActionState;
  readonly busy: boolean;
  /** What to tell the person under the button, or null. */
  readonly problem: string | null;
  readonly press: () => void;
};

export function bindAction(actions: SessionActions, action: SessionAction): BoundAction {
  const state = actions.stateOf(action.key);
  return {
    state,
    busy: state.kind === "sending",
    problem: actionProblem(state),
    press: () => {
      if (state.kind === "not_sent") {
        actions.retry(action.key);
      } else {
        actions.send(action);
      }
    },
  };
}
