/**
 * Sandbox (record 13's Modal tab, on a phone): the sandbox's state in words,
 * the idle countdown while it waits to stop, Keep running for an hour, Stop
 * sandbox behind the browser's confirmation, the network preset it started
 * with and the repository's preset now (record 09), and that it runs in the
 * person's own Modal account.
 */
import {
  currentSandboxAction,
  formatClockTime,
  formatElapsed,
  type RepositoryRow,
  type SandboxPhase,
  sandboxIsLive,
  sandboxPhaseOf,
  sandboxRunningMs,
} from "@oncue/client";
import { EGRESS_PRESETS, type EgressPreset, type SessionView } from "@oncue/protocol";
import { useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Circle, Svg, Text as SvgText } from "react-native-svg";
import { useRequest } from "../../actions/use-request";
import { listRepositories, saveRepositoryEgress } from "../../api/repositories";
import { keepSandboxAlive, stopSandbox } from "../../api/sessions";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { BrandMark } from "../../ui/BrandMark";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { DetailSession, type SessionDetail } from "./DetailSession";
import { type IdleTimer, idleTimer, minutesLeft } from "./model";
import { DetailSheet, Group, GroupLabel, GroupRow, Note } from "./parts";

export const STOP_COPY =
  "This ends the sandbox running in your Modal account and cancels the current run. Work inside it that has not been checkpointed is lost. The session, its timeline, and its branch stay.";

export const PRESET_LABELS: Readonly<Record<EgressPreset, string>> = {
  all_public_https: "All public HTTPS",
  package_managers: "Package managers",
  none: "None",
};

const PHASE_WORD: Readonly<Record<SandboxPhase, string>> = {
  none: "No sandbox yet",
  starting: "Starting",
  running: "Running",
  stopped: "Stopped",
  failed: "Failed",
};

/** The sandbox's state in words, with why it stopped where a person would act on it. */
export function sandboxWords(view: SessionView): string {
  const phase = sandboxPhaseOf(currentSandboxAction(view));
  const reason = phase === "stopped" || phase === "failed" ? view.sandbox.stop?.reason : undefined;
  if (reason === "disappeared") {
    return "Lost";
  }
  if (phase === "stopped" && reason === "idle") {
    return "Stopped after going idle";
  }
  if (phase === "running" && view.sandbox.state === "idle") {
    return "Idle";
  }
  return PHASE_WORD[phase];
}

/** The line under the state: the idle rule, a keep-alive, or how long it has run. */
export function sandboxSentence(view: SessionView, now: number): string | null {
  const phase = sandboxPhaseOf(currentSandboxAction(view));
  if (phase !== "running") {
    return phase === "stopped" || phase === "failed"
      ? "Send a message to start a new one. Saved work comes back with it."
      : null;
  }
  const until = view.sandbox.keepAlive?.expiresAt ?? null;
  if (until !== null && Date.parse(until) > now) {
    return `Kept running until ${formatClockTime(until)}.`;
  }
  const timer = idleTimer(view, now);
  if (timer !== null) {
    return `Stops after ${Math.round(timer.totalMs / 60_000)} idle minutes. Work is saved first.`;
  }
  const ran = sandboxRunningMs(currentSandboxAction(view), now);
  return ran === null ? null : `Running for ${formatElapsed(ran)}.`;
}

/**
 * The idle countdown: the share of the idle minutes left before the sandbox
 * stops and saves, with the minutes in the middle. Drawn only while that
 * countdown runs; a running or stopped sandbox says so in words beside it.
 */
function Ring(props: { readonly timer: IdleTimer }) {
  const { colors } = useTheme();
  const radius = 27;
  const length = 2 * Math.PI * radius;
  const share = props.timer.remainingMs / props.timer.totalMs;
  const label = `${minutesLeft(props.timer.remainingMs)} of ${Math.round(props.timer.totalMs / 60_000)} idle minutes left`;
  return (
    <Svg width={64} height={64} viewBox="0 0 64 64" accessibilityLabel={label}>
      <Circle cx={32} cy={32} r={radius} fill="none" stroke={colors.surface2} strokeWidth={5} />
      <Circle
        cx={32}
        cy={32}
        r={radius}
        fill="none"
        stroke={colors.positiveStrong}
        strokeWidth={5}
        strokeLinecap="round"
        strokeDasharray={`${(share * length).toFixed(1)} ${length.toFixed(1)}`}
        transform="rotate(-90 32 32)"
      />
      <SvgText x={32} y={37} textAnchor="middle" fontSize={16} fontWeight="600" fill={colors.text}>
        {minutesLeft(props.timer.remainingMs)}
      </SvgText>
    </Svg>
  );
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** The session's repository as Settings lists it, for its network preset. */
function useRepository(fullName: string | null): {
  readonly row: RepositoryRow | null;
  readonly set: (row: RepositoryRow) => void;
} {
  const services = useServices();
  const [row, setRow] = useState<RepositoryRow | null>(null);
  useEffect(() => {
    if (fullName === null) {
      return;
    }
    let current = true;
    void listRepositories(services.api).then((result) => {
      if (current && result.kind === "listed") {
        setRow(result.repositories.find((candidate) => candidate.fullName === fullName) ?? null);
      }
    });
    return () => {
      current = false;
    };
  }, [services, fullName]);
  return { row, set: setRow };
}

export function SandboxBody(props: { readonly detail: SessionDetail }) {
  const { detail } = props;
  const { view } = detail;
  const services = useServices();
  const { colors } = useTheme();
  const now = useNow(1000);
  const live = sandboxIsLive(view.sandbox.state) && view.sandbox.state !== null;
  const timer = idleTimer(view, now);
  const repository = useRepository(detail.row?.repositoryFullName ?? null);
  const keep = useRequest(() => keepSandboxAlive(services.api, detail.sessionId));
  const stop = useRequest(() => stopSandbox(services.api, detail.sessionId));
  const egress = useRequest((preset: EgressPreset) => {
    const row = repository.row as RepositoryRow;
    // The listed hosts go back unchanged under every preset, so choosing another one loses none.
    return saveRepositoryEgress(
      services.api,
      row.repositoryConnectionId,
      preset,
      row.egress.extraHosts,
    );
  });
  const running = view.sandbox.network;
  const saved = repository.row?.egress ?? null;
  const waiting = running !== null && saved !== null && running.preset !== saved.preset;

  const confirmStop = () => {
    Alert.alert("Stop this sandbox?", STOP_COPY, [
      { text: "Keep running", style: "cancel" },
      { text: "Stop sandbox", style: "destructive", onPress: () => void stop.run() },
    ]);
  };

  const choosePreset = () => {
    if (repository.row === null) {
      return;
    }
    Alert.alert(
      "Network for this repository",
      "Every session of the repository uses it from its next sandbox.",
      [
        ...EGRESS_PRESETS.map((preset) => ({
          text: PRESET_LABELS[preset],
          onPress: () => {
            void egress.run(preset).then((result) => {
              if (result?.kind === "saved") {
                repository.set(result.repository);
              }
            });
          },
        })),
        { text: "Cancel", style: "cancel" as const },
      ],
    );
  };

  return (
    <DetailSheet sessionId={detail.sessionId} title="Sandbox">
      <ScrollView style={styles.bleed} contentContainerStyle={styles.scroll}>
        <View style={styles.hero}>
          {timer === null ? null : <Ring timer={timer} />}
          <View style={styles.grow}>
            <View style={styles.stateLine}>
              <View
                style={[
                  styles.dot,
                  { backgroundColor: live ? colors.positiveStrong : colors.lineStrong },
                ]}
              />
              <Text variant="nav" style={styles.state} testID="sandbox-state">
                {sandboxWords(view)}
              </Text>
            </View>
            <Text variant="sub" tone="muted">
              {sandboxSentence(view, now)}
            </Text>
          </View>
        </View>

        {live ? (
          <View style={styles.actions}>
            <Button
              label="Keep running for an hour"
              variant="quiet"
              full
              disabled={keep.status === "sending"}
              onPress={() => void keep.run()}
            />
            <Button
              label={stop.status === "sending" ? "Stopping…" : "Stop sandbox"}
              variant="danger"
              full
              disabled={stop.status === "sending"}
              onPress={confirmStop}
            />
          </View>
        ) : null}
        <Note tone="danger">{keep.problem ?? stop.problem ?? egress.problem}</Note>
        {keep.result?.kind === "kept" ? (
          <Note tone="positive">{`Kept running until ${formatClockTime(keep.result.expiresAt)}.`}</Note>
        ) : null}

        <GroupLabel>Details</GroupLabel>
        <Group>
          <GroupRow>
            <Icon name="globe" size="sm" color={colors.muted} />
            <Text variant="callout" style={styles.grow}>
              Network
            </Text>
            {running === null && saved === null ? (
              <Text variant="callout" tone="muted">
                Not started yet
              </Text>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Network: ${PRESET_LABELS[(running ?? saved)?.preset ?? "all_public_https"]}. Change for this repository`}
                disabled={repository.row === null || egress.status === "sending"}
                onPress={choosePreset}
                style={styles.value}
              >
                <Text variant="callout" tone="muted">
                  {PRESET_LABELS[(running ?? saved)?.preset ?? "all_public_https"]}
                </Text>
                {repository.row === null ? null : (
                  <Icon name="chevronRight" size="xs" color={colors.muted} />
                )}
              </Pressable>
            )}
          </GroupRow>
          <GroupRow>
            <BrandMark id="modal" size={18} />
            <Text variant="callout" style={styles.grow}>
              Modal
            </Text>
            <Text variant="callout" tone="muted">
              Your account
            </Text>
          </GroupRow>
          <GroupRow last>
            <Icon name="refresh" size="sm" color={colors.muted} />
            <Text variant="callout" style={styles.grow}>
              Resumed
            </Text>
            <Text variant="callout" tone="muted">
              {`${Math.max(0, view.sandbox.generation - 1)} ${view.sandbox.generation - 1 === 1 ? "time" : "times"}`}
            </Text>
          </GroupRow>
        </Group>
        {waiting && saved !== null ? (
          <Note tone="attentionText">
            {`This repository now uses ${PRESET_LABELS[saved.preset]}. It applies when the sandbox next starts; stop the sandbox to apply it now.`}
          </Note>
        ) : null}
      </ScrollView>
    </DetailSheet>
  );
}

export function SandboxScreen(props: { readonly sessionId: string }) {
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => <SandboxBody detail={detail} />}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  bleed: { marginHorizontal: -SPACE.lg },
  scroll: { paddingBottom: 40 },
  hero: {
    flexDirection: "row",
    alignItems: "center",
    gap: 16,
    paddingTop: 8,
    paddingHorizontal: SPACE.xl,
    paddingBottom: 22,
  },
  grow: { flex: 1, minWidth: 0 },
  stateLine: { flexDirection: "row", alignItems: "center", gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  state: { fontSize: 20 },
  actions: { gap: 10, paddingHorizontal: SPACE.lg },
  value: { flexDirection: "row", alignItems: "center", gap: 4 },
});
