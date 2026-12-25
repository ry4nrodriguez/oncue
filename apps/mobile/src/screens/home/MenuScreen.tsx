/**
 * The side menu: a drawer that slides in over the list from the left, with
 * the way to the sessions, to what needs the person, to the archived ones,
 * to Settings, and to each repository's sessions, then the profile and a
 * button for a new session. Its counts come from the list this phone saved,
 * so opening it sends no request. A tap on the dimmed list closes it.
 */
import {
  groupSessions,
  type SeenRuns,
  type SessionListRow,
  type SidebarGroups,
} from "@oncue/client";
import { useRouter } from "expo-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Animated, Easing, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { GitHubPicture } from "../../account/github-picture";
import { useServices } from "../../services";
import type { ListFilter } from "../../sessions/SessionListView";
import { useTheme } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { OnCueMark, Wordmark } from "../../ui/BrandMark";
import { Button } from "../../ui/Button";
import { Count } from "../../ui/FilterPill";
import { Icon, type IconName } from "../../ui/Icon";
import { useReducedMotion } from "../../ui/motion";
import { StatusMark } from "../../ui/StatusMark";
import { Text } from "../../ui/Text";
import { useInsets } from "../../ui/TopBar";
import { homeFilter, setHomeFilter } from "./home-filter";

export const DRAWER_WIDTH = 314;

export type MenuCounts = {
  readonly needsYou: number;
  readonly repositories: readonly { readonly name: string; readonly count: number }[];
};

/** What the menu counts, from a saved list. Pure. */
export function menuCounts(rows: readonly SessionListRow[] | null, seen?: SeenRuns): MenuCounts {
  if (rows === null) {
    return { needsYou: 0, repositories: [] };
  }
  const groups: SidebarGroups = groupSessions(rows, seen === undefined ? {} : { seen });
  const byRepository = new Map<string, number>();
  for (const row of rows) {
    if (row.state === "active" && row.repositoryFullName !== null) {
      byRepository.set(row.repositoryFullName, (byRepository.get(row.repositoryFullName) ?? 0) + 1);
    }
  }
  return {
    needsYou: groups.working.filter((session) => session.activity.kind === "needs_you").length,
    repositories: [...byRepository]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function Item(props: {
  readonly label: string;
  readonly icon?: IconName;
  readonly lead?: ReactNode;
  readonly on?: boolean;
  readonly tail?: ReactNode;
  readonly small?: boolean;
  readonly onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.on === true }}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.item,
        props.on || pressed ? { backgroundColor: colors.surface2 } : null,
      ]}
    >
      <View style={styles.lead}>
        {props.lead ??
          (props.icon === undefined ? null : (
            <Icon name={props.icon} size={props.small ? "sm" : "md"} color={colors.text} />
          ))}
      </View>
      <Text variant="row" strong={props.on === true} numberOfLines={1} style={styles.grow}>
        {props.label}
      </Text>
      {props.tail ?? null}
    </Pressable>
  );
}

export function MenuScreen() {
  const services = useServices();
  const router = useRouter();
  const { colors, shadows } = useTheme();
  const insets = useInsets();
  const still = useReducedMotion();
  const [counts, setCounts] = useState<MenuCounts>({ needsYou: 0, repositories: [] });
  const shown = useRef(new Animated.Value(0)).current;
  const closing = useRef(false);
  const filter: ListFilter = homeFilter();

  useEffect(() => {
    void Promise.all([services.cache.readSessions(), services.cache.readSeenRuns()]).then(
      ([rows, seen]) => setCounts(menuCounts(rows, seen)),
      () => undefined,
    );
  }, [services]);

  useEffect(() => {
    Animated.timing(shown, {
      toValue: 1,
      duration: still ? 0 : 260,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [shown, still]);

  /** Slides the drawer away, then leaves, then does what was chosen. */
  const close = (then?: () => void) => {
    if (closing.current) {
      return;
    }
    closing.current = true;
    Animated.timing(shown, {
      toValue: 0,
      duration: still ? 0 : 200,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true,
    }).start(() => {
      router.back();
      then?.();
    });
  };

  const home = (next: ListFilter) => close(() => setHomeFilter(next));

  return (
    <View style={styles.fill}>
      <Animated.View
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim, opacity: shown }]}
      >
        <Pressable
          style={styles.fill}
          accessibilityRole="button"
          accessibilityLabel="Close menu"
          onPress={() => close()}
          testID="menu-close"
        />
      </Animated.View>
      <Animated.View
        accessibilityViewIsModal
        accessibilityLabel="Main"
        style={[
          styles.drawer,
          {
            backgroundColor: colors.bg,
            boxShadow: shadows.menu,
            paddingTop: insets.top + SPACE.sm,
            paddingBottom: insets.bottom + SPACE.lg,
            transform: [
              {
                translateX: shown.interpolate({
                  inputRange: [0, 1],
                  outputRange: [-DRAWER_WIDTH - 24, 0],
                }),
              },
            ],
          },
        ]}
      >
        <View style={styles.brand}>
          <OnCueMark size={28} />
          <Wordmark cell={3} color={colors.text} />
        </View>
        <ScrollView style={styles.grow} contentContainerStyle={styles.items}>
          <Item label="Sessions" icon="list" on={filter === "all"} onPress={() => home("all")} />
          <Item
            label="Needs you"
            lead={<StatusMark kind="needs_you" />}
            on={filter === "needs_you"}
            tail={counts.needsYou > 0 ? <Count value={counts.needsYou} needsYou /> : null}
            onPress={() => home("needs_you")}
          />
          <Item
            label="Archived"
            icon="archive"
            onPress={() =>
              close(() => router.push({ pathname: "/search", params: { archived: "only" } }))
            }
          />
          <Item
            label="Settings"
            icon="settings"
            onPress={() => close(() => router.push("/settings"))}
          />
          {counts.repositories.length === 0 ? null : (
            <>
              <Text variant="sub" tone="muted" style={styles.label}>
                Repositories
              </Text>
              {counts.repositories.map((repository) => (
                <Item
                  key={repository.name}
                  label={repository.name}
                  icon="folder"
                  small
                  tail={
                    <Text variant="sub" tone="muted">
                      {String(repository.count)}
                    </Text>
                  }
                  onPress={() =>
                    close(() =>
                      router.push({ pathname: "/search", params: { repo: repository.name } }),
                    )
                  }
                />
              ))}
            </>
          )}
          {__DEV__ ? (
            <Item
              label="Component gallery"
              icon="preview"
              small
              onPress={() => close(() => router.push("/dev/gallery"))}
            />
          ) : null}
        </ScrollView>
        <View style={styles.foot}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Profile and settings"
            onPress={() => close(() => router.push("/settings"))}
            style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
          >
            <GitHubPicture size={40} auth={services.auth} />
          </Pressable>
          <View style={styles.grow} />
          <Button
            label="New Session"
            icon="plus"
            size="sm"
            onPress={() => close(() => router.push("/new"))}
          />
        </View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flex: 1, minWidth: 0 },
  drawer: { position: "absolute", top: 0, bottom: 0, left: 0, width: DRAWER_WIDTH },
  brand: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACE.md,
    paddingHorizontal: 24,
    paddingTop: SPACE.sm,
    paddingBottom: 22,
  },
  items: { paddingBottom: SPACE.lg },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    height: 48,
    marginHorizontal: SPACE.md,
    paddingHorizontal: SPACE.md,
    borderRadius: 14,
  },
  lead: { width: 22, alignItems: "center" },
  label: { paddingTop: 26, paddingHorizontal: 24, paddingBottom: 6, fontWeight: "500" },
  foot: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACE.md,
    paddingHorizontal: 24,
    paddingTop: SPACE.lg,
  },
});
