/**
 * The session screen's composer: its text, kept per session in the draft
 * store, and the message it sends. The text stays until the object accepts
 * the message, so a message that was not sent is still there to send again.
 * The id of a message on its way is stored with the text: after a restart
 * the replay says whether it landed (the draft goes) or not (it shows as not
 * sent, and a tap sends it under the same id). Nothing is sent without a tap.
 */
import type { ConnectionState, Timers } from "@oncue/client";
import type { CommandId, SessionView } from "@oncue/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ActionState, IDLE } from "./command-ledger";
import type { MessageInput } from "./compose";
import type { DraftStore } from "./drafts";
import { messageAction } from "./session-commands";
import type { SessionActions } from "./use-session-actions";

/** Typing is saved this long after the last key, and at once on a send or on leaving. */
export const DRAFT_SAVE_MS = 400;

const MESSAGE_KEY = "message";

export type Composer = {
  readonly text: string;
  readonly setText: (text: string) => void;
  /** False until the saved draft has been read; typing before it is not overwritten. */
  readonly loaded: boolean;
  readonly state: ActionState;
  /** Sends the text as a message with everything else the command needs. */
  readonly send: (input: Omit<MessageInput, "text">) => ActionState;
};

function isOpen(connection: ConnectionState): boolean {
  return connection === "live" || connection === "caught_up";
}

export function useComposer(input: {
  readonly sessionId: string;
  readonly view: Pick<SessionView, "commands">;
  readonly connection: ConnectionState;
  readonly actions: SessionActions;
  readonly store: DraftStore;
  readonly timers: Timers;
}): Composer {
  const { sessionId, view, connection, actions, store, timers } = input;
  const [text, setTextState] = useState("");
  const [loaded, setLoaded] = useState(false);
  // A message sent before the app restarted, read back with the draft.
  const [restored, setRestored] = useState<string | null>(null);
  const latest = useRef({ text: "", pending: null as string | null });
  const typedBeforeLoad = useRef(false);
  const saveTimer = useRef<unknown>(undefined);

  const save = useCallback(() => {
    timers.clearTimer(saveTimer.current);
    saveTimer.current = undefined;
    void store
      .write(sessionId, { text: latest.current.text, pendingCommandId: latest.current.pending })
      .catch(() => undefined);
  }, [store, sessionId, timers]);

  useEffect(() => {
    let live = true;
    setLoaded(false);
    void store.read(sessionId).then(
      (draft) => {
        if (!live) {
          return;
        }
        if (draft !== null && !typedBeforeLoad.current) {
          latest.current = { text: draft.text, pending: draft.pendingCommandId };
          setTextState(draft.text);
          setRestored(draft.pendingCommandId);
        }
        setLoaded(true);
      },
      () => {
        if (live) {
          setLoaded(true);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [store, sessionId]);

  // Leaving the screen saves what was typed.
  useEffect(
    () => () => {
      if (saveTimer.current !== undefined) {
        save();
      }
    },
    [save],
  );

  const setText = useCallback(
    (next: string) => {
      typedBeforeLoad.current = true;
      latest.current = { ...latest.current, text: next };
      setTextState(next);
      timers.clearTimer(saveTimer.current);
      saveTimer.current = timers.setTimer(save, DRAFT_SAVE_MS);
    },
    [timers, save],
  );

  const ledgerState = actions.stateOf(MESSAGE_KEY);

  // The object accepted the message: the text it was sent from goes.
  useEffect(() => {
    if (ledgerState.kind === "sent" && latest.current.pending === ledgerState.commandId) {
      latest.current = { text: "", pending: null };
      setTextState("");
      setRestored(null);
      timers.clearTimer(saveTimer.current);
      saveTimer.current = undefined;
      void store.remove(sessionId).catch(() => undefined);
    } else if (ledgerState.kind === "failed" && latest.current.pending === ledgerState.commandId) {
      // Refused: the text stays to edit, and the next send is a new message.
      latest.current = { ...latest.current, pending: null };
      save();
    }
  }, [ledgerState, store, sessionId, timers, save]);

  // A restored message settles from the replay once the socket is open.
  const restoredAnswer = restored === null ? undefined : view.commands.get(restored as CommandId);
  useEffect(() => {
    if (restored === null || restoredAnswer === undefined) {
      return;
    }
    if (restoredAnswer.state === "acknowledged") {
      latest.current = { text: "", pending: null };
      setTextState("");
    } else {
      latest.current = { ...latest.current, pending: null };
    }
    setRestored(null);
    save();
  }, [restored, restoredAnswer, save]);

  let state: ActionState = ledgerState;
  if (ledgerState.kind === "idle" && restored !== null) {
    state = isOpen(connection)
      ? { kind: "not_sent", commandId: restored, why: "dropped" }
      : { kind: "sending", commandId: restored, awaiting: "reconnect" };
  }

  const send = useCallback(
    (rest: Omit<MessageInput, "text">): ActionState => {
      const action = messageAction({ ...rest, text: latest.current.text });
      const result = actions.send(action, restored ?? undefined);
      if (result.kind !== "idle") {
        latest.current = { ...latest.current, pending: result.commandId };
        setRestored(null);
        save();
      }
      return result;
    },
    [actions, restored, save],
  );

  return { text, setText, loaded, state: loaded ? state : IDLE, send };
}
