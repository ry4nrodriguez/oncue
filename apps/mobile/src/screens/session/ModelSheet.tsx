/**
 * The model the next run uses (record 15, "Changing the model within a
 * session"), in a sheet over the session. It lists the workspace's models on
 * working keys; a provider whose key stopped working is listed greyed with
 * Replace. Choosing sends nothing: the choice rides the person's next
 * message, and a note above the composer says so, with a way back. A
 * working run keeps its model, so the sheet only says that.
 */
import {
  canSwitchModel,
  displayModelName,
  type InactiveModelConnection,
  isAnotherModel,
  type ModelConnectionSummary,
  type ModelProvider,
  type ModelRow,
  PROVIDER_LABEL,
  shortModelName,
  switchRecord,
  switchSummary,
} from "@oncue/client";
import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { type MeResult, readMe } from "../../api/routes";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { Icon } from "../../ui/Icon";
import { Sheet } from "../../ui/Sheet";
import { Text } from "../../ui/Text";
import { chooseNextModel, useNextModel, useShownRun } from "./session-link";

/** Every model on a working key, current ones only, in the order the Worker listed the keys. */
export function modelRowsOf(connections: readonly ModelConnectionSummary[]): readonly ModelRow[] {
  return connections.flatMap((connection): readonly ModelRow[] => {
    const models = (connection.models ?? []).filter((spec) => spec.status === "current");
    if (models.length > 0) {
      return models.map((spec) => ({
        key: `${connection.modelConnectionId}::${spec.modelId}`,
        connectionId: connection.modelConnectionId,
        modelId: spec.modelId,
        name: shortModelName(spec.name),
        provider: connection.provider,
        label: connection.label,
        spec,
      }));
    }
    const modelId = connection.modelId ?? "";
    return [
      {
        key: `${connection.modelConnectionId}::${modelId}`,
        connectionId: connection.modelConnectionId,
        modelId,
        name: connection.modelId === undefined ? connection.label : displayModelName(modelId),
        provider: connection.provider,
        label: connection.label,
        spec: null,
      },
    ];
  });
}

const INACTIVE_WORDS: Readonly<Record<InactiveModelConnection["status"], string>> = {
  invalid: "Key rejected",
  expired: "Key expired",
  attention_required: "Key needs attention",
};

type Read =
  | { readonly kind: "reading" }
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "ready";
      readonly rows: readonly ModelRow[];
      readonly inactive: readonly InactiveModelConnection[];
    };

function readOf(result: MeResult): Read {
  if (result.kind !== "allowed" || result.setup.kind !== "ready") {
    return { kind: "unavailable" };
  }
  return {
    kind: "ready",
    rows: modelRowsOf(result.setup.modelConnections),
    inactive: result.setup.inactiveModelConnections ?? [],
  };
}

export function ModelSheet(props: { readonly sessionId: string }) {
  const { sessionId } = props;
  const services = useServices();
  const router = useRouter();
  const { colors } = useTheme();
  const shown = useShownRun(sessionId);
  const run = shown?.run ?? null;
  const next = useNextModel(sessionId, run?.runId ?? null);
  const [read, setRead] = useState<Read>({ kind: "reading" });
  useEffect(() => {
    let live = true;
    void readMe(services.api).then(
      (result) => live && setRead(readOf(result)),
      () => live && setRead({ kind: "unavailable" }),
    );
    return () => {
      live = false;
    };
  }, [services]);

  const close = () => (router.canGoBack() ? router.back() : undefined);
  const switchable = canSwitchModel(run);
  const selected =
    next !== null
      ? { connectionId: next.record.modelConnectionId, modelId: next.record.modelId }
      : run?.model == null
        ? null
        : { connectionId: run.model.modelConnectionId, modelId: run.model.modelId };

  const choose = (row: ModelRow) => {
    if (run === null || !switchable) {
      return;
    }
    const choice = { connectionId: row.connectionId, modelId: row.modelId };
    const record = switchRecord(row, null);
    if (!isAnotherModel(run, choice) || record === null) {
      chooseNextModel(sessionId, null);
    } else {
      const summary = switchSummary({ row, run, usedTokens: shown?.usedTokens ?? null });
      chooseNextModel(sessionId, {
        runId: run.runId,
        record,
        name: summary.modelName,
        charged: summary.charged,
        shortfalls: summary.shortfalls,
      });
    }
    close();
  };

  const inactiveProviders = new Map<ModelProvider, InactiveModelConnection>();
  if (read.kind === "ready") {
    for (const key of read.inactive) {
      inactiveProviders.set(key.provider, key);
    }
  }

  return (
    <Sheet title="Model" subtitle="For the next message in this session" onClose={close}>
      <ScrollView contentContainerStyle={styles.body}>
        {!switchable ? (
          <Text variant="callout" tone="muted" testID="model-sheet-locked">
            A working run keeps its model. Choose another between runs, or while a run is paused.
          </Text>
        ) : read.kind === "reading" ? (
          <Text variant="callout" tone="muted">
            Reading your models…
          </Text>
        ) : read.kind === "unavailable" ? (
          <Text variant="callout" tone="muted">
            Your models could not be read. Check the connection and open this again.
          </Text>
        ) : (
          <View style={[styles.group, { backgroundColor: colors.grouped }]}>
            {read.rows.map((row, at) => {
              const on =
                selected !== null &&
                selected.connectionId === row.connectionId &&
                selected.modelId === row.modelId;
              return (
                <Pressable
                  key={row.key}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={`${row.name}${row.provider === undefined ? "" : `, ${PROVIDER_LABEL[row.provider]}`}`}
                  onPress={() => choose(row)}
                  testID={`model-row-${row.modelId}`}
                  style={({ pressed }) => [
                    styles.row,
                    at > 0
                      ? { borderTopColor: colors.line, borderTopWidth: StyleSheet.hairlineWidth }
                      : null,
                    { opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  <Text variant="body" strong={on} style={styles.name} numberOfLines={1}>
                    {row.name}
                  </Text>
                  {row.provider === undefined ? null : (
                    <Text variant="sub" tone="muted">
                      {PROVIDER_LABEL[row.provider]}
                    </Text>
                  )}
                  {on ? (
                    <Icon name="check" size="sm" color={colors.text} />
                  ) : (
                    <View style={styles.check} />
                  )}
                </Pressable>
              );
            })}
            {[...inactiveProviders.values()].map((key) => (
              <View
                key={key.modelConnectionId}
                style={[
                  styles.row,
                  { borderTopColor: colors.line, borderTopWidth: StyleSheet.hairlineWidth },
                ]}
              >
                <Text variant="body" tone="faint" style={styles.name}>
                  {PROVIDER_LABEL[key.provider]}
                </Text>
                <Text variant="sub" tone="muted">
                  {INACTIVE_WORDS[key.status]}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Replace the ${PROVIDER_LABEL[key.provider]} key`}
                  onPress={() => router.push("/settings/providers")}
                  hitSlop={8}
                >
                  <Text variant="sub" strong>
                    Replace
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        )}
        {next === null || !switchable ? null : (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              chooseNextModel(sessionId, null);
              close();
            }}
            style={styles.keep}
            testID="model-keep"
          >
            <Text variant="callout" tone="muted" strong>
              Keep this run's model
            </Text>
          </Pressable>
        )}
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: 14, paddingBottom: 40 },
  group: { borderRadius: 16, overflow: "hidden" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 52,
    paddingHorizontal: 16,
  },
  name: { flex: 1, minWidth: 0 },
  check: { width: 18 },
  keep: { alignSelf: "center", paddingVertical: 6 },
});
