/**
 * The development-only routes: the kit's gallery and a system sheet opened
 * from it. A release build sends anyone who reaches them to the start route,
 * and its bundle carries neither screen (`gallery.tsx`).
 */
import { Redirect, Stack } from "expo-router";
import { SHEET_OPTIONS } from "../../src/ui/Sheet";

export default function DevLayout() {
  if (!__DEV__) {
    return <Redirect href="/" />;
  }
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="gallery" />
      <Stack.Screen name="sheet" options={SHEET_OPTIONS} />
    </Stack>
  );
}
