/**
 * Side chat (record 13): questions about the session, answered by its model
 * from what the session recorded, outside the agent's run. The agent does not
 * see them and nothing here reaches the sandbox. One chat shows at a time,
 * with the session's others a tap away, as in the browser's tab.
 */
import { SIDE_NOTICE, SIDE_SUGGESTIONS, sideAnswerFooter, sideAnswerNote } from "@oncue/client";
import { type SideChatControls, type SideChatTransport, useSideChat } from "@oncue/client/react";
import type { SideMessageView } from "@oncue/protocol";
import { setStringAsync } from "expo-clipboard";
import { useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { phoneIds } from "../../actions/ids";
import { sideChatTransport } from "../../api/sessions";
import { Markdown } from "../../markdown/Markdown";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { RADIUS, SPACE } from "../../theme/tokens";
import { Bubble } from "../../ui/Bubble";
import { Button } from "../../ui/Button";
import { IconButton } from "../../ui/IconButton";
import { Text } from "../../ui/Text";
import { handToComposer, takeSideQuote } from "../session/session-link";
import { DetailSession, type SessionDetail } from "./DetailSession";
import { DetailSheet } from "./parts";

/** A side-chat question's id; the object answers a repeated one once. */
function newSideQuestionId(): string {
  return `side_q_${phoneIds()}`;
}

function ChatPicker(props: { readonly controls: SideChatControls }) {
  const { colors } = useTheme();
  const { controls } = props;
  const chats = controls.state.chats ?? [];
  if (chats.length === 0) {
    return null;
  }
  const entries = [
    ...chats.map((chat) => ({
      key: String(chat.chatId),
      chatId: chat.chatId as number | null,
      label: chat.answering ? `${chat.title} · Answering` : chat.title,
    })),
    { key: "new", chatId: null, label: "New chat" },
  ];
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.picker}
      testID="side-chat-picker"
    >
      {entries.map((entry) => {
        const current = controls.openChatId === entry.chatId;
        return (
          <Pressable
            key={entry.key}
            accessibilityRole="button"
            accessibilityLabel={entry.label}
            accessibilityState={{ selected: current }}
            onPress={() => controls.open(entry.chatId)}
            style={[
              styles.pill,
              {
                borderColor: current ? colors.text : colors.line,
                backgroundColor: current ? colors.surface : colors.bg,
              },
            ]}
          >
            <Text variant="callout" numberOfLines={1} style={styles.pillLabel}>
              {entry.label}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

function Answer(props: {
  readonly message: SideMessageView;
  readonly archived: boolean;
  readonly onUseInMessage: (text: string) => void;
}) {
  const { message } = props;
  const writing = message.state === "answering";
  const note = sideAnswerNote(message);
  const footer = sideAnswerFooter(message);
  const usable = !writing && message.text.trim() !== "";
  return (
    <View style={styles.answer} testID="side-answer">
      {message.text === "" ? (
        writing ? (
          <Text variant="body" tone="muted">
            Reading the session…
          </Text>
        ) : null
      ) : (
        <Markdown text={message.text} />
      )}
      {note === null ? null : (
        <Text variant="sub" tone="muted" testID="side-answer-note">
          {note}
        </Text>
      )}
      {!usable ? null : (
        <View style={styles.answerActions}>
          <IconButton
            label="Copy answer"
            icon="copy"
            compact
            onPress={() => void setStringAsync(message.text).catch(() => undefined)}
            testID="side-copy"
          />
          {props.archived ? null : (
            <Button
              label="Use in message"
              variant="quiet"
              size="sm"
              onPress={() => props.onUseInMessage(message.text)}
              testID="side-use-in-message"
            />
          )}
        </View>
      )}
      {footer === null ? null : (
        <Text variant="sub" tone="faint" testID="side-answer-footer">
          {footer}
        </Text>
      )}
    </View>
  );
}

export function SideChatBody(props: {
  readonly detail: Pick<SessionDetail, "sessionId" | "side" | "row">;
  readonly transport: SideChatTransport;
  readonly onUseInMessage: (text: string) => void;
}) {
  const { colors } = useTheme();
  const { detail } = props;
  const controls = useSideChat(detail.side, props.transport, newSideQuestionId);
  const archived = detail.row?.state === "archived";
  const [draft, setDraft] = useState("");
  const [quote, setQuote] = useState<string | null>(null);
  // An answer the timeline asked about, claimed once when the sheet opens.
  useEffect(() => {
    const asked = takeSideQuote(detail.sessionId);
    if (asked !== null) {
      setQuote(asked);
    }
  }, [detail.sessionId]);

  const open = controls.state.open;
  const shown = open !== null && open.chat.chatId === controls.openChatId ? open : null;
  const answering = shown?.chat.answering === true;

  const ask = async (text: string) => {
    if (text.trim() === "") {
      return;
    }
    if (await controls.ask(text, quote ?? undefined)) {
      setDraft("");
      setQuote(null);
    }
  };

  const remove = (chatId: number) => {
    Alert.alert("Delete this side chat?", "Its questions and answers are erased.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => void controls.remove(chatId) },
    ]);
  };

  return (
    <View style={styles.bleed}>
      <ChatPicker controls={controls} />
      <ScrollView style={styles.fill} contentContainerStyle={styles.messages}>
        {shown === null ? (
          <View style={styles.empty} testID="side-chat-empty">
            <Text variant="body" tone="muted">
              {archived
                ? "This session is archived. Its side chats can be read but not started."
                : "Ask about what the session did, what it is doing, or what to say next."}
            </Text>
            {archived
              ? null
              : SIDE_SUGGESTIONS.map((suggestion) => (
                  <Button
                    key={suggestion}
                    label={suggestion}
                    variant="outline"
                    size="sm"
                    onPress={() => void ask(suggestion)}
                    testID="side-chat-suggestion"
                  />
                ))}
          </View>
        ) : (
          shown.messages.map((message) =>
            message.role === "user" ? (
              <Bubble key={message.messageId} text={message.text} />
            ) : (
              <Answer
                key={message.messageId}
                message={message}
                archived={archived}
                onUseInMessage={props.onUseInMessage}
              />
            ),
          )
        )}
      </ScrollView>
      {controls.error === null ? null : (
        <View style={styles.row} accessibilityRole="alert" testID="side-chat-error">
          <Text variant="sub" tone="danger" style={styles.fill}>
            {controls.error}
          </Text>
          <IconButton label="Dismiss" icon="close" compact onPress={controls.dismissError} />
        </View>
      )}
      {quote === null || archived ? null : (
        <View
          style={[styles.quote, { borderColor: colors.line, backgroundColor: colors.surface }]}
          testID="side-chat-quote"
        >
          <Text variant="sub" tone="muted" numberOfLines={3} style={styles.fill}>
            {quote}
          </Text>
          <IconButton
            label="Remove the quote"
            icon="close"
            compact
            onPress={() => setQuote(null)}
          />
        </View>
      )}
      {archived ? null : (
        <View style={[styles.composer, { borderColor: colors.line }]}>
          <TextInput
            accessibilityLabel="Ask about this session"
            placeholder="Ask about this session"
            placeholderTextColor={colors.faint}
            value={draft}
            onChangeText={setDraft}
            multiline
            style={[styles.field, { color: colors.text }]}
            testID="side-chat-field"
          />
          {shown === null ? null : (
            <IconButton
              label="Delete this side chat"
              icon="trash"
              compact
              onPress={() => remove(shown.chat.chatId)}
              testID="side-chat-delete"
            />
          )}
          {answering ? (
            <IconButton
              label="Stop the answer"
              kind="stop"
              onPress={() => void controls.stop()}
              testID="side-chat-stop"
            />
          ) : (
            <IconButton
              label="Ask"
              kind={draft.trim() === "" ? "off" : "send"}
              onPress={() => void ask(draft)}
              testID="side-chat-ask"
            />
          )}
        </View>
      )}
    </View>
  );
}

export function SideChatScreen(props: { readonly sessionId: string }) {
  const services = useServices();
  const router = useRouter();
  const transport = useMemo(
    () => sideChatTransport(services.api, props.sessionId),
    [services, props.sessionId],
  );
  return (
    <DetailSheet sessionId={props.sessionId} title="Side chat" subtitle={SIDE_NOTICE}>
      <DetailSession sessionId={props.sessionId}>
        {(detail) => (
          <SideChatBody
            detail={detail}
            transport={transport}
            onUseInMessage={(text) => {
              // The composer under this sheet adds it to the end of its draft.
              handToComposer(props.sessionId, text);
              if (router.canGoBack()) {
                router.back();
              }
            }}
          />
        )}
      </DetailSession>
    </DetailSheet>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  // The sheet pads its content; the chat runs to its edges, as the Commands list does.
  bleed: { flex: 1, marginHorizontal: -SPACE.lg },
  picker: { gap: SPACE.sm, paddingHorizontal: SPACE.lg, paddingVertical: SPACE.sm },
  pill: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 12,
    paddingVertical: 6,
    maxWidth: 220,
  },
  pillLabel: { fontSize: 14 },
  messages: { gap: SPACE.md, padding: SPACE.lg },
  empty: { gap: SPACE.sm, alignItems: "flex-start" },
  answer: { gap: 6 },
  answerActions: { flexDirection: "row", alignItems: "center", gap: SPACE.sm },
  row: { flexDirection: "row", alignItems: "center", gap: SPACE.sm, paddingHorizontal: SPACE.lg },
  quote: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACE.sm,
    marginHorizontal: SPACE.lg,
    marginTop: SPACE.sm,
    padding: SPACE.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: RADIUS.card,
  },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: SPACE.sm,
    paddingHorizontal: SPACE.lg,
    paddingVertical: SPACE.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  field: { flex: 1, minHeight: 40, maxHeight: 140, fontSize: 16, paddingVertical: 8 },
});
