/**
 * Commands (record 13): what the agent ran and the checks it triggered,
 * newest first, each with how it ended, opening on tap to the tail of what
 * it printed. Read-only: nothing here sends anything into the sandbox; the
 * owner's own shell is the Terminal.
 */
import type { SessionView } from "@oncue/protocol";
import { useState } from "react";
import { FlatList, Pressable, StyleSheet, View } from "react-native";
import { EmptyState } from "../../components/common";
import { useTheme } from "../../theme/theme";
import { SPACE, TYPE } from "../../theme/tokens";
import { CodeBox } from "../../ui/CodeBox";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { DetailSession, type SessionDetail } from "./DetailSession";
import {
  type CommandEntry,
  type CommandState,
  checkState,
  commandEntries,
  commandLine,
  durationWords,
  tailLines,
  toolMeta,
  toolOutput,
  toolState,
} from "./model";
import { DetailSheet, Spinner } from "./parts";

/** A settled call shows its last 40 lines, as the browser's Commands pane does. */
export const OUTPUT_TAIL_LINES = 40;

const CHECK_WORDS: Readonly<Record<CommandState, string>> = {
  passed: "Passed",
  failed: "Failed",
  running: "Running",
  waiting: "Waiting",
};

type Shown = {
  readonly key: string;
  readonly line: string;
  readonly state: CommandState;
  readonly meta: string;
  readonly output: string;
  readonly failure: string | null;
  readonly dropped: boolean;
};

/** One row's words, from a tool call or a check. Pure. */
export function shownOf(view: SessionView, entry: CommandEntry): Shown {
  if (entry.kind === "tool") {
    const { tool } = entry;
    const live = view.live.toolOutput.get(tool.toolCallId);
    const state = toolState(tool);
    const committed = toolOutput(tool);
    return {
      key: `tool-${tool.toolCallId}`,
      line: commandLine(tool),
      state,
      meta: toolMeta(tool),
      output: state === "running" && live !== undefined ? committed + live.text : committed,
      failure: tool.failure?.errorText ?? null,
      dropped: tool.outputDropped,
    };
  }
  const { check } = entry;
  const state = checkState(check);
  const result = check.latest?.result ?? null;
  return {
    key: `check-${check.checkId}`,
    line: check.name,
    state,
    meta:
      result === null
        ? CHECK_WORDS[state]
        : `${CHECK_WORDS[state]} · ${durationWords(result.durationMs)}`,
    output: result?.summary ?? "",
    failure: null,
    dropped: false,
  };
}

function StateMark(props: { readonly state: CommandState }) {
  const { colors } = useTheme();
  switch (props.state) {
    case "running":
      return <Spinner />;
    case "waiting":
      return <Icon name="more" size="sm" color={colors.faint} />;
    case "failed":
      return <Icon name="close" size="sm" color={colors.danger} />;
    case "passed":
      return <Icon name="check" size="sm" color={colors.positive} />;
  }
}

function CommandRow(props: { readonly shown: Shown }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const { shown } = props;
  const tail = tailLines(shown.output, OUTPUT_TAIL_LINES);
  const opens = shown.output.length > 0 || shown.failure !== null || shown.dropped;
  return (
    <View style={[styles.entry, { borderColor: colors.line }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${shown.line}, ${shown.meta}`}
        accessibilityState={{ expanded: open, disabled: !opens }}
        disabled={!opens}
        onPress={() => setOpen((current) => !current)}
        style={styles.row}
      >
        <StateMark state={shown.state} />
        {/* Opened, the whole command shows: a script's first line alone ("set -e") says nothing. */}
        <Text
          style={[styles.command, { color: colors.text }]}
          {...(open ? {} : { numberOfLines: 1 })}
          testID="command-line"
        >
          {shown.line}
        </Text>
        <Text
          variant="caption"
          tone={shown.state === "failed" ? "danger" : "faint"}
          style={styles.meta}
        >
          {shown.meta}
        </Text>
        {opens ? (
          <Icon name={open ? "chevronUp" : "chevronDown"} size="xs" color={colors.muted} />
        ) : null}
      </Pressable>
      {open ? (
        <View style={styles.output}>
          <CodeBox
            sections={[
              {
                ...(tail.hidden > 0
                  ? { title: `Output · last ${OUTPUT_TAIL_LINES} lines` }
                  : shown.output.length > 0
                    ? { title: "Output" }
                    : {}),
                text:
                  shown.output.length > 0
                    ? tail.text
                    : shown.dropped
                      ? "This call's output arrived before this phone connected and is not shown."
                      : "",
                output: true,
              },
              ...(shown.failure === null ? [] : [{ title: "Error", text: shown.failure }]),
            ]}
            testID="command-output"
          />
        </View>
      ) : null}
    </View>
  );
}

export function CommandsBody(props: { readonly detail: SessionDetail }) {
  const { view } = props.detail;
  const entries = commandEntries(view);
  const { colors } = useTheme();
  return (
    <DetailSheet
      sessionId={props.detail.sessionId}
      title="Commands"
      subtitle="What the agent ran, newest first"
    >
      <View style={styles.bleed}>
        {entries.length === 0 ? (
          <EmptyState
            title="Nothing has run yet"
            sentence="Commands the agent runs, and the checks it triggers, appear here as they happen."
          />
        ) : (
          <FlatList
            style={[styles.list, { borderColor: colors.line }]}
            data={entries.map((entry) => shownOf(view, entry))}
            keyExtractor={(shown) => shown.key}
            renderItem={({ item }) => <CommandRow shown={item} />}
          />
        )}
      </View>
    </DetailSheet>
  );
}

export function CommandsScreen(props: { readonly sessionId: string }) {
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => <CommandsBody detail={detail} />}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  bleed: { flex: 1, marginHorizontal: -SPACE.lg },
  list: { flex: 1, borderTopWidth: StyleSheet.hairlineWidth },
  entry: { borderBottomWidth: StyleSheet.hairlineWidth },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 48,
    paddingHorizontal: SPACE.xl,
  },
  command: { ...TYPE.mono, flex: 1, minWidth: 0, fontSize: 13.5 },
  meta: { fontVariant: ["tabular-nums"] },
  output: { paddingHorizontal: SPACE.lg, paddingBottom: 12 },
});
