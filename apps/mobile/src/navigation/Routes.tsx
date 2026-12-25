/**
 * The app's screens and the one rule that moves a person between them: the
 * sessions screens exist only while signed in, and sign-in only while signed
 * out; while sign-in is still being restored, the last recorded state decides.
 * Nothing else in the app navigates by itself; a session screen is left
 * only by the person, or by the account being signed out. Every screen draws
 * its own pinned top bar (`src/ui/TopBar.tsx`), so the system's header is off.
 */
import { Stack } from "expo-router";
import { type Services, useSignedInScreens } from "../services";
import { useTheme } from "../theme/theme";
import { SHEET_OPTIONS } from "../ui/Sheet";

// Session details. The menu fades itself in over the session it belongs to,
// because the system's fade ignores taps until it ends; a list with a footer
// of buttons opens at full height so the buttons are in reach.
export const SESSION_MENU_OPTIONS = {
  presentation: "transparentModal",
  animation: "none",
  headerShown: false,
  contentStyle: { backgroundColor: "transparent" },
} as const;
const TALL_SHEET = { ...SHEET_OPTIONS, sheetAllowedDetents: [1] };
const FULL_SCREEN = { presentation: "fullScreenModal", headerShown: false } as const;

export function Routes(props: { readonly services: Services }) {
  const signedIn = useSignedInScreens(props.services.auth);
  const { colors } = useTheme();
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }}>
      {/* Home is first and unguarded: the stack falls back to it whenever a guarded screen goes away, and it sends a signed-out person to sign-in itself (`app/index.tsx`). */}
      <Stack.Screen name="index" />
      <Stack.Protected guard={signedIn}>
        {/* Search, the side menu, and settings. */}
        {/* Pushed like every other page: a fade here read as a flicker, worst going to and from Archived. */}
        <Stack.Screen name="search" />
        <Stack.Screen
          name="menu"
          options={{
            // The drawer slides itself in over the list, which stays drawn beneath.
            presentation: "transparentModal",
            animation: "none",
            contentStyle: { backgroundColor: "transparent" },
          }}
        />
        <Stack.Screen name="settings" />
        {/* Where an outside service's sign-in returns when the system opens the app by its link. */}
        <Stack.Screen name="connections/finished" />
        {/* End of search, the side menu, and settings. */}
        <Stack.Screen name="sessions/index" />
        <Stack.Screen name="sessions/[id]" />
        {/* Starting a session: the new-session screen and its sheets (`app/new/`). */}
        {/* Opened over Home at launch without a slide, so the app simply starts there (`app/index.tsx`). */}
        <Stack.Screen
          name="new"
          options={({ route }) =>
            (route.params as { launch?: string } | undefined)?.launch === "1"
              ? { animation: "none" }
              : {}
          }
        />
        {/* The session screen's own sheets: the model for the next run. */}
        <Stack.Screen name="sessions/[id]/model" options={SHEET_OPTIONS} />
        {/* End of the session screen's sheets. */}
        {/*
          Session details: the "…" menu over the session, the side panel's
          views as system sheets, and the terminal over the whole screen.
          Only their presentation is set here; each screen draws its own bar.
        */}
        <Stack.Screen name="sessions/[id]/menu" options={SESSION_MENU_OPTIONS} />
        <Stack.Screen name="sessions/[id]/changes/index" options={TALL_SHEET} />
        <Stack.Screen name="sessions/[id]/changes/[file]" options={TALL_SHEET} />
        <Stack.Screen name="sessions/[id]/pull-request" options={TALL_SHEET} />
        <Stack.Screen name="sessions/[id]/side-chat" options={TALL_SHEET} />
        <Stack.Screen name="sessions/[id]/sandbox" options={SHEET_OPTIONS} />
        <Stack.Screen name="sessions/[id]/commands" options={TALL_SHEET} />
        <Stack.Screen name="sessions/[id]/agents" options={SHEET_OPTIONS} />
        <Stack.Screen name="sessions/[id]/preview" options={SHEET_OPTIONS} />
        <Stack.Screen name="sessions/[id]/context" options={SHEET_OPTIONS} />
        <Stack.Screen name="sessions/[id]/terminal" options={FULL_SCREEN} />
      </Stack.Protected>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="sign-in" />
      </Stack.Protected>
    </Stack>
  );
}
