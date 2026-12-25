/**
 * A small menu that opens from a round button: icon rows, a red row for what
 * cannot be undone, hairlines between groups. A tap outside closes it, and
 * choosing a row closes it before the row's action runs.
 */
import { Fragment } from "react";
import { Modal, Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";

export type MenuEntry =
  | {
      readonly kind?: "item";
      readonly label: string;
      readonly icon?: IconName;
      readonly danger?: boolean;
      /** A quiet word at the row's end, such as the current choice. */
      readonly tail?: string;
      readonly onPress: () => void;
    }
  | { readonly kind: "separator" }
  | { readonly kind: "header"; readonly label: string };

/** Where the menu opens: below its button, from the screen's left or right edge. */
export type MenuAnchor =
  | { readonly top: number; readonly left: number }
  | { readonly top: number; readonly right: number };

export function PopoverMenu(props: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly anchor: MenuAnchor;
  readonly entries: readonly MenuEntry[];
  readonly label?: string;
}) {
  const { colors, shadows } = useTheme();
  return (
    <Modal
      visible={props.visible}
      transparent
      animationType="fade"
      onRequestClose={props.onClose}
      supportedOrientations={["portrait"]}
    >
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={props.onClose}
        accessibilityRole="button"
        accessibilityLabel="Close menu"
        testID="menu-scrim"
      />
      <View
        style={[
          styles.menu,
          props.anchor,
          { backgroundColor: colors.elev, borderColor: colors.line, boxShadow: shadows.menu },
        ]}
        accessibilityRole="menu"
        accessibilityLabel={props.label}
        accessibilityViewIsModal
      >
        {props.entries.map((entry, index) => {
          if (entry.kind === "separator") {
            // biome-ignore lint/suspicious/noArrayIndexKey: a menu's entries keep their order.
            return <View key={index} style={[styles.sep, { backgroundColor: colors.line }]} />;
          }
          if (entry.kind === "header") {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: a menu's entries keep their order.
              <Fragment key={index}>
                <Text variant="sub" tone="muted" style={styles.header}>
                  {entry.label}
                </Text>
              </Fragment>
            );
          }
          const ink = entry.danger ? colors.danger : colors.text;
          return (
            <Pressable
              key={entry.label}
              accessibilityRole="menuitem"
              accessibilityLabel={entry.label}
              onPress={() => {
                props.onClose();
                entry.onPress();
              }}
              style={({ pressed }) => [
                styles.item,
                pressed ? { backgroundColor: colors.surface } : null,
              ]}
            >
              {entry.icon === undefined ? null : <Icon name={entry.icon} color={ink} />}
              <Text variant="row" tone={entry.danger ? "danger" : "text"} style={styles.label}>
                {entry.label}
              </Text>
              {entry.tail === undefined ? null : (
                <Text variant="callout" tone="muted" style={styles.tail}>
                  {entry.tail}
                </Text>
              )}
            </Pressable>
          );
        })}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  menu: {
    position: "absolute",
    width: 252,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 8,
  },
  item: {
    height: 46,
    paddingHorizontal: 18,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  label: { flex: 1 },
  tail: { fontSize: 14 },
  sep: { height: StyleSheet.hairlineWidth, marginVertical: 6, marginHorizontal: 18 },
  header: { paddingTop: 6, paddingHorizontal: 18, paddingBottom: 4 },
});
