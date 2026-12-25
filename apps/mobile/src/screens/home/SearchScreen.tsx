/**
 * Search: sessions by title, narrowed to one repository, with archived
 * sessions when the switch says so; and, opened from the menu, the archived
 * list alone. It reads the list this phone saved first and then the server's
 * once, as the list does; matching is the client package's (`groupSessions`).
 * A row opens its session, and a long press holds its own actions.
 */
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  groupSessions,
  type SeenRuns,
  type SessionListRow,
  type SessionSummary,
  type SidebarPreferences,
} from "@oncue/client";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { listSessions, readSidebarPreferences } from "../../api/routes";
import { Screen } from "../../components/common";
import { useServices } from "../../services";
import { markOf, shortAgo } from "../../sessions/SessionListView";
import { useTheme } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { FilterPill } from "../../ui/FilterPill";
import { Icon } from "../../ui/Icon";
import { StatusMark } from "../../ui/StatusMark";
import { Text } from "../../ui/Text";
import { Toggle } from "../../ui/Toggle";
import { TopBar, useInsets, useTopBarInset } from "../../ui/TopBar";
import { sessionHref } from "../SessionsScreen";
import { type Confirm, type Tell, useRowActions } from "./row-actions";

export type SearchOptions = {
  readonly query: string;
  readonly repository: string | null;
  readonly includeArchived: boolean;
  readonly archivedOnly: boolean;
};

/** The sessions a search finds, most recently worked on first. Pure. */
export function searchSessions(
  rows: readonly SessionListRow[],
  options: SearchOptions,
  seen?: SeenRuns,
): readonly SessionSummary[] {
  const groups = groupSessions(rows, {
    query: options.query,
    ...(seen === undefined ? {} : { seen }),
  });
  const open = options.archivedOnly
    ? []
    : [...groups.pinned, ...groups.folders.flatMap((folder) => folder.sessions)];
  const archived = options.archivedOnly || options.includeArchived ? groups.archived : [];
  return [...open, ...archived]
    .filter((session) => options.repository === null || session.repository === options.repository)
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt);
}

/** A title cut where the query matches, for drawing the matches marked. Pure. */
export function matchParts(
  title: string,
  query: string,
): readonly { readonly text: string; readonly match: boolean }[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return [{ text: title, match: false }];
  }
  const parts: { text: string; match: boolean }[] = [];
  const lower = title.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    if (at > from) {
      parts.push({ text: title.slice(from, at), match: false });
    }
    parts.push({ text: title.slice(at, at + needle.length), match: true });
    from = at + needle.length;
  }
  if (from < title.length) {
    parts.push({ text: title.slice(from), match: false });
  }
  return parts;
}

function ResultRow(props: {
  readonly session: SessionSummary;
  readonly query: string;
  readonly onPress: () => void;
  readonly onLongPress: (pageY: number | null) => void;
}) {
  const { colors } = useTheme();
  const { session } = props;
  const meta = [session.repository, session.archived ? "Archived" : null]
    .filter((part): part is string => part !== null)
    .join(" · ");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={session.title}
      accessibilityHint="Opens the session"
      accessibilityActions={[{ name: "longpress", label: "More actions" }]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "longpress") {
          props.onLongPress(null);
        }
      }}
      onPress={props.onPress}
      onLongPress={(event) => props.onLongPress(event.nativeEvent.pageY)}
      style={({ pressed }) => [styles.row, pressed ? { backgroundColor: colors.surface } : null]}
      testID={`search-row-${session.sessionId}`}
    >
      <StatusMark kind={markOf(session.activity)} />
      <View style={styles.rowText}>
        <Text variant="row" tone={session.archived ? "muted" : "text"} numberOfLines={1}>
          {matchParts(session.title, props.query).map((part, index) =>
            part.match ? (
              <Text
                // biome-ignore lint/suspicious/noArrayIndexKey: a title's parts keep their order.
                key={index}
                variant="row"
                style={{ backgroundColor: colors.attentionSoft }}
              >
                {part.text}
              </Text>
            ) : (
              part.text
            ),
          )}
        </Text>
        {meta.length === 0 ? null : (
          <Text variant="sub" tone="muted" numberOfLines={1}>
            {meta}
          </Text>
        )}
      </View>
      <Text variant="sub" tone="faint">
        {shortAgo(session.lastActiveAt)}
      </Text>
    </Pressable>
  );
}

export function SearchScreen(props: {
  /** The repository to search first, from the menu or a link. */
  readonly repository: string | null;
  /** The archived list alone, as the menu's Archived opens it. */
  readonly archivedOnly?: boolean;
  readonly confirm?: Confirm;
  readonly tell?: Tell;
}) {
  const services = useServices();
  const router = useRouter();
  const { colors, scheme } = useTheme();
  const top = useTopBarInset();
  const insets = useInsets();
  const archivedOnly = props.archivedOnly === true;
  const [rows, setRows] = useState<readonly SessionListRow[] | null>(null);
  const [seen, setSeen] = useState<SeenRuns>(new Map());
  const [preferences, setPreferences] = useState<SidebarPreferences>(DEFAULT_SIDEBAR_PREFERENCES);
  const [query, setQuery] = useState("");
  const [repository, setRepository] = useState<string | null>(props.repository);
  const [includeArchived, setIncludeArchived] = useState(false);
  const answered = useRef(false);

  const read = useCallback(async () => {
    const [list, saved, kept] = await Promise.all([
      listSessions(services.api),
      readSidebarPreferences(services.api),
      services.cache.readSeenRuns().catch(() => null),
    ]);
    if (list.kind === "listed") {
      answered.current = true;
      setRows(list.sessions);
      await services.cache.writeSessions(list.sessions).catch(() => undefined);
    }
    if (saved.kind === "read") {
      setPreferences(saved.preferences);
    }
    if (kept !== null) {
      setSeen(kept);
    }
  }, [services]);

  useEffect(() => {
    // The saved list first, unless the server has already answered.
    void services.cache.readSessions().then(
      (saved) => {
        if (!answered.current && saved !== null) {
          setRows(saved);
        }
      },
      () => undefined,
    );
    void read();
  }, [services, read]);

  const actions = useRowActions({
    api: services.api,
    preferences,
    onChanged: (saved) => {
      if (saved !== undefined) {
        setPreferences(saved);
      }
      void read();
    },
    ...(props.confirm === undefined ? {} : { confirm: props.confirm, afterMenuMs: 0 }),
    ...(props.tell === undefined ? {} : { tell: props.tell }),
  });

  const repositories = useMemo(
    () =>
      [...new Set((rows ?? []).map((row) => row.repositoryFullName))]
        .filter((name): name is string => name !== null)
        .sort((a, b) => a.localeCompare(b)),
    [rows],
  );
  const found = useMemo(
    () =>
      rows === null
        ? []
        : searchSessions(rows, { query, repository, includeArchived, archivedOnly }, seen).map(
            (session) => ({
              ...session,
              pinned: preferences.pins.includes(session.sessionId),
            }),
          ),
    [rows, query, repository, includeArchived, archivedOnly, seen, preferences],
  );

  const open = (session: SessionSummary) => {
    const row = rows?.find((candidate) => candidate.sessionId === session.sessionId);
    if (row !== undefined) {
      router.push(sessionHref(row));
    }
  };

  const heading =
    rows === null
      ? "Reading sessions"
      : archivedOnly && query.trim().length === 0
        ? found.length === 1
          ? "1 archived session"
          : `${found.length} archived sessions`
        : found.length === 1
          ? "1 session"
          : `${found.length} sessions`;

  return (
    <Screen>
      <FlatList
        data={found}
        keyExtractor={(session) => session.sessionId}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingTop: top, paddingBottom: insets.bottom + SPACE.xxl }}
        ListHeaderComponent={
          <>
            {repositories.length > 1 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.filters}
                accessibilityRole="tablist"
              >
                <FilterPill
                  label="All repositories"
                  selected={repository === null}
                  onPress={() => setRepository(null)}
                />
                {repositories.map((name) => (
                  <FilterPill
                    key={name}
                    label={name}
                    selected={repository === name}
                    onPress={() => setRepository(name)}
                  />
                ))}
              </ScrollView>
            ) : null}
            <Text variant="sub" tone="muted" style={styles.count} accessibilityRole="header">
              {heading}
            </Text>
          </>
        }
        renderItem={({ item }) => (
          <ResultRow
            session={item}
            query={query}
            onPress={() => open(item)}
            onLongPress={(pageY) => actions.open(item, pageY)}
          />
        )}
        ListFooterComponent={
          archivedOnly ? undefined : (
            <View style={[styles.archived, { borderTopColor: colors.line }]}>
              <Icon name="archive" size="sm" color={colors.muted} />
              <Text variant="callout" style={styles.grow}>
                Include archived
              </Text>
              <Toggle
                label="Include archived sessions"
                value={includeArchived}
                onChange={setIncludeArchived}
              />
            </View>
          )
        }
      />
      <TopBar
        right={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel search"
            onPress={() => router.back()}
            hitSlop={10}
          >
            <Text variant="callout" style={styles.cancel}>
              Cancel
            </Text>
          </Pressable>
        }
      >
        <View style={[styles.search, { backgroundColor: colors.surface2 }]}>
          <Icon name="search" size="sm" color={colors.muted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            autoFocus={!archivedOnly}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            clearButtonMode="while-editing"
            keyboardAppearance={scheme}
            placeholder={archivedOnly ? "Search archived" : "Search sessions"}
            placeholderTextColor={colors.faint}
            accessibilityLabel={archivedOnly ? "Search archived sessions" : "Search sessions"}
            style={[styles.input, { color: colors.text }]}
            testID="search-field"
          />
        </View>
      </TopBar>
      {actions.menu}
    </Screen>
  );
}

const styles = StyleSheet.create({
  search: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACE.sm,
    height: 40,
    borderRadius: 20,
    paddingHorizontal: SPACE.md,
  },
  input: { flex: 1, fontSize: 16, paddingVertical: 0 },
  cancel: { fontWeight: "500" },
  filters: { gap: 6, paddingHorizontal: SPACE.lg, paddingTop: SPACE.xs, paddingBottom: 6 },
  count: { paddingTop: 14, paddingHorizontal: SPACE.xl, paddingBottom: 6, fontWeight: "500" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 52,
    paddingVertical: 7,
    paddingHorizontal: SPACE.xl,
  },
  rowText: { flex: 1, minWidth: 0 },
  grow: { flex: 1 },
  archived: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    marginTop: 14,
    paddingTop: 14,
    paddingHorizontal: SPACE.xl,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
