/**
 * The home screen's list, grouped as the web sidebar groups it
 * (`groupSessions` in `@oncue/client`): Working, Pinned, and one folder per
 * repository, under filters for what needs the person and what is working.
 * Archived sessions are found through search and the menu, not here. Pure:
 * everything it shows arrives in its props.
 */
import {
  activityLabel,
  groupSessions,
  lastWorked,
  type SeenRuns,
  type SessionActivity,
  type SessionListRow,
  type SessionSummary,
  type SetupState,
  type SidebarGroups,
  type SidebarPreferences,
  STATUS_LABELS,
} from "@oncue/client";
import { useMemo, useState } from "react";
import { Platform, Pressable, RefreshControl, SectionList, StyleSheet, View } from "react-native";
import { Banner, EmptyState } from "../components/common";
import { useTheme } from "../theme/theme";
import { SPACE } from "../theme/tokens";
import { FilterPill } from "../ui/FilterPill";
import { Icon } from "../ui/Icon";
import { type RowLine, SessionRow } from "../ui/SessionRow";
import type { MarkKind } from "../ui/StatusMark";
import { Text } from "../ui/Text";
import { SetupPanel, type SetupStepKey } from "./SetupPanel";

export type ListProblem = "unreachable" | "offline" | "blocked" | null;

export type SessionListViewProps = {
  /** `null` while nothing is known yet: no saved list and no answer. */
  readonly rows: readonly SessionListRow[] | null;
  readonly preferences?: SidebarPreferences;
  readonly seen?: SeenRuns;
  readonly setup: SetupState | null;
  readonly problem: ListProblem;
  readonly refreshing: boolean;
  readonly now?: number;
  /** How far the list starts below the screen's top, under the pinned bar. */
  readonly topInset?: number;
  readonly bottomInset?: number;
  readonly onRefresh: () => void;
  readonly onOpen: (sessionId: string) => void;
  readonly onOpenWeb: () => void;
  /** A setup step the phone can finish itself; absent, the steps are only shown. */
  readonly onSetupStep?: (step: SetupStepKey) => void;
  /** Holds the row's own actions (pin, archive, delete); absent, a long press does nothing. */
  readonly onRowActions?: (session: SessionSummary, pageY: number | null) => void;
  /** A new session in this repository, from the folder's own button. */
  readonly onNewIn?: (repository: string) => void;
  /** The filter, when the screen keeps it (the menu can choose one); absent, the list keeps its own. */
  readonly filter?: ListFilter;
  readonly onFilter?: (filter: ListFilter) => void;
};

export type ListFilter = "all" | "needs_you" | "working";

type Section = {
  readonly key: string;
  readonly title: string;
  /** The repository's full name, shown in place of its folder's short name. */
  readonly repository: string | null;
  readonly data: readonly SessionSummary[];
  /** How many rows a collapsed section holds but does not show. */
  readonly hidden: number;
  /** Whether the section has a header. A filtered list has none. */
  readonly header: boolean;
  /** Whether tapping the header folds it: a repository's folder does. */
  readonly folds: boolean;
};

/**
 * What a list row may carry beyond the client's parsed shape, once the list
 * route reports it: why a session waits, what a working run is doing, and
 * what it changed. Read loosely, so a row without them reads as before.
 */
export type RowExtras = {
  readonly waitingReason: string | null;
  readonly activity: string | null;
  readonly changes: {
    readonly files: number;
    readonly additions: number;
    readonly deletions: number;
  } | null;
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function rowExtrasOf(row: SessionListRow): RowExtras {
  const raw = row as unknown as Readonly<Record<string, unknown>>;
  const changes = raw.changes;
  let parsed: RowExtras["changes"] = null;
  if (typeof changes === "object" && changes !== null) {
    const record = changes as Readonly<Record<string, unknown>>;
    const files = count(record.files ?? record.changedFiles);
    const additions = count(record.added);
    const deletions = count(record.removed);
    if (files !== null && additions !== null && deletions !== null && files > 0) {
      parsed = { files, additions, deletions };
    }
  }
  return { waitingReason: text(raw.waitingReason), activity: text(raw.activity), changes: parsed };
}

/** A row's mark: the trail while working, yellow for needs you, blue or red for a result not opened yet. */
export function markOf(activity: SessionActivity): MarkKind {
  switch (activity.kind) {
    case "working":
      return "working";
    case "needs_you":
      return "needs_you";
    case "finished":
      return activity.outcome === "failed" || activity.outcome === "blocked" ? "failed" : "new";
    case "idle":
      return "none";
  }
}

/** The row's second line: only what tells the person something. */
export function rowLineOf(session: SessionSummary, extras: RowExtras | undefined): RowLine | null {
  const { activity } = session;
  switch (activity.kind) {
    case "needs_you":
      return extras?.waitingReason == null
        ? null
        : { tone: "needs_you", text: extras.waitingReason };
    case "working":
      return extras?.activity == null ? null : { tone: "working", text: extras.activity };
    case "finished":
      if (activity.outcome === "failed" || activity.outcome === "blocked") {
        return { tone: "failed", text: STATUS_LABELS[activity.outcome] };
      }
      return extras?.changes == null ? null : { tone: "plain", text: changesLine(extras.changes) };
    case "idle":
      return null;
  }
}

export function changesLine(changes: NonNullable<RowExtras["changes"]>): string {
  return `+${changes.additions} −${changes.deletions} · ${changes.files} ${
    changes.files === 1 ? "file" : "files"
  }`;
}

/** "5m", "3h", "2d", "now": the row's quiet time. */
export function shortAgo(at: number, now?: number): string {
  const words = lastWorked(at, now);
  return words === "just now" ? "now" : words.replace(/ ago$/, "");
}

/**
 * A session the list says is waiting on the person needs them, whatever its
 * run's state: the list sets `waitingReason` for a run paused on a model
 * failure, and for the agent's push ask after its run ended, while
 * `waitingForUser` stays false. Such a session gets the yellow mark, its
 * reason, and a place in Working, as any other that needs the person.
 */
export function withWaitingReasons(
  groups: SidebarGroups,
  extras: ReadonlyMap<string, RowExtras>,
): SidebarGroups {
  const waiting = (session: SessionSummary): SessionSummary =>
    !session.archived &&
    session.activity.kind !== "needs_you" &&
    extras.get(session.sessionId)?.waitingReason != null
      ? { ...session, activity: { kind: "needs_you" } }
      : session;
  const pinned = groups.pinned.map(waiting);
  const folders = groups.folders.map((folder) => ({
    ...folder,
    sessions: folder.sessions.map(waiting),
  }));
  const inWorking = new Set(groups.working.map((session) => session.sessionId));
  const added = [...pinned, ...folders.flatMap((folder) => folder.sessions)].filter(
    (session) => session.activity.kind === "needs_you" && !inWorking.has(session.sessionId),
  );
  return {
    ...groups,
    pinned,
    folders,
    working: [...groups.working.map(waiting), ...added].sort(
      (a, b) => b.lastActiveAt - a.lastActiveAt,
    ),
  };
}

export function SessionListView(props: SessionListViewProps) {
  const { colors } = useTheme();
  const { rows, setup, problem } = props;
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [ownFilter, setOwnFilter] = useState<ListFilter>("all");
  const filter = props.filter ?? ownFilter;
  const setFilter = (next: ListFilter) => {
    setOwnFilter(next);
    props.onFilter?.(next);
  };
  const extras = useMemo(
    () => new Map((rows ?? []).map((row) => [row.sessionId, rowExtrasOf(row)])),
    [rows],
  );
  const groups = useMemo(
    () =>
      rows === null
        ? null
        : withWaitingReasons(
            groupSessions(rows, {
              ...(props.preferences === undefined ? {} : { preferences: props.preferences }),
              ...(props.seen === undefined ? {} : { seen: props.seen }),
            }),
            extras,
          ),
    [rows, props.preferences, props.seen, extras],
  );
  const needing = groups?.working.filter((s) => s.activity.kind === "needs_you") ?? [];
  const working = groups?.working.filter((s) => s.activity.kind === "working") ?? [];

  const sections = useMemo((): readonly Section[] => {
    if (groups === null) {
      return [];
    }
    if (filter !== "all") {
      const kind = filter === "needs_you" ? "needs_you" : "working";
      const data = groups.working.filter((session) => session.activity.kind === kind);
      return [
        {
          key: `filter:${filter}`,
          title: "",
          repository: null,
          data,
          hidden: 0,
          header: false,
          folds: false,
        },
      ];
    }
    const list: Section[] = [];
    const add = (
      key: string,
      title: string,
      repository: string | null,
      data: readonly SessionSummary[],
      folds: boolean,
      collapsedByDefault: boolean,
    ) => {
      if (data.length === 0) {
        return;
      }
      const collapsed = folds && collapsedByDefault !== opened.has(key);
      list.push({
        key,
        title,
        repository,
        data: collapsed ? [] : data,
        hidden: collapsed ? data.length : 0,
        header: true,
        folds,
      });
    };
    add("working", "Working", null, groups.working, false, false);
    add("pinned", "Pinned", null, groups.pinned, false, false);
    for (const folder of groups.folders) {
      add(
        `folder:${folder.key}`,
        folder.name,
        folder.repository,
        folder.sessions,
        true,
        folder.collapsed,
      );
    }
    return list;
  }, [groups, opened, filter]);

  const toggle = (key: string) =>
    setOpened((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });

  const unfinished = setup !== null && setup.kind !== "ready" ? setup : null;
  const header = (
    <>
      {unfinished === null ? null : (
        <SetupPanel
          setup={unfinished}
          onOpenWeb={props.onOpenWeb}
          onCheckAgain={props.onRefresh}
          {...(props.onSetupStep === undefined ? {} : { onStep: props.onSetupStep })}
        />
      )}
      {problem === "blocked" ? (
        <Banner
          tone="caution"
          title="This account isn't enabled"
          sentence="Whoever runs this deployment has not added you to it."
        />
      ) : null}
      {problem === "unreachable" || problem === "offline" ? (
        <Banner
          title={problem === "offline" ? "You're offline" : "Can't reach OnCue"}
          sentence={
            rows === null
              ? "Nothing is saved on this phone yet. Pull down to try again."
              : "Showing the list saved on this phone. Pull down to try again."
          }
        />
      ) : null}
      {/* "All" alone filters nothing, so the row shows only once there is something to pick. */}
      {needing.length > 0 || working.length > 0 || filter !== "all" ? (
        <View style={styles.filters} accessibilityRole="tablist">
          <FilterPill label="All" selected={filter === "all"} onPress={() => setFilter("all")} />
          {needing.length > 0 || filter === "needs_you" ? (
            <FilterPill
              label="Needs you"
              count={needing.length}
              needsYou
              selected={filter === "needs_you"}
              onPress={() => setFilter("needs_you")}
            />
          ) : null}
          {working.length > 0 || filter === "working" ? (
            <FilterPill
              label="Working"
              count={working.length}
              selected={filter === "working"}
              onPress={() => setFilter("working")}
            />
          ) : null}
        </View>
      ) : null}
    </>
  );

  const empty = rows !== null && sections.length === 0 && filter === "all";
  const top = props.topInset ?? 0;
  const ios = Platform.OS === "ios";
  return (
    <SectionList
      sections={sections as Section[]}
      // By session alone (the list scopes keys to their section), so a read
      // that reorders rows keeps each row mounted and a tap in progress lands.
      keyExtractor={(session) => session.sessionId}
      stickySectionHeadersEnabled={false}
      // A screenful of rows and headers at once; the rest are drawn as they scroll in.
      initialNumToRender={30}
      // On iOS the inset keeps the pull-to-refresh spinner below the pinned bar.
      {...(ios
        ? {
            contentInset: { top },
            contentOffset: { x: 0, y: -top },
            scrollIndicatorInsets: { top },
            automaticallyAdjustContentInsets: false,
          }
        : {})}
      refreshControl={
        <RefreshControl
          refreshing={props.refreshing}
          onRefresh={props.onRefresh}
          tintColor={colors.muted}
          progressViewOffset={top}
        />
      }
      ListHeaderComponent={header}
      ListEmptyComponent={
        empty && unfinished === null ? (
          <EmptyState title="No sessions yet" sentence="Ask OnCue to build something below." />
        ) : rows === null && problem === null ? (
          <EmptyState title="Loading sessions" sentence="Reading your sessions from OnCue." />
        ) : undefined
      }
      contentContainerStyle={[
        empty || rows === null ? styles.fill : null,
        {
          paddingTop: ios ? 0 : top,
          // An empty state centres in the space below the bar, not the whole screen.
          paddingBottom:
            (props.bottomInset ?? 0) + (empty || rows === null ? (ios ? top : 0) : SPACE.xxl),
        },
      ]}
      renderSectionHeader={({ section }) =>
        !section.header ? null : (
          <View style={styles.header}>
            <Pressable
              accessibilityRole={section.folds ? "button" : "header"}
              {...(section.folds ? { accessibilityState: { expanded: section.hidden === 0 } } : {})}
              accessibilityLabel={`${section.repository ?? section.title}${section.hidden > 0 ? `, ${section.hidden} hidden` : ""}`}
              disabled={!section.folds}
              onPress={() => toggle(section.key)}
              style={styles.headerName}
            >
              {section.repository === null ? null : (
                <Icon name="folder" size="sm" color={colors.text} />
              )}
              <Text
                variant={section.folds ? "callout" : "sub"}
                tone={section.folds ? "text" : "muted"}
                strong
                numberOfLines={1}
                style={styles.headerTitle}
              >
                {section.repository ?? section.title}
              </Text>
              <View style={styles.headerGap} />
              {section.hidden > 0 ? (
                <>
                  <Text variant="sub" tone="faint">
                    {String(section.hidden)}
                  </Text>
                  <Icon name="chevronRight" size="xs" color={colors.faint} />
                </>
              ) : null}
            </Pressable>
            {section.repository !== null && props.onNewIn !== undefined ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`New session in ${section.repository}`}
                hitSlop={10}
                onPress={() => props.onNewIn?.(section.repository as string)}
                style={styles.headerAction}
              >
                <Icon name="edit" size="sm" color={colors.muted} />
              </Pressable>
            ) : null}
          </View>
        )
      }
      renderSectionFooter={({ section }) =>
        section.header || section.data.length > 0 ? null : (
          <Text variant="callout" tone="muted" style={styles.none}>
            {filter === "needs_you" ? "Nothing needs you." : "Nothing is working."}
          </Text>
        )
      }
      renderItem={({ item }) => {
        const finished = item.activity.kind === "finished";
        const quiet = item.activity.kind === "idle" || finished;
        // A session never says "Done", to a screen reader either.
        const label =
          item.activity.kind === "finished" && item.activity.outcome === "completed"
            ? "Finished, not opened yet"
            : activityLabel(item.activity);
        return (
          <SessionRow
            mark={markOf(item.activity)}
            {...(label === null ? {} : { markLabel: label })}
            title={item.title}
            line={rowLineOf(item, extras.get(item.sessionId))}
            tail={quiet ? shortAgo(item.lastActiveAt, props.now) : null}
            unread={finished}
            onPress={() => props.onOpen(item.sessionId)}
            {...(props.onRowActions === undefined
              ? {}
              : { onLongPress: (pageY: number | null) => props.onRowActions?.(item, pageY) })}
            accessibilityHint="Opens the session"
            testID={`session-row-${item.sessionId}`}
          />
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flexGrow: 1 },
  filters: {
    flexDirection: "row",
    gap: 6,
    paddingTop: SPACE.xs,
    paddingHorizontal: SPACE.lg,
    paddingBottom: 6,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingTop: 18,
    paddingHorizontal: SPACE.xl,
    paddingBottom: 6,
  },
  headerName: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10, minWidth: 0 },
  headerTitle: { flexShrink: 1 },
  headerGap: { flex: 1 },
  headerAction: { paddingLeft: SPACE.sm },
  none: { paddingHorizontal: SPACE.xl, paddingTop: SPACE.lg },
});
