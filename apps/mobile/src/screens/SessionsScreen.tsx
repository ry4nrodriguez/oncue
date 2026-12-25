/**
 * Home: the session list under the pinned bar (the menu on the left, search
 * on the right), and a composer floating above the bottom edge that starts a
 * new session at `/new`; its microphone starts one by dictation. A row opens
 * its session; a long press holds its own actions. While setup is unfinished
 * the list starts with the steps, each finished here on the phone, and no
 * composer is offered.
 */
import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import { useCallback, useRef } from "react";
import { Linking, Pressable, StyleSheet, View } from "react-native";
import { requestOutcome } from "../actions/use-request";
import { requestInstallUrl } from "../api/repositories";
import { Screen } from "../components/common";
import { askToDictate, forgetDictationRequest } from "../dictation/home-request";
import { phoneForeground, phoneTimers } from "../platform/ports";
import { useServices } from "../services";
import { SessionListView } from "../sessions/SessionListView";
import type { SetupStepKey } from "../sessions/SetupPanel";
import { useSessionList } from "../sessions/use-session-list";
import { useTheme } from "../theme/theme";
import { SPACE } from "../theme/tokens";
import { OnCueMark, Wordmark } from "../ui/BrandMark";
import { Composer } from "../ui/Composer";
import { RoundButton } from "../ui/RoundButton";
import { TopBar, useInsets, useTopBarInset } from "../ui/TopBar";
import { setHomeFilter, useHomeFilter } from "./home/home-filter";
import { alertTell, type Confirm, type Tell, useRowActions } from "./home/row-actions";

/** Where a row opens its session, with the words the session screen shows before it reads. */
export function sessionHref(row: {
  readonly sessionId: string;
  readonly title: string | null;
  readonly repositoryFullName: string | null;
  readonly taskBranch: string | null;
  readonly baseBranch?: string | null;
}) {
  const place = [row.repositoryFullName, row.taskBranch ?? row.baseBranch]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" · ");
  return {
    pathname: "/sessions/[id]" as const,
    params: { id: row.sessionId, title: row.title ?? "Session", place },
  };
}

/** How far the list's end sits above the floating composer. */
const COMPOSER_ROOM = 84;

export function SessionsScreen(props: {
  /** Tests pass their own; the phone uses the system's alerts. */
  readonly confirm?: Confirm;
  readonly tell?: Tell;
}) {
  const services = useServices();
  const { colors } = useTheme();
  const router = useRouter();
  const visible = useIsFocused();
  const top = useTopBarInset();
  const insets = useInsets();
  const filter = useHomeFilter();
  const list = useSessionList({
    api: services.api,
    cache: services.cache,
    foreground: phoneForeground,
    timers: phoneTimers,
    isOffline: services.network.isOffline,
    visible,
  });
  // The first focus is the mount, which already reads; each return to the screen reads again.
  const focused = useRef(false);
  const { reload } = list;
  useFocusEffect(
    useCallback(() => {
      if (focused.current) {
        reload();
      }
      focused.current = true;
    }, [reload]),
  );
  const actions = useRowActions({
    api: services.api,
    preferences: list.preferences,
    onChanged: reload,
    ...(props.confirm === undefined ? {} : { confirm: props.confirm, afterMenuMs: 0 }),
    ...(props.tell === undefined ? {} : { tell: props.tell }),
  });
  const tell = props.tell ?? alertTell;

  const setupStep = (step: SetupStepKey) => {
    if (step === "model") {
      router.push("/settings/providers");
    } else if (step === "modal") {
      router.push("/settings/modal");
    } else {
      // GitHub's install page returns to the deployment, not the app; coming
      // back to the foreground reads the account again.
      void requestInstallUrl(services.api).then((result) => {
        if (result.kind === "minted") {
          void Linking.openURL(result.installUrl);
        } else {
          tell("Couldn't open GitHub", requestOutcome(result).problem ?? "Try again.");
        }
      });
    }
  };

  const ready = list.setup === null || list.setup.kind === "ready";
  return (
    <Screen>
      <SessionListView
        rows={list.rows}
        preferences={list.preferences}
        seen={list.seen}
        setup={list.setup}
        problem={list.problem}
        refreshing={list.refreshing}
        topInset={top}
        bottomInset={insets.bottom + (ready ? COMPOSER_ROOM : 0)}
        filter={filter}
        onFilter={setHomeFilter}
        onRefresh={list.refresh}
        onOpen={(sessionId) => {
          const row = list.rows?.find((candidate) => candidate.sessionId === sessionId);
          router.push(
            sessionHref(
              row ?? {
                sessionId,
                title: null,
                repositoryFullName: null,
                taskBranch: null,
              },
            ),
          );
        }}
        onOpenWeb={() => {
          void Linking.openURL(`${services.config.origin}/setup`);
        }}
        onSetupStep={setupStep}
        onRowActions={actions.open}
        onNewIn={(repository) => router.push({ pathname: "/new", params: { repository } })}
      />
      <TopBar
        centred
        left={<RoundButton icon="menu" label="Menu" onPress={() => router.push("/menu")} />}
        right={
          <RoundButton
            icon="search"
            label="Search sessions"
            onPress={() => router.push("/search")}
          />
        }
      >
        <View style={styles.brand}>
          <OnCueMark size={22} />
          <Wordmark color={colors.text} />
        </View>
      </TopBar>
      {ready ? (
        <View style={[styles.composer, { bottom: Math.max(insets.bottom, SPACE.md) }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Start a new session"
            onPress={() => {
              forgetDictationRequest();
              router.push("/new");
            }}
            testID="home-composer"
          >
            {/* Drawn as the composer it opens; the typing happens on the new-session screen. */}
            <View pointerEvents="none" accessibilityElementsHidden>
              <Composer
                placeholder="Ask OnCue to build something"
                value=""
                onAdd={() => undefined}
                dictation={{ label: "Dictate", state: "idle" }}
              />
            </View>
          </Pressable>
          {/* Beside the composer's button, not inside it, where a screen reader could not reach it. */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dictate a new session"
            onPress={() => {
              askToDictate();
              router.push("/new");
            }}
            style={styles.mic}
            testID="home-mic"
          />
        </View>
      ) : null}
      {actions.menu}
    </Screen>
  );
}

const styles = StyleSheet.create({
  brand: { flexDirection: "row", alignItems: "center", gap: SPACE.sm },
  composer: { position: "absolute", left: SPACE.md, right: SPACE.md },
  // Over the drawn microphone: the composer's padding, Send, and the gap, less two points to centre it.
  mic: { position: "absolute", right: 46, bottom: 5, width: 44, height: 44 },
});
