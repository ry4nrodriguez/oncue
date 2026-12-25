import { useState } from "react";
import { StyleSheet, View } from "react-native";
import type { SignInProvider } from "../auth/auth";
import { Screen } from "../components/common";
import { useServices } from "../services";
import { useTheme } from "../theme/theme";
import { SPACE } from "../theme/tokens";
import { OnCueMark, Wordmark } from "../ui/BrandMark";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Text } from "../ui/Text";
import { useInsets } from "../ui/TopBar";

/** The host a build signs in to, without its scheme: what the line under the button shows. */
export function hostOf(origin: string): string {
  return origin.replace(/^[a-z]+:\/\//, "");
}

const PROVIDER_NAMES: Readonly<Record<SignInProvider, string>> = {
  github: "GitHub",
  google: "Google",
};

/**
 * One button per account the sign-in offers, the first as the main action;
 * the stand-in, which offers none, has a single Continue.
 */
export function SignInScreen() {
  const { auth, config } = useServices();
  const { colors } = useTheme();
  const insets = useInsets();
  // The sign-in under way: a provider, `"plain"` for the stand-in's one button, or none.
  const [busy, setBusy] = useState<SignInProvider | "plain" | null>(null);
  const [failed, setFailed] = useState(false);
  const providers = auth.providers ?? [];
  function start(provider: SignInProvider | null) {
    if (busy !== null) {
      return;
    }
    setBusy(provider ?? "plain");
    setFailed(false);
    void (provider === null ? auth.signIn() : auth.signIn(provider)).then((ok) => {
      setBusy(null);
      setFailed(!ok);
    });
  }
  return (
    <Screen>
      <View style={styles.middle}>
        <OnCueMark size={72} />
        {/* The web's pixel letters, which carry the name for a screen reader. */}
        <Wordmark cell={5} color={colors.text} />
        <Text variant="callout" tone="muted" style={styles.centre}>
          Agents on your cue.
        </Text>
      </View>
      <View style={[styles.foot, { paddingBottom: insets.bottom + 20 }]}>
        {auth.available ? (
          <>
            {failed ? (
              <Text variant="sub" tone="danger" style={styles.centre} accessibilityRole="alert">
                {providers.length === 0
                  ? "The local stack didn't answer. Check that it is running on this origin."
                  : "Sign-in didn't finish. Try again."}
              </Text>
            ) : null}
            {providers.length === 0 ? (
              <Button
                label={busy !== null ? "Signing in…" : "Continue"}
                full
                onPress={() => start(null)}
              />
            ) : (
              providers.map((provider, index) => (
                <Button
                  key={provider}
                  label={
                    busy === provider ? "Signing in…" : `Continue with ${PROVIDER_NAMES[provider]}`
                  }
                  variant={index === 0 ? "primary" : "quiet"}
                  {...(provider === "github" ? { brand: "github" as const } : {})}
                  full
                  disabled={busy !== null && busy !== provider}
                  onPress={() => start(provider)}
                />
              ))
            )}
            <View
              style={styles.host}
              accessible
              accessibilityLabel={`Signs in to ${config.origin}`}
            >
              <Icon name="lock" size="xs" color={colors.muted} />
              <Text variant="sub" tone="muted">
                {hostOf(config.origin)}
              </Text>
            </View>
          </>
        ) : (
          <Text variant="callout" tone="muted" style={styles.centre}>
            This build has no way to sign in.
          </Text>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  middle: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 18,
    paddingHorizontal: SPACE.xxl,
  },
  centre: { textAlign: "center" },
  foot: { paddingHorizontal: 24, gap: 14, alignItems: "center" },
  host: { flexDirection: "row", alignItems: "center", gap: 6 },
});
