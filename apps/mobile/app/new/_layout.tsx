/**
 * The new-session group: the screen and its three sheets share one
 * provider, so a choice made in a sheet is on the screen when the sheet
 * closes. The repository and agent sheets are the system's own; Add opens
 * over the screen as a transparent route. `?repository=<owner/name>` names
 * a repository and `?text=` the words to start from, as a link from
 * elsewhere in the app may.
 */
import { Stack, useGlobalSearchParams } from "expo-router";
import { useState } from "react";
import { NewSessionProvider } from "../../src/screens/new-session/NewSessionContext";
import { useTheme } from "../../src/theme/theme";
import { SHEET_OPTIONS } from "../../src/ui/Sheet";

export default function NewSessionLayout() {
  const params = useGlobalSearchParams<{ repository?: string; text?: string }>();
  // Read once: the screen's own state owns them after that.
  const [initial] = useState(() => ({
    repository: typeof params.repository === "string" ? params.repository : null,
    text: typeof params.text === "string" ? params.text : "",
  }));
  const { colors } = useTheme();
  return (
    <NewSessionProvider initialRepository={initial.repository} initialText={initial.text}>
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="repo" options={{ ...SHEET_OPTIONS, sheetAllowedDetents: [0.75, 1] }} />
        <Stack.Screen name="agent" options={{ ...SHEET_OPTIONS, sheetAllowedDetents: [0.75, 1] }} />
        <Stack.Screen
          name="add"
          options={{
            presentation: "transparentModal",
            animation: "fade",
            contentStyle: { backgroundColor: "transparent" },
          }}
        />
      </Stack>
    </NewSessionProvider>
  );
}
