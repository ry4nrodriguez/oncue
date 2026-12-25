/**
 * The agent: which harness runs the session (each with its mark and
 * whether it can run now), which model it runs on, and how hard it thinks.
 * Choosing a harness that cannot run the chosen model moves the model to one
 * it can; choosing a model the harness cannot run moves the harness, as the
 * web's agent chip does. A harness that needs a key leads to setup; one the
 * deployment does not enable is shown and cannot be chosen.
 */
import { HARNESS_BRAND_MARK, PROVIDER_BRAND_MARK, shortModelName } from "@oncue/client";
import { useRouter } from "expo-router";
import { ScrollView, StyleSheet, View } from "react-native";
import { SPACE } from "../../theme/tokens";
import { BrandMark } from "../../ui/BrandMark";
import { Segmented } from "../../ui/Segmented";
import { Sheet } from "../../ui/Sheet";
import { Text } from "../../ui/Text";
import { effortWord, modelKey, modelsFor } from "./choices";
import { useNewSessionState } from "./NewSessionContext";
import { Group, GroupLabel, PickRow } from "./parts";

export function AgentSheet() {
  const state = useNewSessionState();
  const router = useRouter();
  const harnesses = state.choices?.harnesses ?? [];
  const models = modelsFor(state.choices?.models ?? [], state.harness);
  const levels = state.model?.effort ?? null;

  return (
    <Sheet title="Agent" onClose={() => router.back()}>
      <ScrollView contentContainerStyle={styles.content}>
        <GroupLabel>Harness</GroupLabel>
        {harnesses.length === 0 ? (
          <Text variant="callout" tone="muted" style={styles.line}>
            {state.setupRead === "loading" ? "Loading…" : "No agent is available yet."}
          </Text>
        ) : (
          <Group>
            {harnesses.map((harness, index) => {
              const ready = harness.state === "ready";
              return (
                <PickRow
                  key={harness.id}
                  label={harness.name}
                  lead={<BrandMark id={HARNESS_BRAND_MARK[harness.id]} tile="md" />}
                  chosen={state.harness?.id === harness.id}
                  off={!ready}
                  divided={index < harnesses.length - 1}
                  {...(ready
                    ? { onPress: () => state.chooseHarness(harness) }
                    : harness.state === "needs_key"
                      ? { tail: "Set up", onPress: () => router.push("/settings") }
                      : { tail: "Not enabled" })}
                  testID={`harness-${harness.id}`}
                />
              );
            })}
          </Group>
        )}

        <GroupLabel>Model</GroupLabel>
        {models.length === 0 ? (
          <Text variant="callout" tone="muted" style={styles.line}>
            {state.setupRead === "loading"
              ? "Loading…"
              : "No model key works with this agent yet. Add one in setup."}
          </Text>
        ) : (
          <Group>
            {models.map((model, index) => (
              <PickRow
                key={modelKey(model)}
                label={shortModelName(model.name)}
                lead={
                  model.provider === null ? undefined : (
                    <BrandMark id={PROVIDER_BRAND_MARK[model.provider]} size={18} />
                  )
                }
                chosen={state.model !== null && modelKey(state.model) === modelKey(model)}
                divided={index < models.length - 1}
                onPress={() => state.chooseModel(model)}
                testID={`model-${model.modelId}`}
              />
            ))}
          </Group>
        )}

        {levels === null || state.effort === null ? null : (
          <>
            <GroupLabel>Effort</GroupLabel>
            <View>
              <Segmented
                options={levels.map((level) => ({ value: level, label: effortWord(level) }))}
                value={state.effort}
                onChange={state.chooseEffort}
              />
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: SPACE.xxl },
  line: { paddingHorizontal: 4, paddingVertical: 12 },
});
