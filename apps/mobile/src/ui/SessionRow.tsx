/**
 * A session in the list: its mark, its title, and at most one short line,
 * shown only when it tells the person something (what it needs, what it is
 * doing, what it changed). A settled session is just its title and when it
 * was last worked on.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { Shimmer } from "./Shimmer";
import { type MarkKind, StatusMark } from "./StatusMark";
import { Text } from "./Text";

export type RowLine =
  | { readonly tone: "needs_you" | "failed" | "plain"; readonly text: string }
  /** What a working run is doing, breathing while it happens. */
  | { readonly tone: "working"; readonly text: string };

export function SessionRow(props: {
  readonly mark: MarkKind;
  /** The mark's words for a screen reader. */
  readonly markLabel?: string;
  readonly title: string;
  readonly line?: RowLine | null;
  /** A short time at the row's end ("3m"). */
  readonly tail?: string | null;
  /** A result not opened yet stands out a little. */
  readonly unread?: boolean;
  readonly selected?: boolean;
  readonly onPress: () => void;
  /**
   * The row's own actions (pin, archive, delete), offered by a long press and
   * to a screen reader. `pageY` is where the finger was, so a menu can open
   * beside it; a screen reader's action has none.
   */
  readonly onLongPress?: (pageY: number | null) => void;
  readonly accessibilityHint?: string;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  const { line } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={props.accessibilityHint}
      onPress={props.onPress}
      onLongPress={
        props.onLongPress === undefined
          ? undefined
          : (event) => props.onLongPress?.(event.nativeEvent.pageY)
      }
      {...(props.onLongPress === undefined
        ? {}
        : {
            accessibilityActions: [{ name: "longpress", label: "More actions" }],
            onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => {
              if (event.nativeEvent.actionName === "longpress") {
                props.onLongPress?.(null);
              }
            },
          })}
      testID={props.testID}
      style={({ pressed }) => [
        styles.row,
        props.selected || pressed ? { backgroundColor: colors.surface } : null,
      ]}
    >
      <StatusMark
        kind={props.mark}
        {...(props.markLabel === undefined ? {} : { label: props.markLabel })}
      />
      <View style={styles.text}>
        <Text variant="row" strong={props.unread === true} numberOfLines={1}>
          {props.title}
        </Text>
        {line == null ? null : line.tone === "working" ? (
          <Shimmer variant="sub">{line.text}</Shimmer>
        ) : (
          <Text
            variant="sub"
            tone={
              line.tone === "needs_you"
                ? "attentionText"
                : line.tone === "failed"
                  ? "danger"
                  : "muted"
            }
            numberOfLines={1}
          >
            {line.text}
          </Text>
        )}
      </View>
      {props.tail == null ? null : (
        <Text variant="sub" tone="faint" style={styles.tail}>
          {props.tail}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 52,
    paddingVertical: 7,
    paddingHorizontal: 20,
  },
  text: { flex: 1, minWidth: 0 },
  tail: { flexShrink: 0, fontVariant: ["tabular-nums"] },
});
