/**
 * Why an answer or a message did not land, under it, with "Try again" when
 * it was not sent: the one tap that writes it again, under the same id.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "../../ui/Text";

export function CardProblem(props: {
  readonly problem: string | null;
  readonly onRetry?: (() => void) | null;
  readonly testID?: string;
}) {
  if (props.problem === null) {
    return null;
  }
  return (
    <View style={styles.line} accessibilityLiveRegion="polite" testID={props.testID}>
      <Text variant="sub" tone="danger" style={styles.words}>
        {props.problem}
      </Text>
      {props.onRetry == null ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Try again"
          onPress={props.onRetry}
          hitSlop={8}
          testID={props.testID === undefined ? undefined : `${props.testID}-retry`}
        >
          <Text variant="sub" strong>
            Try again
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  words: { flex: 1 },
});
