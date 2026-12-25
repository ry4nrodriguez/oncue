/** Two or three choices in one grey track, the chosen one raised. */
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { Text } from "./Text";

export function Segmented<Value extends string>(props: {
  readonly options: readonly { readonly value: Value; readonly label: string }[];
  readonly value: Value;
  readonly onChange: (value: Value) => void;
}) {
  const { colors, shadows } = useTheme();
  return (
    <View style={[styles.track, { backgroundColor: colors.surface2 }]} accessibilityRole="tablist">
      {props.options.map((option) => {
        const on = option.value === props.value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            onPress={() => props.onChange(option.value)}
            style={[
              styles.segment,
              on ? { backgroundColor: colors.elev, boxShadow: shadows.bar } : null,
            ]}
          >
            <Text variant="callout" tone={on ? "text" : "muted"} style={styles.label}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  track: { flexDirection: "row", borderRadius: 12, padding: 3 },
  segment: { flex: 1, height: 32, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  label: { fontSize: 14, fontWeight: "500" },
});
