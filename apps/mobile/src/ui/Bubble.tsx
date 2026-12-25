/** The person's own words in the timeline: a warm bubble on the right. The agent's are plain text. */
import { StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { RADIUS } from "../theme/tokens";
import { Text } from "./Text";

export function Bubble(props: { readonly text: string }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.bubble, { backgroundColor: colors.bubble }]} testID="bubble">
      <Text variant="body" style={styles.text} selectable>
        {props.text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  bubble: {
    alignSelf: "flex-end",
    maxWidth: "84%",
    borderRadius: RADIUS.bubble,
    paddingVertical: 10,
    paddingHorizontal: 15,
  },
  text: { lineHeight: 23 },
});
