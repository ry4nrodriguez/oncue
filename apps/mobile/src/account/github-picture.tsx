/**
 * The person's picture for the menu. With Clerk it is the signed-in
 * account's own (`imageUrl`, already the GitHub or Google picture), as the
 * web's is (`apps/web/src/features/auth/profile.ts`). Otherwise, and until
 * Clerk has one, it is the GitHub user who connected the workspace's App, as
 * `/api/me` names them: the login is noted whenever the app reads `/api/me`
 * and kept for the rest of the launch, so the menu sends no request of its own.
 */
import { useState, useSyncExternalStore } from "react";
import { Image, StyleSheet, View } from "react-native";
import type { Auth } from "../auth/auth";
import { useTheme } from "../theme/theme";
import { Icon } from "../ui/Icon";

let login: string | null = null;
const listeners = new Set<() => void>();

/** GitHub logins are letters, digits, and single hyphens; anything else is not put in a URL. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export function noteGitHubLogin(next: string | null): void {
  const valid = next !== null && LOGIN.test(next) ? next : null;
  if (valid === login) {
    return;
  }
  login = valid;
  for (const listener of listeners) {
    listener();
  }
}

export function useGitHubLogin(): string | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => login,
  );
}

/** GitHub's own address for a user's picture, at the size asked for, in pixels. */
export function githubPictureUrl(name: string, pixels: number): string {
  return `https://avatars.githubusercontent.com/${encodeURIComponent(name)}?s=${pixels}`;
}

const NO_ACCOUNT = {
  subscribe: () => () => undefined,
  pictureUrl: () => null,
} satisfies Pick<Auth, "subscribe" | "pictureUrl">;

/** The signed-in account's picture where the sign-in method knows one. */
function useAccountPicture(auth: Pick<Auth, "subscribe" | "pictureUrl">): string | null {
  const read = () => auth.pictureUrl?.() ?? null;
  return useSyncExternalStore(auth.subscribe, read, read);
}

/** The picture in a circle of `size` points; the person icon until it loads, or when there is none. */
export function GitHubPicture(props: {
  readonly size: number;
  /** The app's sign-in, whose account picture comes first. */
  readonly auth?: Pick<Auth, "subscribe" | "pictureUrl">;
}) {
  const { colors } = useTheme();
  const name = useGitHubLogin();
  const account = useAccountPicture(props.auth ?? NO_ACCOUNT);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const candidates = [
    ...(account === null ? [] : [account]),
    ...(name === null ? [] : [githubPictureUrl(name, props.size * 3)]),
  ];
  // The first picture that has not failed to load: the account's, then the GitHub login's.
  const uri = candidates.find((candidate) => !failed.has(candidate)) ?? null;
  const circle = { width: props.size, height: props.size, borderRadius: props.size / 2 };
  return (
    <View style={[styles.wrap, circle, { backgroundColor: colors.surface2 }]}>
      <Icon name="user" size="sm" color={colors.text} />
      {uri === null ? null : (
        <Image
          source={{ uri }}
          style={[StyleSheet.absoluteFill, circle]}
          onError={() => setFailed((before) => new Set([...before, uri]))}
          accessibilityIgnoresInvertColors
          testID="github-picture"
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: "center", justifyContent: "center", overflow: "hidden" },
});
