/**
 * What the session screen's marks mean: the session's own status as the line
 * at the end of its timeline, and the socket's state as the connection pill. The words are always there for a
 * screen reader, even where the design shows only a mark.
 */
import type { ConnectionState } from "@oncue/client";
import type { DisplayStatus } from "@oncue/protocol";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { ConnectionPill } from "../ui/ConnectionPill";
import { Icon } from "../ui/Icon";
import { Shimmer } from "../ui/Shimmer";
import { StatusMark } from "../ui/StatusMark";
import { Text, type Tone } from "../ui/Text";

/** The three connection states the phone shows; the client's five fold into them. */
export type PhoneConnection = "live" | "reconnecting" | "offline";

export function phoneConnectionOf(state: ConnectionState): PhoneConnection {
  switch (state) {
    case "live":
    case "caught_up":
      return "live";
    case "connecting":
    case "reconnecting":
      return "reconnecting";
    case "offline":
      return "offline";
  }
}

/**
 * Words for the socket, never for the agent: a reconnecting socket says the
 * session goes on, so it cannot be read as the agent having stopped.
 */
export const CONNECTION_WORDS: Record<
  PhoneConnection,
  { readonly label: string; readonly pill: string; readonly hint: string }
> = {
  live: { label: "Live", pill: "Live", hint: "Updates arrive as they happen." },
  reconnecting: {
    label: "Reconnecting",
    pill: "Reconnecting",
    hint: "The session keeps running; updates resume when the link is back.",
  },
  offline: {
    label: "Offline",
    pill: "Offline · saved copy",
    hint: "No network. Showing what this phone saved; the session keeps running.",
  },
};

/** The connection pill, shown only while the link is down: a live link shows nothing. */
export function ConnectionMark(props: { readonly state: ConnectionState }) {
  const phone = phoneConnectionOf(props.state);
  const words = CONNECTION_WORDS[phone];
  return (
    <ConnectionPill
      state={phone}
      // The first connect of a screen is not a reconnect, but it looks the same.
      label={props.state === "connecting" ? "Connecting" : words.pill}
      hint={words.hint}
      testID={`connection-${phone}`}
    />
  );
}

type StatusLook =
  | { readonly kind: "working" }
  | { readonly kind: "needs_you" }
  | {
      readonly kind: "icon";
      readonly icon: "check" | "close";
      readonly tone: Tone;
      /** The words shown, where the design says it differently from the status's name. */
      readonly words?: string;
    }
  | { readonly kind: "plain" };

function lookOf(status: DisplayStatus): StatusLook | null {
  switch (status) {
    case "idle":
      return null;
    case "starting_environment":
    case "working":
    case "resuming":
      return { kind: "working" };
    case "waiting_for_approval":
    case "waiting_for_input":
      return { kind: "needs_you" };
    case "verified":
      return { kind: "icon", icon: "check", tone: "positive", words: "Checks passed" };
    // A finished run never says "Done": a settled session shows nothing.
    case "completed":
      return null;
    case "completed_with_warnings":
      return { kind: "icon", icon: "check", tone: "attentionText" };
    case "failed":
    case "blocked":
      return { kind: "icon", icon: "close", tone: "danger" };
    case "paused":
    case "cancelled":
      return { kind: "plain" };
  }
}

/**
 * The session's own status, kept apart from the connection's: the line at the
 * end of the timeline. Working breathes beside the trail; an ended run says
 * how it ended in its colour; an idle or plainly finished session says nothing.
 */
export function SessionStatusLine(props: {
  readonly status: DisplayStatus;
  readonly label: string;
}) {
  const { colors } = useTheme();
  const look = lookOf(props.status);
  if (look === null) {
    return null;
  }
  return (
    <View
      style={styles.line}
      accessible
      accessibilityLabel={`Session: ${props.label}`}
      testID="session-status"
    >
      {look.kind === "working" ? (
        // The dot matrix belongs to the session list; inside a session the words shimmer alone.
        <Shimmer variant="callout">{props.label}</Shimmer>
      ) : look.kind === "needs_you" ? (
        <>
          <StatusMark kind="needs_you" />
          <Text variant="callout" tone="attentionText">
            {props.label}
          </Text>
        </>
      ) : look.kind === "icon" ? (
        <>
          <Icon name={look.icon} size="sm" color={colors[look.tone]} />
          <Text variant="callout" tone={look.tone}>
            {look.words ?? props.label}
          </Text>
        </>
      ) : (
        <Text variant="callout" tone="muted">
          {props.label}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", gap: 10 },
});
