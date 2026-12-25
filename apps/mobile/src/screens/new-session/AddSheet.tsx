/**
 * The composer's Add, as one sheet for both places that have a composer: a
 * photo from the camera, photos from the library, or files; then how the
 * agent's own asks are answered, and how far its pushes go. It opens upward
 * from the composer, and a tap outside closes it.
 *
 * The new-session screen and a running session pass their own answers: the
 * new session's pushes always start at "Ask first" (record 07), so there the
 * row only says so; a running session's rows change that session. The
 * Connections level lists the workspace's outside connections, each with a
 * switch; what a switch changes is the caller's.
 */
import {
  AGENT_LEVEL_HINTS,
  AGENT_LEVEL_LABELS,
  AGENT_LEVELS,
  type AgentLevel,
  connectionLabel,
  pickableConnections,
  SESSION_CONNECTION_COPY,
} from "@oncue/client";
import type { ApprovalMode } from "@oncue/protocol";
import { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useTheme } from "../../theme/theme";
import { Icon, type IconName } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { Toggle } from "../../ui/Toggle";
import { MODE_CHOICES, modeChoice } from "./choices";
import { type ConnectionsChoice, choiceCount } from "./connection-choice";

function Row(props: {
  readonly icon: IconName;
  readonly label: string;
  readonly tail?: string;
  readonly hint?: string;
  readonly onPress?: () => void;
  readonly chosen?: boolean;
  readonly description?: string;
}) {
  const { colors } = useTheme();
  const off = props.onPress === undefined;
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={[props.label, props.tail].filter(Boolean).join(", ")}
      accessibilityHint={props.hint}
      accessibilityState={{ disabled: off, selected: props.chosen === true }}
      disabled={off}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.row,
        props.description === undefined ? null : styles.tallRow,
        pressed ? { backgroundColor: colors.surface } : null,
      ]}
    >
      <View style={[styles.disc, { backgroundColor: colors.surface }]}>
        <Icon name={props.icon} size="sm" color={colors.text} />
      </View>
      <View style={styles.words}>
        <Text variant="row">{props.label}</Text>
        {props.description === undefined ? null : (
          <Text variant="sub" tone="muted">
            {props.description}
          </Text>
        )}
      </View>
      {props.tail === undefined ? null : (
        <Text variant="callout" tone="muted">
          {props.tail}
        </Text>
      )}
      {props.chosen ? <Icon name="check" color={colors.text} /> : null}
    </Pressable>
  );
}

/** A line with a switch at its end: a connection, or the repository's default. */
function SwitchRow(props: {
  readonly icon: IconName;
  readonly label: string;
  readonly description?: string;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly onChange: (on: boolean) => void;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <View style={[styles.row, styles.tallRow]} testID={props.testID}>
      <View style={[styles.disc, { backgroundColor: colors.surface }]}>
        <Icon name={props.icon} size="sm" color={colors.text} />
      </View>
      <View style={styles.words}>
        <Text variant="row">{props.label}</Text>
        {props.description === undefined ? null : (
          <Text variant="sub" tone="muted">
            {props.description}
          </Text>
        )}
      </View>
      <Toggle
        value={props.value}
        onChange={props.onChange}
        label={props.label}
        disabled={props.disabled}
      />
    </View>
  );
}

function ConnectionsLevel(props: { readonly choice: ConnectionsChoice }) {
  const { colors } = useTheme();
  const { list, chosen, busy, problem, repositoryDefault } = props.choice;
  const on = new Set((chosen ?? []).map((entry) => entry.connectionId));
  const rows = list.kind === "read" ? pickableConnections(list.rows) : [];
  return (
    <>
      <Text variant="sub" tone="muted" style={styles.heading} accessibilityRole="header">
        {SESSION_CONNECTION_COPY.hint}
      </Text>
      {list.kind === "loading" || (list.kind === "read" && chosen === null && problem === null) ? (
        <ActivityIndicator style={styles.waiting} accessibilityLabel="Loading connections" />
      ) : list.kind === "unreachable" ? (
        <Text variant="callout" tone="muted" style={styles.note}>
          {SESSION_CONNECTION_COPY.unreachable}
        </Text>
      ) : rows.length === 0 ? (
        <Text variant="callout" tone="muted" style={styles.note}>
          {SESSION_CONNECTION_COPY.none}
        </Text>
      ) : (
        <ScrollView style={styles.list} bounces={false}>
          {rows.map((row) => (
            <SwitchRow
              key={row.connectionId}
              icon="globe"
              label={connectionLabel(row, list.providers)}
              description={
                row.status === "reauth_required"
                  ? SESSION_CONNECTION_COPY.needsReconnect
                  : SESSION_CONNECTION_COPY.readOnly
              }
              value={on.has(row.connectionId)}
              disabled={busy || chosen === null}
              onChange={(next) => props.choice.onToggle(row.connectionId, next)}
              testID={`connection-${row.connectionId}`}
            />
          ))}
        </ScrollView>
      )}
      {problem === null ? null : (
        <Text
          variant="callout"
          tone="danger"
          style={styles.note}
          accessibilityRole="alert"
          testID="connections-problem"
        >
          {problem}
        </Text>
      )}
      {repositoryDefault === undefined ? null : (
        <>
          <View style={[styles.sep, { backgroundColor: colors.line }]} />
          <SwitchRow
            icon="folder"
            label={SESSION_CONNECTION_COPY.repositoryDefault}
            value={repositoryDefault.on}
            disabled={repositoryDefault.disabled}
            onChange={repositoryDefault.onChange}
            testID="connections-repository-default"
          />
        </>
      )}
    </>
  );
}

export type AddSheetProps = {
  /** Distance from the bottom of the screen to the sheet's foot: just above the composer. */
  readonly bottom: number;
  readonly onClose: () => void;
  readonly onCamera: () => void;
  readonly onPhotos: () => void;
  readonly onFiles: () => void;
  /** Absent for a harness whose gate never asks. */
  readonly approvals?: {
    readonly mode: ApprovalMode | null;
    readonly onChoose: (mode: ApprovalMode) => void;
  };
  readonly pushes: {
    readonly level: AgentLevel;
    /** Absent where the level cannot be changed yet; the row then only says what it is. */
    readonly onChoose?: (level: AgentLevel) => void;
    readonly hint?: string;
  };
  /** The outside connections this session may use; absent where none can be chosen. */
  readonly connections?: ConnectionsChoice;
};

export function AddSheet(props: AddSheetProps) {
  const { colors, shadows } = useTheme();
  const [level, setLevel] = useState<"root" | "approvals" | "pushes" | "connections">("root");
  const { approvals, pushes, connections } = props;
  const choosePush = pushes.onChoose;
  return (
    <View style={StyleSheet.absoluteFill}>
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={props.onClose}
        accessibilityRole="button"
        accessibilityLabel="Close"
        testID="add-scrim"
      />
      <View
        style={[
          styles.pop,
          {
            bottom: props.bottom,
            backgroundColor: colors.elev,
            borderColor: colors.line,
            boxShadow: shadows.menu,
          },
        ]}
        accessibilityRole="menu"
        accessibilityLabel="Add"
        accessibilityViewIsModal
      >
        {level === "root" ? (
          <>
            <Row icon="camera" label="Camera" onPress={props.onCamera} />
            <Row icon="photo" label="Photos" onPress={props.onPhotos} />
            <Row icon="attach" label="Files" onPress={props.onFiles} />
            <View style={[styles.sep, { backgroundColor: colors.line }]} />
            {connections === undefined ? null : (
              <Row
                icon="globe"
                label={SESSION_CONNECTION_COPY.menuLabel}
                {...(connections.chosen === null ? {} : { tail: choiceCount(connections.chosen) })}
                onPress={() => setLevel("connections")}
              />
            )}
            {approvals === undefined ? null : (
              <Row
                icon="shield"
                label="Approvals"
                tail={approvals.mode === null ? "Unknown" : modeChoice(approvals.mode).chip}
                onPress={() => setLevel("approvals")}
              />
            )}
            <Row
              icon="pullRequest"
              label="Pushes"
              tail={AGENT_LEVEL_LABELS[pushes.level]}
              {...(pushes.hint === undefined ? {} : { hint: pushes.hint })}
              {...(choosePush === undefined ? {} : { onPress: () => setLevel("pushes") })}
            />
          </>
        ) : level === "connections" && connections !== undefined ? (
          <ConnectionsLevel choice={connections} />
        ) : level === "approvals" && approvals !== undefined ? (
          <>
            <Text variant="sub" tone="muted" style={styles.heading} accessibilityRole="header">
              How should agent actions be approved?
            </Text>
            {MODE_CHOICES.map((choice) => (
              <Row
                key={choice.mode}
                icon="shield"
                label={choice.name}
                description={choice.description}
                chosen={approvals.mode === choice.mode}
                onPress={() => approvals.onChoose(choice.mode)}
              />
            ))}
          </>
        ) : (
          <>
            <Text variant="sub" tone="muted" style={styles.heading} accessibilityRole="header">
              How far may the agent go by itself?
            </Text>
            {AGENT_LEVELS.map((choice) => (
              <Row
                key={choice}
                icon="pullRequest"
                label={AGENT_LEVEL_LABELS[choice]}
                description={AGENT_LEVEL_HINTS[choice]}
                chosen={pushes.level === choice}
                {...(choosePush === undefined ? {} : { onPress: () => choosePush(choice) })}
              />
            ))}
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pop: {
    position: "absolute",
    left: 12,
    width: 300,
    borderRadius: 26,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 8,
  },
  row: {
    minHeight: 52,
    paddingHorizontal: 10,
    borderRadius: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  tallRow: { paddingVertical: 8 },
  disc: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  words: { flex: 1, minWidth: 0 },
  sep: { height: StyleSheet.hairlineWidth, marginVertical: 6, marginHorizontal: 10 },
  heading: { paddingHorizontal: 10, paddingTop: 6, paddingBottom: 4 },
  note: { paddingHorizontal: 10, paddingVertical: 8 },
  waiting: { paddingVertical: 16 },
  // Ten connections fit by scrolling, without the sheet growing past the screen.
  list: { maxHeight: 340, flexGrow: 0 },
});
