/** The system's own sheet, opened from the development gallery, with the kit's scaffold inside. */
import { useRouter } from "expo-router";
import { StyleSheet, View } from "react-native";
import { ThemeProvider } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { Segmented } from "../Segmented";
import { Sheet } from "../Sheet";
import { Text } from "../Text";
import { ToolRow } from "../ToolRow";
import { useGalleryScheme } from "./gallery-scheme";

export default function GallerySheet() {
  const router = useRouter();
  const scheme = useGalleryScheme();
  return (
    <ThemeProvider scheme={scheme}>
      <Sheet title="Changes" subtitle="+72 −3 · 4 files" onClose={() => router.back()}>
        <View style={styles.body}>
          <Segmented
            options={[
              { value: "changed", label: "Changed" },
              { value: "all", label: "All files" },
            ]}
            value="changed"
            onChange={() => undefined}
          />
          <ToolRow icon="edit" verb="Edited" target="src/retry.js" additions={21} deletions={3} />
          <ToolRow icon="edit" verb="Edited" target="test/retry.test.js" additions={51} />
          <Text variant="sub" tone="muted">
            The system draws this sheet, its grabber, and its two heights.
          </Text>
        </View>
      </Sheet>
    </ThemeProvider>
  );
}

const styles = StyleSheet.create({
  body: { gap: SPACE.md, paddingTop: SPACE.sm },
});
