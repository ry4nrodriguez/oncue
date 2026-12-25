/**
 * The disclosure before a start (record 08), above the composer: the
 * secrets the repository's project file asks for, read by the control plane
 * at one commit. Required ones are supplied, optional ones only when
 * switched on, and missing ones are named. Only the commit and names go
 * back; the control plane re-derives the launch, so this card is a question,
 * never an authority. The web's card, in the phone's decision card.
 */
import type { RequestedSecret } from "@oncue/client";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { MONO } from "../../theme/tokens";
import { DecisionCard } from "../../ui/DecisionCard";
import { Text } from "../../ui/Text";
import { Toggle } from "../../ui/Toggle";
import type { Disclosure, DisclosureAnswer } from "./NewSessionContext";

function Names(props: {
  readonly label: string;
  readonly entries: readonly RequestedSecret[];
  readonly testID: string;
}) {
  if (props.entries.length === 0) {
    return null;
  }
  return (
    <View testID={props.testID} style={styles.names}>
      <Text variant="sub" tone="muted">
        {props.label}
      </Text>
      <Text variant="callout" style={styles.mono}>
        {props.entries
          .map((entry) => (entry.isNew ? `${entry.name} (new)` : entry.name))
          .join(", ")}
      </Text>
    </View>
  );
}

export function DisclosureCard(props: {
  readonly disclosure: Disclosure;
  readonly onAnswer: (answer: DisclosureAnswer | "cancel") => void;
}) {
  const { requests, repositoryName, branch } = props.disclosure;
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const readOn = branch === null ? null : `Read from .oncue/project.yaml on ${branch}.`;

  if (requests.kind === "invalid") {
    return (
      <DecisionCard
        testID="disclosure-card"
        title={`${repositoryName}'s project file could not be used`}
        actions={[
          { label: "Cancel", variant: "quiet", onPress: () => props.onAnswer("cancel") },
          { label: "Start without secrets", onPress: () => props.onAnswer(null) },
        ]}
      >
        <Text variant="callout" tone="muted">
          {[
            readOn,
            `.oncue/project.yaml, line ${requests.line}: ${requests.reason}. No secret is supplied from a file OnCue cannot read exactly.`,
          ]
            .filter(Boolean)
            .join(" ")}
        </Text>
      </DecisionCard>
    );
  }

  const required = requests.required.filter((entry) => entry.saved);
  const optional = requests.optional.filter((entry) => entry.saved);
  const missingRequired = requests.required.filter((entry) => !entry.saved);
  const setup = requests.setup.filter((entry) => entry.saved);
  // A setup-only name with nothing saved only warns: setup runs without it.
  const missing = [
    ...missingRequired,
    ...requests.optional.filter((entry) => !entry.saved),
    ...requests.setup.filter(
      (entry) =>
        !entry.saved &&
        !requests.required.some((other) => other.name === entry.name) &&
        !requests.optional.some((other) => other.name === entry.name),
    ),
  ];
  const startAnyway = missingRequired.length > 0;
  return (
    <DecisionCard
      testID="disclosure-card"
      title={`${repositoryName} asks for development secrets`}
      actions={[
        { label: "Cancel", variant: "quiet", onPress: () => props.onAnswer("cancel") },
        {
          label: startAnyway ? "Start anyway" : "Start session",
          onPress: () =>
            props.onAnswer({
              baseSha: requests.baseSha,
              optional: ticked,
              startWithoutMissing: startAnyway,
            }),
        },
      ]}
    >
      <Text variant="sub" tone="muted">
        {[
          readOn,
          "A secret the session is given can be read by the repository's code, and the model provider may see it.",
        ]
          .filter(Boolean)
          .join(" ")}
      </Text>
      <Names label="Supplied" entries={required} testID="disclosure-required" />
      {optional.length === 0 ? null : (
        <View testID="disclosure-optional" style={styles.names}>
          <Text variant="sub" tone="muted">
            Optional, supplied only if on
          </Text>
          {optional.map((entry) => (
            <View key={entry.name} style={styles.toggleRow}>
              <Text variant="callout" style={[styles.mono, styles.grow]}>
                {entry.isNew ? `${entry.name} (new)` : entry.name}
              </Text>
              <Toggle
                label={`Supply ${entry.name}`}
                value={ticked.includes(entry.name)}
                onChange={(on) =>
                  setTicked((current) =>
                    on ? [...current, entry.name] : current.filter((name) => name !== entry.name),
                  )
                }
              />
            </View>
          ))}
        </View>
      )}
      <Names
        label="Setup only, removed before the agent starts"
        entries={setup}
        testID="disclosure-setup"
      />
      <Names label="Missing, nothing saved" entries={missing} testID="disclosure-missing" />
      {startAnyway ? (
        <Text variant="sub" tone="attentionText">
          A required secret is missing. If you start anyway, parts of the project may not run and
          this session's runs cannot end verified.
        </Text>
      ) : null}
    </DecisionCard>
  );
}

const styles = StyleSheet.create({
  names: { gap: 2 },
  mono: { fontFamily: MONO, fontSize: 14 },
  toggleRow: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40 },
  grow: { flex: 1 },
});
