/**
 * The session's "…" menu, a route of its own presented over the session
 * (record 25): every side-panel view the browser has, then Pin, Copy branch,
 * Archive, and Delete. Choosing a view replaces the menu with that view's
 * sheet, so closing the sheet lands on the session. Archive with a run open
 * and Delete always ask first, in the browser's words (record 13), and the
 * Worker decides both again.
 */
import { runningAgents, type SidebarPreferences } from "@oncue/client";
import type { SessionView } from "@oncue/protocol";
import * as Clipboard from "expo-clipboard";
import { type Href, useRouter } from "expo-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Alert, Animated, Easing, Pressable, StyleSheet, View } from "react-native";
import { readSidebarPreferences } from "../../api/routes";
import { archiveSession, deleteSession } from "../../api/sessions";
import { saveSidebarPreferences, withPin } from "../../api/settings";
import { type Services, useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { BAR_HEIGHT, SPACE } from "../../theme/tokens";
import { Icon, type IconName } from "../../ui/Icon";
import { useReducedMotion } from "../../ui/motion";
import { Text, type Tone } from "../../ui/Text";
import { useInsets } from "../../ui/TopBar";
import { DetailSession, type SessionDetail } from "./DetailSession";
import { pullRequestWord } from "./model";

export const DELETE_COPY =
  "This erases the conversation, diffs, logs, attachments, and artifacts stored in OnCue, and stops its sandbox. It can't be undone. The GitHub branch and any pull request stay on GitHub.";

export const ARCHIVE_RUN_OPEN_COPY =
  "A run is still working. Archiving cancels it, saves the sandbox's work with a checkpoint, and stops the sandbox. The session moves to Archived, where you can read it and restore it.";

/** The detail sheets the menu opens, in the design's order. */
export const DETAIL_ROUTES = [
  "changes",
  "side-chat",
  "pull-request",
  "sandbox",
  "commands",
  "terminal",
  "agents",
  "preview",
] as const;
export type DetailRoute = (typeof DETAIL_ROUTES)[number];

export function detailHref(sessionId: string, route: DetailRoute | "context"): Href {
  return { pathname: `/sessions/[id]/${route}`, params: { id: sessionId } } as Href;
}

/** The menu's quiet words at a row's end, read from the view. */
export function menuTails(view: SessionView): {
  readonly changes: { readonly additions: number; readonly deletions: number } | null;
  readonly pullRequest: string | null;
  readonly sandbox: "On" | "Off" | null;
  readonly agents: number | null;
} {
  const running = runningAgents(view).length;
  const state = view.sandbox.state;
  return {
    changes:
      view.git.changedFiles.size === 0
        ? null
        : { additions: view.git.additions, deletions: view.git.deletions },
    pullRequest: view.git.pullRequest === null ? null : pullRequestWord(view.git.pullRequest),
    sandbox:
      state === null
        ? null
        : state === "stopped" || state === "failed" || state === "replaced"
          ? "Off"
          : "On",
    agents: running === 0 ? null : running,
  };
}

/** The branch Copy branch copies: the one named so far, else none (record 07). */
export function branchToCopy(detail: Pick<SessionDetail, "view" | "row">): string | null {
  return detail.view.git.namedBranch ?? detail.row?.taskBranch ?? null;
}

type ArchiveOutcome = "done" | "asked" | "failed";

/**
 * Archives as the browser's menu does: a `409 run_open` asks the person, and
 * only their yes sends `cancelOpenRun`. `confirm` resolves with that answer.
 */
export async function archiveFlow(
  services: Pick<Services, "api">,
  sessionId: string,
  confirm: () => Promise<boolean>,
): Promise<ArchiveOutcome> {
  const first = await archiveSession(services.api, sessionId, false);
  if (first.kind === "changed") {
    return "done";
  }
  if (first.kind !== "run_open") {
    return "failed";
  }
  if (!(await confirm())) {
    return "asked";
  }
  const second = await archiveSession(services.api, sessionId, true);
  return second.kind === "changed" ? "done" : "failed";
}

function ask(title: string, message: string, yes: string, destructive: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
      { text: yes, style: destructive ? "destructive" : "default", onPress: () => resolve(true) },
    ]);
  });
}

function Row(props: {
  readonly icon: IconName;
  readonly label: string;
  readonly tail?: ReactNode;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const { colors } = useTheme();
  const tone: Tone = props.danger ? "danger" : "text";
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.item,
        pressed ? { backgroundColor: colors.surface } : null,
        props.disabled ? { opacity: 0.4 } : null,
      ]}
    >
      <Icon name={props.icon} color={props.danger ? colors.danger : colors.text} />
      <Text variant="row" tone={tone} style={styles.label} numberOfLines={1}>
        {props.label}
      </Text>
      {props.tail ?? null}
    </Pressable>
  );
}

function Tail(props: { readonly children: string }) {
  return (
    <Text variant="callout" tone="muted" style={styles.tail}>
      {props.children}
    </Text>
  );
}

export function SessionMenuBody(props: {
  readonly detail: SessionDetail;
  readonly onClose: () => void;
  readonly onOpen: (route: DetailRoute) => void;
  /** Called once the session is archived or deleted, to leave it. */
  readonly onGone: () => void;
}) {
  const { detail } = props;
  const services = useServices();
  const { colors, shadows } = useTheme();
  const insets = useInsets();
  const tails = menuTails(detail.view);
  const branch = branchToCopy(detail);
  const archived = detail.row?.state === "archived";
  const [prefs, setPrefs] = useState<SidebarPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The menu fades itself in: the system's own fade ignores taps until it ends, so a quick tap on a row was lost.
  const still = useReducedMotion();
  const shown = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(shown, {
      toValue: 1,
      duration: still ? 0 : 160,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [shown, still]);

  useEffect(() => {
    let current = true;
    void readSidebarPreferences(services.api).then((result) => {
      if (current && result.kind === "read") {
        setPrefs(result.preferences);
      }
    });
    return () => {
      current = false;
    };
  }, [services]);

  const pinned = prefs?.pins.includes(detail.sessionId) === true;
  const togglePin = async () => {
    if (prefs === null || busy) {
      return;
    }
    setBusy(true);
    const result = await saveSidebarPreferences(
      services.api,
      withPin(prefs, detail.sessionId, !pinned),
    );
    setBusy(false);
    if (result.kind === "read") {
      props.onClose();
    } else {
      setProblem("OnCue couldn't save the pin. Try again.");
    }
  };

  const copyBranch = async () => {
    if (branch === null) {
      return;
    }
    await Clipboard.setStringAsync(branch);
    props.onClose();
  };

  const archive = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    setProblem(null);
    const outcome = await archiveFlow(services, detail.sessionId, () =>
      ask("Archive while it works?", ARCHIVE_RUN_OPEN_COPY, "Archive", false),
    );
    setBusy(false);
    if (outcome === "done") {
      props.onGone();
    } else if (outcome === "failed") {
      setProblem("OnCue couldn't archive the session. Try again.");
    }
  };

  const remove = async () => {
    if (busy || !(await ask("Delete this session?", DELETE_COPY, "Delete", true))) {
      return;
    }
    setBusy(true);
    setProblem(null);
    const result = await deleteSession(services.api, detail.sessionId);
    setBusy(false);
    if (result.kind === "deleted") {
      props.onGone();
    } else {
      setProblem(
        result.kind === "unreachable"
          ? "OnCue couldn't be reached. Check the connection and try again."
          : "OnCue couldn't delete the session. Try again.",
      );
    }
  };

  // The pull request view is for a session with a repository, as the web's tab is.
  const showsPullRequest =
    detail.row === null ||
    detail.row.repositoryFullName !== null ||
    detail.view.git.pullRequest !== null;

  return (
    <Animated.View style={[StyleSheet.absoluteFill, { opacity: shown }]} testID="session-menu">
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={props.onClose}
        accessibilityRole="button"
        accessibilityLabel="Close menu"
        testID="menu-scrim"
      />
      <View
        style={[
          styles.menu,
          {
            top: insets.top + BAR_HEIGHT + 4,
            backgroundColor: colors.elev,
            borderColor: colors.line,
            boxShadow: shadows.menu,
          },
        ]}
        accessibilityRole="menu"
        accessibilityLabel="Session"
        accessibilityViewIsModal
      >
        <Row
          icon="file"
          label="Changes"
          onPress={() => props.onOpen("changes")}
          tail={
            tails.changes === null ? undefined : (
              <Text variant="callout" style={styles.tail}>
                <Text variant="callout" tone="positive">{`+${tails.changes.additions}`}</Text>{" "}
                <Text variant="callout" tone="danger">{`−${tails.changes.deletions}`}</Text>
              </Text>
            )
          }
        />
        <Row icon="chat" label="Side chat" onPress={() => props.onOpen("side-chat")} />
        {!showsPullRequest ? null : (
          <Row
            icon="pullRequest"
            label="Pull request"
            onPress={() => props.onOpen("pull-request")}
            tail={tails.pullRequest === null ? undefined : <Tail>{tails.pullRequest}</Tail>}
          />
        )}
        <Row
          icon="sandbox"
          label="Sandbox"
          onPress={() => props.onOpen("sandbox")}
          tail={
            tails.sandbox === null ? undefined : (
              <View style={styles.dotTail}>
                <View
                  style={[
                    styles.dot,
                    {
                      backgroundColor:
                        tails.sandbox === "On" ? colors.positiveStrong : colors.lineStrong,
                    },
                  ]}
                />
                <Tail>{tails.sandbox}</Tail>
              </View>
            )
          }
        />
        <Row icon="menu" label="Commands" onPress={() => props.onOpen("commands")} />
        <Row icon="terminal" label="Terminal" onPress={() => props.onOpen("terminal")} />
        <Row
          icon="agents"
          label="Agents"
          onPress={() => props.onOpen("agents")}
          tail={tails.agents === null ? undefined : <Tail>{String(tails.agents)}</Tail>}
        />
        <Row icon="preview" label="Preview" onPress={() => props.onOpen("preview")} />
        <View style={[styles.sep, { backgroundColor: colors.line }]} />
        <Row
          icon="pin"
          label={pinned ? "Unpin" : "Pin"}
          disabled={prefs === null || busy}
          onPress={() => void togglePin()}
        />
        {branch === null ? null : (
          <Row icon="copy" label="Copy branch" onPress={() => void copyBranch()} />
        )}
        {archived ? null : (
          <Row icon="archive" label="Archive" disabled={busy} onPress={() => void archive()} />
        )}
        <Row icon="trash" label="Delete" danger disabled={busy} onPress={() => void remove()} />
        {problem === null ? null : (
          <Text variant="sub" tone="danger" style={styles.problem} accessibilityRole="alert">
            {problem}
          </Text>
        )}
      </View>
    </Animated.View>
  );
}

export function SessionMenuScreen(props: { readonly sessionId: string }) {
  const router = useRouter();
  const close = () => {
    if (router.canGoBack()) {
      router.back();
    }
  };
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => (
        <SessionMenuBody
          detail={detail}
          onClose={close}
          onOpen={(route) => router.replace(detailHref(props.sessionId, route))}
          onGone={() => router.dismissTo("/sessions")}
        />
      )}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  menu: {
    position: "absolute",
    right: 12,
    width: 252,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 8,
  },
  item: {
    height: 46,
    paddingHorizontal: 18,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  label: { flex: 1 },
  tail: { fontSize: 14 },
  dotTail: { flexDirection: "row", alignItems: "center", gap: 6 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  sep: { height: StyleSheet.hairlineWidth, marginVertical: 6, marginHorizontal: 18 },
  problem: { paddingHorizontal: SPACE.lg + 2, paddingTop: 6, paddingBottom: 4 },
});
