/**
 * Settings and its pages, pushed one over another. The root stack shows the
 * group only while signed in (`Routes.tsx`); each page draws its own bar.
 */
import { Stack } from "expo-router";
import { useTheme } from "../../src/theme/theme";

export default function SettingsLayout() {
  const { colors } = useTheme();
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }} />
  );
}
