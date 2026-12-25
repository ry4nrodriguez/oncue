/**
 * The messages waiting for the next run (record 10), just above the composer,
 * as the web shows them: each can be edited, removed, or sent now. The object
 * decides every action and sends the whole list again, so this keeps nothing
 * but an edit in progress and the last failure.
 */
import {
  heldSummary,
  type QueueActionResult,
  queueActionFailureCopy,
  SEND_NOW_DISMISSES_QUESTION,
} from "@oncue/client";
import type { HeldMessageView, QueueAction } from "@oncue/protocol";
import { useCallback, useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";
import { useTheme } from "../../theme/theme";
import { RADIUS } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { Text } from "../../ui/Text";
import { CardProblem } from "./CardProblem";

export type QueueActionCall = (
  messageId: string,
  action: QueueAction,
  text?: string,
) => Promise<QueueActionResult>;

export function HeldMessages(props: {
  readonly messages: readonly HeldMessageView[];
  readonly act: QueueActionCall;
  /** Whether the run is asking a question, which Send now would dismiss. */
  readonly questionOpen?: boolean;
  /** An archived session keeps Remove and nothing else. */
  readonly archived?: boolean;
}) {
  const { colors } = useTheme();
  const { act } = props;
  const [editing, setEditing] = useState<{ messageId: string; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const run = useCallback(
    async (messageId: string, action: QueueAction, text?: string) => {
      setBusy(messageId);
      setFailure(null);
      try {
        const result = await act(messageId, action, text);
        setFailure(queueActionFailureCopy(result));
        if (result.kind === "done" && action === "edit") {
          setEditing(null);
        }
      } finally {
        setBusy(null);
      }
    },
    [act],
  );

  if (props.messages.length === 0) {
    return null;
  }
  const archived = props.archived === true;
  return (
    <View
      style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.line }]}
      testID="held-messages"
      accessibilityLabel="Messages for the next run"
    >
      <Text variant="sub" tone="muted">
        {heldSummary(props.messages.length)}
      </Text>
      {props.messages.map((message) => {
        const pending = busy === message.messageId;
        if (editing?.messageId === message.messageId) {
          const blank = editing.text.trim() === "";
          return (
            <View key={message.messageId} style={styles.editor} testID="held-message">
              <TextInput
                accessibilityLabel="Edit the waiting message"
                value={editing.text}
                editable={!pending}
                multiline
                onChangeText={(text) => setEditing({ messageId: message.messageId, text })}
                style={[
                  styles.field,
                  { color: colors.text, borderColor: colors.line, backgroundColor: colors.bg },
                ]}
              />
              <View style={styles.row}>
                <Button
                  label="Save"
                  size="sm"
                  disabled={pending || blank}
                  onPress={() => void run(message.messageId, "edit", editing.text)}
                />
                <Button label="Cancel" size="sm" variant="quiet" onPress={() => setEditing(null)} />
              </View>
            </View>
          );
        }
        return (
          <View key={message.messageId} style={styles.row} testID="held-message">
            <Text variant="body" numberOfLines={3} style={styles.words} testID="held-message-text">
              {message.text}
              {message.attachments.length > 0
                ? ` (${message.attachments.length} ${message.attachments.length === 1 ? "file" : "files"})`
                : ""}
            </Text>
            {archived ? null : (
              <>
                <IconButton
                  label="Edit"
                  icon="edit"
                  compact
                  {...(pending
                    ? {}
                    : {
                        onPress: () =>
                          setEditing({ messageId: message.messageId, text: message.text }),
                      })}
                />
                <IconButton
                  label="Send now"
                  icon="send"
                  compact
                  {...(pending ? {} : { onPress: () => void run(message.messageId, "send_now") })}
                />
              </>
            )}
            <IconButton
              label="Remove"
              icon="trash"
              compact
              {...(pending ? {} : { onPress: () => void run(message.messageId, "remove") })}
            />
          </View>
        );
      })}
      {props.questionOpen === true && !archived ? (
        <Text variant="caption" tone="faint" testID="held-question-note">
          {SEND_NOW_DISMISSES_QUESTION}
        </Text>
      ) : null}
      <CardProblem problem={failure} testID="held-failure" />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: 8,
    borderRadius: RADIUS.composer,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6,
  },
  row: { flexDirection: "row", alignItems: "center", gap: 4 },
  words: { flex: 1 },
  editor: { gap: 6 },
  field: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 15,
    minHeight: 60,
  },
});
