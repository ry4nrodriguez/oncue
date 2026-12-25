/**
 * One session. The timeline is drawn from the phone's saved log first, then
 * the socket resumes after its last sequence; every event the socket adds is
 * saved before the next one is asked for. The session's own status is the
 * line at the timeline's end and the connection is a pill that shows only
 * while the link is down, so a socket that is reconnecting never reads as an
 * agent that stopped.
 *
 * Everything the browser does in a session is done here too: the floating
 * composer sends, steers, queues, and stops; the one card above it answers
 * whatever the session waits on (record 13). Every command goes through the
 * screen's ledger (`useSessionActions`), which writes it once and never again
 * without a tap.
 */
import {
  canSwitchModel,
  contextMeterOf,
  type HeldEvent,
  isAnotherModel,
  KEEPALIVE_INTERVAL_MS,
  KEEPALIVE_TIMEOUT_MS,
  percentUsed,
  type SocketFactory,
  STATUS_LABELS,
  sandboxIsLive,
  spendWarning,
  type TurnUnit,
} from "@oncue/client";
import { type SessionPlatform, useSession } from "@oncue/client/react";
import { type DisplayStatus, displayStatusOf, type SessionView } from "@oncue/protocol";
import { FlashList, type FlashListRef } from "@shopify/flash-list";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import type { DraftStore } from "../actions/drafts";
import { phoneIds } from "../actions/ids";
import { useSessionActions } from "../actions/use-session-actions";
import { queueAction } from "../api/sessions";
import { EmptyState, Screen } from "../components/common";
import { ConnectionMark, phoneConnectionOf, SessionStatusLine } from "../components/marks";
import { phoneRecognizer } from "../dictation/recognizer";
import { phoneForeground, phoneSocket, phoneTimers } from "../platform/ports";
import { type Services, useAuthState, useServices } from "../services";
import { SPACE } from "../theme/tokens";
import { TimelineRow } from "../timeline/rows";
import { useTurnUnits } from "../timeline/turn-units";
import { useStickToEnd } from "../timeline/use-stick-to-end";
import { liveTurn } from "../timeline/work-line";
import { Capsule } from "../ui/Capsule";
import { ChangesChip } from "../ui/ChangesChip";
import { ABOVE_KEYBOARD, useKeyboardHeight } from "../ui/keyboard";
import { RoundButton } from "../ui/RoundButton";
import { Text } from "../ui/Text";
import { TopBar, useInsets, useTopBarInset } from "../ui/TopBar";
import { type Pickers, phonePickers } from "./new-session/pickers";
import { ArchivedNotice } from "./session/ArchivedNotice";
import { useAttachments } from "./session/Attachments";
import { DecisionDock } from "./session/DecisionDock";
import { decisionOf, dismissPushOffer, pushOfferDismissed } from "./session/decisions";
import { openDraftStore } from "./session/draft-store";
import { modelRowsOf } from "./session/ModelSheet";
import {
  pausedModelFailureOf,
  type RunConnectionState,
  runConnectionStateOf,
} from "./session/model-failure";
import { SessionAddMenu } from "./session/SessionAddMenu";
import { SessionComposer } from "./session/SessionComposer";
import {
  chooseNextModel,
  publishShownRun,
  quoteInSideChat,
  useNextModel,
} from "./session/session-link";
import { useModelKeys } from "./session/use-model-keys";

/**
 * Live text reaches the screen at most ten times a second. The answer's own
 * row paces the words in between (`timeline/reveal.ts`), so this is not seen.
 */
const LIVE_BATCH_MS = 100;

/** The session socket as the phone opens it: bearer, foreground, keepalive, and the saved log. */
export function phoneSessionPlatform(
  services: Services,
  sessionId: string,
  seed: readonly HeldEvent[],
  createSocket: SocketFactory = phoneSocket,
): SessionPlatform {
  const { config, auth, cache, network } = services;
  return {
    createSocket,
    origin: config.origin,
    timers: phoneTimers,
    network,
    foreground: phoneForeground,
    credentials: {
      headers: async () => {
        const token = await auth.token();
        if (token === null) {
          throw new Error("signed out");
        }
        return { Authorization: `Bearer ${token}` };
      },
      refresh: () => auth.refresh(),
    },
    liveBatchMs: LIVE_BATCH_MS,
    keepalive: { intervalMs: KEEPALIVE_INTERVAL_MS, timeoutMs: KEEPALIVE_TIMEOUT_MS },
    history: {
      seed,
      onCommitted: (events) => {
        // A write that fails leaves the saved log short; the next open asks from where it ends.
        void cache.append(sessionId, events).catch(() => undefined);
      },
    },
  };
}

/** Where the session works, from the saved session list: its repository and whether it pushes to an existing branch. */
type Place = {
  readonly repository: string | null;
  readonly existingBranch: boolean;
  /** The session's harness, which decides whether Add offers Approvals. */
  readonly runtime: string | null;
  /** An archived session is read-only: no card answers the agent and the composer gives way to Unarchive. */
  readonly archived: boolean;
};

function LiveSession(props: {
  readonly services: Services;
  readonly sessionId: string;
  readonly seed: readonly HeldEvent[];
  readonly createSocket: SocketFactory | undefined;
  readonly drafts: DraftStore;
  readonly place: Place;
  readonly pickers: Pickers;
  readonly focused: boolean;
  readonly top: number;
  readonly bottom: number;
  readonly onContext: (percent: number | null) => void;
  readonly onUnarchived: () => void;
}) {
  const { services, sessionId, seed, createSocket, top, bottom, onContext, place } = props;
  const router = useRouter();
  const platform = useMemo(
    () => phoneSessionPlatform(services, sessionId, seed, createSocket),
    [services, sessionId, seed, createSocket],
  );
  const session = useSession(sessionId, platform);
  const { view, connection, denied } = session;
  const actions = useSessionActions(session, { timers: phoneTimers, newId: phoneIds });
  const { units, stamps } = useTurnUnits(view);
  // "Ask about this": the answer goes to the side chat's sheet as its next question's quote.
  const askAbout = useCallback(
    (text: string) => {
      quoteInSideChat(sessionId, text);
      router.push({ pathname: "/sessions/[id]/side-chat", params: { id: sessionId } });
    },
    [router, sessionId],
  );
  const listRef = useRef<FlashListRef<TurnUnit>>(null);
  const scrollToEnd = useCallback(() => listRef.current?.scrollToEnd({ animated: false }), []);
  const stick = useStickToEnd(scrollToEnd);
  const status = displayStatusOf(view);
  const meter = contextMeterOf(view, undefined);
  const context =
    meter.used === null || meter.window === null ? null : percentUsed(meter.used, meter.window);
  useEffect(() => onContext(context), [onContext, context]);

  const run = view.run;
  useEffect(() => {
    publishShownRun(sessionId, { run, usedTokens: meter.used });
  }, [sessionId, run, meter.used]);

  // A run that ends on screen has been seen, so the list shows no "not opened yet" mark for it.
  const endedRun = run?.outcome == null ? null : run.runId;
  useEffect(() => {
    if (endedRun !== null) {
      void services.cache.markSeen(sessionId, endedRun).catch(() => undefined);
    }
  }, [services, sessionId, endedRun]);

  // The run's key, as the workspace lists it now (record 15).
  const sandboxLive = sandboxIsLive(view.sandbox.state);
  const modelPause = pausedModelFailureOf(run);
  const [pauseSeen, setPauseSeen] = useState<{ pause: unknown; revision: number } | null>(null);
  const keys = useModelKeys(services, modelPause !== null);
  if (modelPause !== null && pauseSeen?.pause !== modelPause) {
    setPauseSeen({ pause: modelPause, revision: keys.revision });
  }
  const refreshKeys = keys.refresh;
  // A rejected key changes the list, so the pause asks for it again.
  useEffect(() => {
    if (modelPause !== null) {
      refreshKeys();
    }
  }, [modelPause, refreshKeys]);
  const keysKnown =
    keys.active !== null &&
    (modelPause === null ||
      (pauseSeen?.pause === modelPause && keys.revision > pauseSeen.revision));
  const runConnection: RunConnectionState =
    keys.active === null
      ? "active"
      : runConnectionStateOf(run?.model?.modelConnectionId ?? null, keys.active, keys.inactive);
  const runModelUsable = runConnection === "active";

  // A model chosen in the sheet for the next run rides the next message.
  const chosen = useNextModel(sessionId, run?.runId ?? null);
  const switchable = canSwitchModel(run);
  const nextModel = chosen !== null && switchable ? chosen : null;
  const offersAnotherModel =
    switchable &&
    keys.active !== null &&
    modelRowsOf(keys.active).some(
      (row) =>
        row.spec !== null &&
        isAnotherModel(run, { connectionId: row.connectionId, modelId: row.modelId }),
    );

  // The offers put off on this phone; the module keeps them for as long as the app runs.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const decision = useMemo(
    () =>
      place.archived
        ? null
        : decisionOf(view, {
            sandboxLive,
            runConnection,
            hasRepository: place.repository !== null,
            existingBranch: place.existingBranch,
            offerDismissed: (key) => dismissed.has(key) || pushOfferDismissed(key),
            switching: nextModel !== null,
          }),
    [view, sandboxLive, runConnection, place, nextModel, dismissed],
  );

  const attachments = useAttachments(services.api);
  const [addAt, setAddAt] = useState<{ readonly top: number | null } | null>(null);
  const keyboard = useKeyboardHeight();
  const [dockHeight, setDockHeight] = useState(0);
  const dockBottom = Math.max(bottom, keyboard) + ABOVE_KEYBOARD;

  if (denied) {
    return (
      <EmptyState
        title="This session isn't available"
        sentence="It may have been deleted, or it belongs to another account."
      />
    );
  }
  const files = view.git.changedFiles.size;
  const working = isWorkingStatus(status);
  const changes =
    files === 0 ? null : { files, additions: view.git.additions, deletions: view.git.deletions };
  const openChanges = () =>
    router.push({ pathname: "/sessions/[id]/changes", params: { id: sessionId } });
  const live = liveTurn(units);
  // The card above the composer already says the session waits; the end line does not repeat it.
  const endStatus: DisplayStatus =
    decision !== null && WAITING_STATUSES.has(status) ? "idle" : status;
  const endLabel = STATUS_LABELS[endStatus];
  const waiting =
    decision?.kind === "question"
      ? ("question" as const)
      : decision?.kind === "permission" || decision?.kind === "approval"
        ? ("approval" as const)
        : null;
  return (
    <View style={styles.fill}>
      {units.length === 0 ? (
        <View style={[styles.fill, { paddingTop: top }]}>
          <EmptyState
            title="Nothing here yet"
            sentence="The session's messages and work appear here as they happen."
          />
        </View>
      ) : (
        <FlashList<TurnUnit>
          data={units as TurnUnit[]}
          extraData={view}
          keyExtractor={(unit) => unit.key}
          getItemType={(unit) => (unit.kind === "item" ? `item:${unit.item.kind}` : unit.kind)}
          renderItem={({ item }) => (
            <View style={styles.unit}>
              <TimelineRow
                view={view}
                unit={item}
                stamp={stamps.get(item.key) ?? null}
                onAskAbout={askAbout}
              />
            </View>
          )}
          ListFooterComponent={
            <View style={styles.footer}>
              {changes !== null && !working ? (
                <ChangesChip
                  files={changes.files}
                  additions={changes.additions}
                  deletions={changes.deletions}
                  variant="card"
                  onPress={openChanges}
                />
              ) : null}
              {/* While a turn works its fold line names the step, as on the web; the end line would repeat it. */}
              {working && live !== null ? null : (
                <SessionStatusLine status={endStatus} label={endLabel} />
              )}
            </View>
          }
          ref={listRef}
          testID="timeline"
          onScroll={stick.onScroll}
          onContentSizeChange={stick.onContentSizeChange}
          scrollEventThrottle={32}
          keyboardDismissMode="interactive"
          // A row's own tap (a fold, a copy, the changes card) works with the keyboard up instead of only closing it.
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            // While the pill shows, the timeline starts below it, as the design draws it.
            paddingTop: top + 6 + (phoneConnectionOf(connection) === "live" ? 0 : 38),
            paddingHorizontal: SPACE.xl,
            paddingBottom: dockBottom + dockHeight + (changes !== null && working ? 52 : 16),
          }}
        />
      )}
      <View style={[styles.pill, { top: top + 6 }]} pointerEvents="none">
        <ConnectionMark state={connection} />
      </View>
      {/*
        The dock reaches no higher than the bar: with the keyboard up a tall
        card would otherwise slide under it, hiding what it asks, so the card
        scrolls inside the room left. The inner column is what the timeline
        pads for, since the outer one always spans that room.
      */}
      <View
        style={[styles.dock, { top: top + 6, bottom: dockBottom }]}
        pointerEvents="box-none"
        testID="session-dock"
      >
        <View
          style={styles.dockColumn}
          pointerEvents="box-none"
          onLayout={(event) => setDockHeight(event.nativeEvent.layout.height)}
        >
          {changes !== null && working ? (
            <View style={styles.floating} pointerEvents="box-none">
              <ChangesChip
                files={changes.files}
                additions={changes.additions}
                deletions={changes.deletions}
                onPress={openChanges}
              />
            </View>
          ) : null}
          {nextModel === null || place.archived ? null : (
            <View style={styles.modelNote} testID="next-model-note">
              <Text variant="sub" tone="muted" style={styles.grow}>
                {`Next message runs on ${nextModel.name}, charged to the ${nextModel.charged}.`}
                {nextModel.shortfalls.length === 0 ? "" : ` ${nextModel.shortfalls.join(" ")}`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Keep this run's model"
                onPress={() => chooseNextModel(sessionId, null)}
                hitSlop={8}
              >
                <Text variant="sub" strong>
                  Undo
                </Text>
              </Pressable>
            </View>
          )}
          {place.archived || spendWarning(view.spend) === null ? null : (
            // Past the spending warning: one quiet line, as the web has it.
            <View style={styles.modelNote} testID="spending-notice">
              <Text variant="sub" tone="muted" style={styles.grow}>
                {spendWarning(view.spend)}
              </Text>
            </View>
          )}
          {decision === null ? null : (
            <ScrollView
              style={styles.card}
              contentContainerStyle={styles.cardContent}
              keyboardShouldPersistTaps="handled"
              alwaysBounceVertical={false}
              testID="decision-scroll"
            >
              <DecisionDock
                decision={decision}
                view={view}
                actions={actions}
                sandboxLive={sandboxLive}
                connection={keysKnown ? runConnection : null}
                offersAnotherModel={offersAnotherModel}
                repository={place.repository}
                existingBranch={place.existingBranch}
                onOtherModel={() =>
                  router.push({ pathname: "/sessions/[id]/model", params: { id: sessionId } })
                }
                onReplaceKey={() => router.push("/settings/providers")}
                onNotNow={(key) => {
                  dismissPushOffer(key);
                  setDismissed((current) => new Set([...current, key]));
                }}
              />
            </ScrollView>
          )}
          {place.archived ? (
            <ArchivedNotice sessionId={sessionId} onUnarchived={props.onUnarchived} />
          ) : (
            <SessionComposer
              sessionId={sessionId}
              view={view}
              connection={connection}
              actions={actions}
              store={props.drafts}
              timers={phoneTimers}
              sandboxLive={sandboxLive}
              runModelUsable={runModelUsable}
              needsNewKey={
                decision?.kind === "stopped" && decision.needsNewKey && nextModel === null
              }
              nextModel={nextModel?.record ?? null}
              waiting={waiting}
              attachments={attachments}
              recognizer={phoneRecognizer}
              focused={props.focused}
              onAdd={(composerTop) => setAddAt({ top: composerTop })}
              held={session.held}
              onQueueAction={(messageId, action, text) =>
                queueAction(services.api, sessionId, messageId, action, text)
              }
            />
          )}
          {place.archived ? null : (
            <SessionAddMenu
              open={addAt !== null}
              onClose={() => setAddAt(null)}
              composerTop={addAt?.top ?? null}
              sessionId={sessionId}
              view={view}
              actions={actions}
              api={services.api}
              runtime={place.runtime}
              attachments={attachments}
              pickers={props.pickers}
              onProblem={(message) => Alert.alert(message)}
            />
          )}
        </View>
      </View>
    </View>
  );
}

const WAITING_STATUSES: ReadonlySet<DisplayStatus> = new Set([
  "waiting_for_approval",
  "waiting_for_input",
  "paused",
]);

/** The share of the model's window the latest answer used, or `null` before there is one. */
export function contextPercentOf(view: SessionView): number | null {
  const meter = contextMeterOf(view, undefined);
  return meter.used === null || meter.window === null
    ? null
    : percentUsed(meter.used, meter.window);
}

/** The statuses the end-of-timeline line draws as work under way. */
function isWorkingStatus(status: DisplayStatus): boolean {
  return status === "working" || status === "starting_environment" || status === "resuming";
}

/**
 * `createSocket`, `drafts` and `pickers` are for tests; the app dials
 * React Native's WebSocket, opens the draft store on the app's SQLite file,
 * and opens the system's camera, photo and file pickers. The title and the repository line come
 * with the route from the list, so the bar is drawn before the log is read.
 */
export function SessionScreen(props: {
  readonly sessionId: string;
  readonly title?: string;
  readonly place?: string | null;
  readonly createSocket?: SocketFactory;
  readonly drafts?: DraftStore;
  readonly pickers?: Pickers;
  /** False while another route covers this one; the route says it. */
  readonly focused?: boolean;
}) {
  const services = useServices();
  const router = useRouter();
  const top = useTopBarInset();
  const insets = useInsets();
  // Home may show its saved list before sign-in is confirmed; a saved conversation waits for it.
  const confirmed = useAuthState(services.auth) === "signed_in";
  const [seed, setSeed] = useState<readonly HeldEvent[] | null>(null);
  const [drafts, setDrafts] = useState<DraftStore | null>(props.drafts ?? null);
  const [place, setPlace] = useState<Place>({
    repository: null,
    existingBranch: false,
    runtime: null,
    archived: false,
  });
  const [context, setContext] = useState<number | null>(null);
  useEffect(() => {
    if (!confirmed) {
      return;
    }
    let current = true;
    setSeed(null);
    void services.cache.readEvents(props.sessionId).then(
      (events) => {
        if (current) {
          setSeed(events);
        }
      },
      () => {
        if (current) {
          setSeed([]);
        }
      },
    );
    // The saved list says where the session works; the push offer needs it.
    void services.cache.readSessions().then(
      (rows) => {
        const row = rows?.find((entry) => entry.sessionId === props.sessionId);
        if (current && row !== undefined) {
          setPlace({
            repository: row.repositoryFullName,
            existingBranch: row.branchMode === "existing_branch",
            runtime: row.runtime ?? null,
            archived: row.state === "archived",
          });
        }
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [services, props.sessionId, confirmed]);
  useEffect(() => {
    if (drafts !== null) {
      return;
    }
    let current = true;
    void openDraftStore().then(
      (store) => current && setDrafts(store),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [drafts]);
  return (
    <Screen>
      {seed === null || drafts === null ? (
        <EmptyState title="Opening the session" sentence="Reading what this phone saved." />
      ) : (
        <LiveSession
          services={services}
          sessionId={props.sessionId}
          seed={seed}
          createSocket={props.createSocket}
          drafts={drafts}
          place={place}
          pickers={props.pickers ?? phonePickers}
          focused={props.focused ?? true}
          top={top}
          bottom={insets.bottom}
          onContext={setContext}
          onUnarchived={() => setPlace((current) => ({ ...current, archived: false }))}
        />
      )}
      <TopBar
        title={props.title ?? "Session"}
        subtitle={props.place ?? null}
        left={
          <RoundButton
            icon="back"
            label="Back to sessions"
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/sessions"))}
          />
        }
        right={
          <Capsule
            contextPercent={context}
            onContext={() =>
              router.push({ pathname: "/sessions/[id]/context", params: { id: props.sessionId } })
            }
            onMore={() =>
              router.push({ pathname: "/sessions/[id]/menu", params: { id: props.sessionId } })
            }
          />
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  grow: { flex: 1, minWidth: 0 },
  unit: { paddingVertical: 7 },
  footer: { gap: 14, paddingTop: 7 },
  pill: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 6 },
  dock: { position: "absolute", left: 12, right: 12, justifyContent: "flex-end", zIndex: 4 },
  dockColumn: { flexShrink: 1, gap: 10 },
  // The card keeps its shadow: the scroll view clips, so it reaches past the dock's sides.
  card: { flexGrow: 0, flexShrink: 1, marginHorizontal: -12 },
  cardContent: { paddingHorizontal: 12, paddingVertical: 4 },
  floating: { alignItems: "center" },
  modelNote: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 14 },
});
