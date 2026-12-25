/**
 * The line under a composer that says why dictation is off or stopped, with
 * Open Settings where that is the way to turn it on. It is read out when it
 * appears, which is always after listening has ended, so the microphone never
 * hears it.
 */
import { useEffect } from "react";
import { AccessibilityInfo, Linking, Platform, Pressable, StyleSheet, View } from "react-native";
import { Text } from "../ui/Text";
import type { DictationNote as Note } from "./use-dictation";

export function DictationNote(props: { readonly note: Note | null }) {
  const words = props.note?.text ?? null;
  useEffect(() => {
    // Android reads the live region below by itself.
    if (words !== null && Platform.OS === "ios") {
      AccessibilityInfo.announceForAccessibility(words);
    }
  }, [words]);
  if (props.note === null) {
    return null;
  }
  return (
    <View style={styles.line} accessibilityLiveRegion="polite" testID="dictation-note">
      <Text variant="sub" tone="muted" style={styles.words}>
        {props.note.text}
      </Text>
      {props.note.settings ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open Settings"
          onPress={() => void Linking.openSettings()}
          hitSlop={8}
        >
          <Text variant="sub" strong>
            Open Settings
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  words: { flex: 1 },
});
