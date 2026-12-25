/**
 * Agents (records 12 and 13): the helpers this session started. Running
 * ones newest first, each with its type, how long it has run, what it is
 * doing now, and Stop, which sends `agent.stop` for it alone; finished ones
 * with how they ended, opening on tap to their prompt and what they
 * reported. Every string here is the sandbox's and is drawn as text.
 */
import {
  agentActivity,
  agentElapsedMs,
  agentLastWords,
  agentTypeWord,
  finishedAgents,
  formatWholeElapsed,
  runningAgents,
  STATUS_WORD,
} from "@oncue/client";
import { type AgentView, agentStatusOf, type SessionView } from "@oncue/protocol";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { agentStopAction } from "../../actions/session-commands";
import { EmptyState } from "../../components/common";
import { useTheme } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { Shimmer } from "../../ui/Shimmer";
import { StatusMark } from "../../ui/StatusMark";
import { Text } from "../../ui/Text";
import { DetailSession, type SessionDetail } from "./DetailSession";
import { DetailSheet, Note, Section } from "./parts";
import { bindAction } from "./use-action";

/** An accepted stop that has not ended the subagent by now frees the button again. */
export const AGENT_STOP_WAIT_MS = 15_000;
export const AGENT_STILL_RUNNING = "It is still running. Try again.";

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** "General · 21s · Running a command". */
export function runningMeta(view: SessionView, agent: AgentView, now: number): string {
  return [
    agentTypeWord(agent.name),
    formatWholeElapsed(agentElapsedMs(view, agent, now)),
    agentActivity(view, agent),
  ]
    .filter((part) => part.length > 0)
    .join(" · ");
}

function RunningRow(props: {
  readonly detail: SessionDetail;
  readonly agent: AgentView;
  readonly now: number;
}) {
  const { detail, agent } = props;
  const { colors } = useTheme();
  const stop = bindAction(detail.actions, agentStopAction(detail.view, agent.agentId));
  // The acceptance is not the end: the button reads "Stopping" until the end arrives.
  const acceptedAt = stop.state.kind === "sent" ? stop.state.commandId : null;
  const [stale, setStale] = useState<string | null>(null);
  useEffect(() => {
    if (acceptedAt === null) {
      return;
    }
    const timer = setTimeout(() => setStale(acceptedAt), AGENT_STOP_WAIT_MS);
    return () => clearTimeout(timer);
  }, [acceptedAt]);
  const stopping = stop.busy || (acceptedAt !== null && stale !== acceptedAt);
  const problem =
    stop.problem ?? (acceptedAt !== null && stale === acceptedAt ? AGENT_STILL_RUNNING : null);
  return (
    <View style={[styles.agent, { borderColor: colors.line }]} testID={`agent-${agent.agentId}`}>
      <View style={styles.agentRow}>
        <StatusMark kind="working" label="Running" />
        <View style={styles.grow}>
          <Text variant="body" numberOfLines={1}>
            {agent.description}
          </Text>
          <Shimmer variant="sub">{runningMeta(detail.view, agent, props.now)}</Shimmer>
        </View>
        <Button
          label={stopping ? "Stopping" : "Stop"}
          variant="quiet"
          size="sm"
          disabled={stopping}
          onPress={stop.press}
          accessibilityHint={`Stops ${agent.description}; the run goes on`}
        />
      </View>
      <Note tone="danger">{problem}</Note>
    </View>
  );
}

function FinishedRow(props: { readonly view: SessionView; readonly agent: AgentView }) {
  const { view, agent } = props;
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const status = agentStatusOf(view, agent);
  const words = agentLastWords(view, agent);
  return (
    <View style={[styles.agent, { borderColor: colors.line }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${agent.description}, ${STATUS_WORD[status]}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((current) => !current)}
        style={styles.agentRow}
      >
        <View style={styles.mark}>
          <Icon
            name={status === "completed" ? "check" : "close"}
            size="sm"
            color={status === "completed" ? colors.positive : colors.danger}
          />
        </View>
        <View style={styles.grow}>
          <Text variant="body" numberOfLines={1}>
            {agent.description}
          </Text>
          <Text variant="sub" tone="muted" numberOfLines={1}>
            {`${agentTypeWord(agent.name)} · ${STATUS_WORD[status]}`}
            {words.length === 0 ? "" : ` · ${words.split("\n")[0]}`}
          </Text>
        </View>
        <Icon name={open ? "chevronUp" : "chevronDown"} size="xs" color={colors.muted} />
      </Pressable>
      {open ? (
        <View style={styles.opened}>
          <Text variant="sub" tone="muted" strong>
            Prompt
          </Text>
          <Text variant="callout" selectable>
            {agent.prompt}
          </Text>
          {words.length === 0 ? null : (
            <>
              <Text variant="sub" tone="muted" strong style={styles.reported}>
                Reported
              </Text>
              <Text variant="callout" selectable>
                {words}
              </Text>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function AgentsBody(props: { readonly detail: SessionDetail }) {
  const { detail } = props;
  const now = useNow(1000);
  const running = runningAgents(detail.view);
  const finished = finishedAgents(detail.view, new Set());
  return (
    <DetailSheet
      sessionId={detail.sessionId}
      title="Agents"
      subtitle="Helpers this session started"
    >
      {running.length === 0 && finished.length === 0 ? (
        <EmptyState
          title="No agents yet"
          sentence="When the agent hands part of the work to a helper, it appears here."
        />
      ) : (
        <ScrollView style={styles.bleed} contentContainerStyle={styles.scroll}>
          {running.length === 0 ? null : (
            <>
              <Section title="Running" count={running.length} />
              {running.map((agent) => (
                <RunningRow key={agent.agentId} detail={detail} agent={agent} now={now} />
              ))}
            </>
          )}
          {finished.length === 0 ? null : (
            <>
              <Section title="Finished" count={finished.length} />
              {finished.map((agent) => (
                <FinishedRow key={agent.agentId} view={detail.view} agent={agent} />
              ))}
            </>
          )}
        </ScrollView>
      )}
    </DetailSheet>
  );
}

export function AgentsScreen(props: { readonly sessionId: string }) {
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => <AgentsBody detail={detail} />}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  bleed: { marginHorizontal: -SPACE.lg },
  scroll: { paddingBottom: 40 },
  agent: { borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: 6 },
  agentRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 62,
    paddingHorizontal: SPACE.xl,
  },
  mark: { width: 18, alignItems: "center" },
  grow: { flex: 1, minWidth: 0 },
  opened: { paddingHorizontal: SPACE.xl, paddingLeft: SPACE.xl + 30, paddingBottom: 10, gap: 4 },
  reported: { paddingTop: 8 },
});
