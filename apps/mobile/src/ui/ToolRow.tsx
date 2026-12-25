/**
 * One step of a run in a few muted words: an icon for what kind of step it
 * was, the verb, the thing it acted on in the text colour, and what came of
 * it. A step that broke is red. A chevron shows it opens.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { MONO } from "../theme/tokens";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";

export function ToolRow(props: {
  readonly icon: IconName;
  /** "Read", "Edited", "Searched for"; absent when the target reads as a sentence. */
  readonly verb?: string | null;
  readonly target: string;
  /** A command is drawn in the monospace. */
  readonly mono?: boolean;
  /** What came of it: " · 4 failed". */
  readonly detail?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly failed?: boolean;
  /** Whether it is open, when it opens in place; absent for a step that opens elsewhere. */
  readonly expanded?: boolean;
  readonly onPress?: () => void;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  const ink = props.failed ? colors.danger : colors.muted;
  const tone = props.failed ? "danger" : "muted";
  const body = (
    <>
      <Icon name={props.icon} size="sm" color={ink} />
      <Text
        variant="callout"
        tone={tone}
        style={styles.text}
        // One line even when open: what it opens into shows the whole of it.
        numberOfLines={1}
      >
        {props.verb == null ? "" : `${props.verb} `}
        <Text
          variant="callout"
          // With a verb the target stands out; a line that is a sentence on its own stays quiet.
          tone={props.failed ? "danger" : props.verb == null ? "muted" : "text"}
          style={[props.verb == null ? null : styles.target, props.mono ? styles.mono : null]}
        >
          {props.target}
        </Text>
        {props.detail ?? ""}
        {props.additions === undefined ? null : (
          <Text variant="callout" tone="positive">{` +${props.additions}`}</Text>
        )}
        {props.deletions === undefined ? null : (
          <Text variant="callout" tone="danger">{` −${props.deletions}`}</Text>
        )}
      </Text>
      {props.onPress === undefined ? null : (
        <Icon name={props.expanded ? "chevronDown" : "chevronRight"} size="xs" color={ink} />
      )}
    </>
  );
  if (props.onPress === undefined) {
    return (
      <View style={styles.row} testID={props.testID}>
        {body}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={props.expanded === undefined ? undefined : { expanded: props.expanded }}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [styles.row, { opacity: pressed ? 0.6 : 1 }]}
    >
      {body}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 24 },
  text: { flex: 1, minWidth: 0 },
  target: { fontWeight: "500" },
  mono: { fontFamily: MONO, fontSize: 14 },
});
