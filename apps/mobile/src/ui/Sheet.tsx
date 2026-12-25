/**
 * The inside of a bottom sheet: a grabber, a title with an optional second
 * line, a round close button, and the content. The sheet itself is the
 * system's: a route presented as `formSheet` through react-native-screens,
 * which Expo Go ships, with its own grabber and detents. `grabber` draws one
 * here for a sheet shown some other way.
 */
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { RoundButton } from "./RoundButton";
import { Text } from "./Text";

/** The options a route passes to present itself as the system's sheet. */
export const SHEET_OPTIONS: {
  readonly presentation: "formSheet";
  readonly headerShown: false;
  readonly sheetGrabberVisible: true;
  readonly sheetCornerRadius: number;
  readonly sheetAllowedDetents: number[];
} = {
  presentation: "formSheet",
  headerShown: false,
  sheetGrabberVisible: true,
  sheetCornerRadius: 28,
  sheetAllowedDetents: [0.5, 1],
};

export function Sheet(props: {
  readonly title: string;
  readonly subtitle?: ReactNode;
  readonly onClose: () => void;
  readonly grabber?: boolean;
  readonly children?: ReactNode;
}) {
  const { colors } = useTheme();
  return (
    <View style={[styles.sheet, { backgroundColor: colors.bg }]} testID="sheet">
      {props.grabber ? (
        <View
          style={[styles.grab, { backgroundColor: colors.lineStrong }]}
          testID="sheet-grabber"
        />
      ) : null}
      <View style={styles.bar}>
        <View style={styles.title} accessible accessibilityRole="header">
          <Text variant="nav" numberOfLines={1}>
            {props.title}
          </Text>
          {props.subtitle === undefined ? null : typeof props.subtitle === "string" ? (
            <Text variant="sub" tone="muted" numberOfLines={1}>
              {props.subtitle}
            </Text>
          ) : (
            props.subtitle
          )}
        </View>
        <RoundButton icon="close" label="Close" onPress={props.onClose} />
      </View>
      {/*
        Kept as a real view: flattened, a ScrollView inside would become the
        sheet's direct child, and the system sheet stretches such a child over
        the whole sheet, covering the title and taking the close button's taps.
      */}
      <View style={styles.body} collapsable={false} testID="sheet-content">
        {props.children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  grab: { width: 36, height: 5, borderRadius: 3, alignSelf: "center", marginTop: 7 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingTop: 16,
    paddingHorizontal: 16,
    paddingBottom: 10,
  },
  title: { flex: 1, minWidth: 0 },
  body: { flex: 1, paddingHorizontal: 16 },
});
