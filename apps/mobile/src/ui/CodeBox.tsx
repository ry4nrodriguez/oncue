/**
 * What the agent typed or ran, and what it printed: a rounded grey box of
 * sections ("Shell", "Output · last 9 lines"), each with a small header and
 * its text in the monospace, wrapped rather than cut.
 */
import { Fragment, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { RADIUS, TYPE } from "../theme/tokens";
import { IconButton } from "./IconButton";
import { Text } from "./Text";

export type CodeSection = {
  readonly title?: string;
  /** Something small on the header's right, such as "exit 1". */
  readonly trailing?: ReactNode;
  readonly text: string;
  /** Output is drawn muted, input in the text colour. */
  readonly output?: boolean;
  readonly onCopy?: () => void;
};

export function CodeBox(props: {
  readonly sections: readonly CodeSection[];
  readonly label?: string;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <View
      style={[styles.box, { backgroundColor: colors.surface, borderColor: colors.line }]}
      accessibilityLabel={props.label}
      testID={props.testID}
    >
      {props.sections.map((section, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a box's sections keep their order.
        <Fragment key={index}>
          {index > 0 ? <View style={[styles.sep, { backgroundColor: colors.line }]} /> : null}
          {section.title === undefined &&
          section.trailing === undefined &&
          section.onCopy === undefined ? (
            <View style={styles.gap} />
          ) : (
            <View style={styles.header}>
              <Text variant="sub" tone="muted" style={styles.title} numberOfLines={1}>
                {section.title ?? ""}
              </Text>
              {section.trailing ?? null}
              {section.onCopy === undefined ? null : (
                <IconButton label="Copy" icon="copy" compact onPress={section.onCopy} />
              )}
            </View>
          )}
          <Text
            variant="code"
            tone={section.output ? "muted" : "text"}
            style={styles.pre}
            selectable
          >
            {section.text}
          </Text>
        </Fragment>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderRadius: RADIUS.control, borderWidth: 1, overflow: "hidden" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingTop: 10,
    paddingRight: 12,
    paddingBottom: 6,
    paddingLeft: 14,
    minHeight: 34,
  },
  title: { flex: 1, minWidth: 0, fontWeight: "600" },
  gap: { height: 10 },
  pre: { ...TYPE.code, paddingHorizontal: 14, paddingTop: 2, paddingBottom: 12 },
  sep: { height: StyleSheet.hairlineWidth },
});
