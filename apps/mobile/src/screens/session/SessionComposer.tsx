/**
 * The session screen's composer: the draft kept per session (`useComposer`),
 * Send, which the actions layer turns into a steer, a message for the next
 * run, a Continue, or the next run exactly as the web decides it, and Stop
 * while a run has not ended and nothing is typed. While the link is down the
 * person can still type, and Send stays off. A message that did not land
 * shows why under the box with "Try again", which writes it again under the
 * same id; nothing is sent again without that tap. The microphone dictates
 * into the draft, and Send ends it with the words on screen.
 */
import { appendToDraft, type ConnectionState, offersAfterThis, type Timers } from "@oncue/client";
import type { HeldMessageView, ModelRecord, SessionView } from "@oncue/protocol";
import { type ComponentRef, useEffect, useRef } from "react";
import { StyleSheet, type TextInputInstance, View } from "react-native";
import type { ActionState } from "../../actions/command-ledger";
import { intentFor, type SubmitIntent, waitReason } from "../../actions/compose";
import type { DraftStore } from "../../actions/drafts";
import { cancelAction } from "../../actions/session-commands";
import { useComposer } from "../../actions/use-composer";
import { actionProblem, type SessionActions } from "../../actions/use-session-actions";
import { DictationNote } from "../../dictation/DictationNote";
import type { Recognizer } from "../../dictation/recognizer";
import { useDictation } from "../../dictation/use-dictation";
import { phoneForeground } from "../../platform/ports";
import { Composer } from "../../ui/Composer";
import { Text } from "../../ui/Text";
import { AttachmentStrip, type Attachments } from "./Attachments";
import { CardProblem } from "./CardProblem";
import { HeldMessages, type QueueActionCall } from "./HeldMessages";
import { takeForComposer, useHandedToComposer } from "./session-link";

function isOpen(connection: ConnectionState): boolean {
  return connection === "live" || connection === "caught_up";
}

/** What the empty box says, by what a message would do and what is waiting. */
export function placeholderOf(input: {
  readonly connected: boolean;
  readonly intent: SubmitIntent;
  readonly waiting: "question" | "approval" | null;
}): string {
  if (!input.connected) {
    return "Draft a reply";
  }
  if (input.waiting === "question") {
    return "Or answer in your own words";
  }
  if (input.waiting === "approval") {
    return "Or tell it what to do instead";
  }
  switch (input.intent) {
    case "steer":
    case "run_next":
      return "Steer, or queue the next message";
    case "start_next":
      return "Ask for changes";
    case "resume":
    case "wait":
      return "Message";
  }
}

/** The message's state in words, with nothing to say while it is fine. */
function messageProblem(state: ActionState): string | null {
  return state.kind === "failed" || state.kind === "not_sent" ? actionProblem(state) : null;
}

export function SessionComposer(props: {
  readonly sessionId: string;
  readonly view: SessionView;
  readonly connection: ConnectionState;
  readonly actions: SessionActions;
  readonly store: DraftStore;
  readonly timers: Timers;
  readonly sandboxLive: boolean;
  readonly runModelUsable: boolean;
  /** The run's key no longer works, so nothing may be sent until it is replaced or another model chosen. */
  readonly needsNewKey: boolean;
  /** A model chosen for the next run, carried by this message. */
  readonly nextModel: ModelRecord | null;
  readonly waiting: "question" | "approval" | null;
  readonly attachments: Attachments;
  /** Null where the phone has no recognizer: the microphone focuses the field. */
  readonly recognizer: Recognizer | null;
  /** False while another screen or sheet covers the session, which ends dictation. */
  readonly focused: boolean;
  /** Opens the Add sheet; called again with the composer's top on screen once that is measured. */
  readonly onAdd: (composerTop: number | null) => void;
  /** The messages waiting for the next run, as the object last said. */
  readonly held?: readonly HeldMessageView[];
  /** Edits, removes, or sends now one waiting message. */
  readonly onQueueAction?: QueueActionCall;
}) {
  const { view, connection, actions, attachments, sandboxLive, runModelUsable, nextModel } = props;
  const run = view.run;
  const composer = useComposer({
    sessionId: props.sessionId,
    view,
    connection,
    actions,
    store: props.store,
    timers: props.timers,
  });
  // "Use in message" from the side chat, added once the saved draft is read so neither is lost.
  const handed = useHandedToComposer(props.sessionId);
  const { loaded, text: draft, setText } = composer;
  useEffect(() => {
    if (!handed || !loaded) {
      return;
    }
    const added = takeForComposer(props.sessionId);
    if (added !== null) {
      setText(appendToDraft(draft, added));
    }
  }, [handed, loaded, draft, setText, props.sessionId]);
  const connected = isOpen(connection);
  const intent: SubmitIntent =
    nextModel !== null ? "start_next" : intentFor(run, sandboxLive, runModelUsable);
  const sending = composer.state.kind === "sending";
  const canSend =
    connected &&
    !sending &&
    !props.needsNewKey &&
    attachments.ready &&
    (nextModel !== null || intent !== "wait") &&
    // With no run there is no model to continue on, so the first message is the browser's or a new session's.
    run !== null;
  const cancel = run === null ? null : cancelAction(run);
  const stopState = cancel === null ? null : actions.stateOf(cancel.key);
  const canStop = run !== null && run.ending === null && connected;

  // The message landed: the photos it carried go with the text.
  const sentId = composer.state.kind === "sent" ? composer.state.commandId : null;
  const clearAttachments = attachments.clear;
  const cleared = useRef<string | null>(null);
  useEffect(() => {
    if (sentId !== null && cleared.current !== sentId) {
      cleared.current = sentId;
      clearAttachments();
    }
  }, [sentId, clearAttachments]);

  const field = useRef<TextInputInstance>(null);
  const dictation = useDictation({
    recognizer: props.recognizer,
    text: composer.text,
    onText: composer.setText,
    field,
    focused: props.focused,
    // The text is emptied once a message on its way lands, so words dictated meanwhile would go with it.
    blocked: !composer.loaded || sending,
    scope: props.sessionId,
    timers: props.timers,
    foreground: phoneForeground,
  });

  const send = (holdForNext = false) => {
    dictation.end();
    composer.send({
      run,
      sandboxLive,
      runModelUsable,
      attachments: attachments.refs,
      nextModel,
      ...(holdForNext ? { holdForNext: true } : {}),
    });
  };
  // A working run may be steered or followed: Send steers, the second button holds.
  const afterThis = canSend && nextModel === null && offersAfterThis(run);
  // A message that was not sent goes again as it was, under its own id.
  const retry = () => {
    if (actions.stateOf("message").kind === "not_sent") {
      actions.retry("message");
    } else {
      send();
    }
  };
  const problem = messageProblem(composer.state);
  const stack = useRef<ComponentRef<typeof View>>(null);
  const wait = nextModel !== null ? null : waitReason(run, sandboxLive, runModelUsable);
  return (
    <View style={styles.stack} ref={stack}>
      {props.onQueueAction === undefined ? null : (
        <HeldMessages
          messages={props.held ?? []}
          act={props.onQueueAction}
          questionOpen={props.waiting === "question"}
        />
      )}
      <Composer
        placeholder={placeholderOf({ connected, intent, waiting: props.waiting })}
        value={composer.text}
        onChangeText={dictation.onChangeText}
        onSelectionChange={dictation.onSelectionChange}
        working={run !== null && run.ending === null}
        canSend={canSend}
        onSend={() => send()}
        {...(afterThis ? { onSendAfter: () => send(true) } : {})}
        {...(canStop && cancel !== null
          ? {
              onStop: () => {
                if (stopState?.kind === "not_sent") {
                  actions.retry(cancel.key);
                } else {
                  actions.send(cancel);
                }
              },
            }
          : {})}
        onAdd={() => {
          dictation.end();
          // Open at once, then move just above the composer once it is measured.
          props.onAdd(null);
          stack.current?.measureInWindow((_x: number, y: number) => props.onAdd(y));
        }}
        dictation={dictation.button}
        inputRef={field}
        above={<AttachmentStrip list={attachments.list} onRemove={attachments.remove} />}
      />
      <View style={styles.notes}>
        <DictationNote note={dictation.note} />
        {sending ? (
          <Text variant="caption" tone="faint" testID="composer-sending">
            {composer.state.kind === "sending" && composer.state.awaiting === "reconnect"
              ? "Waiting to hear whether it arrived…"
              : "Sending…"}
          </Text>
        ) : null}
        <CardProblem
          problem={problem}
          onRetry={composer.state.kind === "not_sent" ? retry : null}
          testID="composer-problem"
        />
        <CardProblem
          problem={stopState === null ? null : messageProblem(stopState)}
          onRetry={
            stopState?.kind === "not_sent" && cancel !== null
              ? () => actions.retry(cancel.key)
              : null
          }
          testID="stop-problem"
        />
        {!connected && composer.text.trim().length > 0 ? (
          <Text variant="caption" tone="faint" testID="composer-offline">
            Kept here until the link is back. Nothing is sent by itself.
          </Text>
        ) : null}
        {connected && wait === "replacing" ? (
          <Text variant="caption" tone="faint">
            OnCue is moving this run to a new sandbox. Send once it is running again.
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 6 },
  notes: { gap: 4, paddingHorizontal: 14 },
});
