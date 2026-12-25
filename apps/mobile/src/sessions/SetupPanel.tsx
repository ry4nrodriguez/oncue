/**
 * Setup that is not finished: each app's mark, a plain green check once it
 * is connected, and a tap on a step that is not done to finish it on the
 * phone: GitHub's install page in the system browser, the model key and Modal
 * in Settings. The browser's own setup page is one tap away too.
 */
import { PROVIDER_BRAND_MARK, PROVIDER_LABEL, type SetupState } from "@oncue/client";
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../theme/theme";
import { RADIUS, SPACE } from "../theme/tokens";
import { BrandMark, type BrandMarkId } from "../ui/BrandMark";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Text } from "../ui/Text";

type StepState = "done" | "not_yet" | "attention";

export type SetupStepKey = "github" | "model" | "modal";

export type SetupStep = {
  readonly key: SetupStepKey;
  readonly name: string;
  readonly logo: BrandMarkId;
  readonly detail: string;
  readonly state: StepState;
};

const STUCK_WORDS = {
  cancelled: "The install was cancelled",
  no_repositories: "No repositories chosen",
  pending_approval: "Waiting for an owner's approval",
} as const;

/** The three steps the web's setup walks, as far as this answer tells. */
export function setupSteps(setup: Exclude<SetupState, { kind: "ready" }>): readonly SetupStep[] {
  const github: SetupStep =
    setup.kind === "connect_github"
      ? {
          key: "github",
          name: "GitHub",
          logo: "github",
          detail: "Your repositories",
          state: "not_yet",
        }
      : setup.kind === "github_stuck"
        ? {
            key: "github",
            name: "GitHub",
            logo: "github",
            detail: STUCK_WORDS[setup.reason],
            state: "attention",
          }
        : { key: "github", name: "GitHub", logo: "github", detail: "Connected", state: "done" };
  const connection = setup.kind === "connect_modal" ? setup.modelConnections[0] : undefined;
  const provider = connection?.provider;
  const model: SetupStep =
    connection === undefined
      ? { key: "model", name: "Model key", logo: "anthropic", detail: "Optional", state: "not_yet" }
      : {
          key: "model",
          name: "Model key",
          logo: provider === undefined ? "anthropic" : PROVIDER_BRAND_MARK[provider],
          detail: provider === undefined ? connection.label : PROVIDER_LABEL[provider],
          state: "done",
        };
  const modal: SetupStep = {
    key: "modal",
    name: "Modal",
    logo: "modal",
    detail: "Runs your sandboxes",
    state: "not_yet",
  };
  return [github, model, modal];
}

const COUNT_WORDS = ["No steps", "One step", "Two steps", "Three steps"];

export function stepsLeftTitle(steps: readonly SetupStep[]): string {
  const left = steps.filter((step) => step.state !== "done").length;
  return `${COUNT_WORDS[left] ?? `${left} steps`} left`;
}

export function SetupPanel(props: {
  readonly setup: Exclude<SetupState, { kind: "ready" }>;
  readonly onOpenWeb: () => void;
  readonly onCheckAgain: () => void;
  /** Finishes a step on the phone; absent, the steps are only shown. */
  readonly onStep?: (step: SetupStepKey) => void;
}) {
  const { colors } = useTheme();
  const steps = setupSteps(props.setup);
  return (
    <View style={styles.panel} testID="setup-panel">
      <View style={styles.head}>
        <Text variant="title" accessibilityRole="header">
          {stepsLeftTitle(steps)}
        </Text>
        <Text variant="callout" tone="muted">
          {props.onStep === undefined
            ? "Setup is done in the browser. Come back here when it is."
            : "Tap a step to finish it here, or open the browser."}
        </Text>
      </View>
      <View style={[styles.group, { backgroundColor: colors.grouped }]}>
        {steps.map((step, index) => {
          const tappable = step.state !== "done" && props.onStep !== undefined;
          return (
            <Pressable
              key={step.key}
              disabled={!tappable}
              onPress={() => props.onStep?.(step.key)}
              style={({ pressed }) => [
                styles.step,
                index < steps.length - 1
                  ? { borderBottomColor: colors.line, borderBottomWidth: 1 }
                  : null,
                pressed ? { backgroundColor: colors.surface2 } : null,
              ]}
              accessible
              accessibilityRole={tappable ? "button" : undefined}
              accessibilityLabel={`${step.name}, ${step.detail}, ${
                step.state === "done"
                  ? "connected"
                  : step.state === "attention"
                    ? "needs attention"
                    : "not yet"
              }`}
              testID={`setup-step-${step.key}`}
            >
              <BrandMark id={step.logo} tile="lg" />
              <View style={styles.grow}>
                <Text variant="row" strong={step.state !== "done"}>
                  {step.name}
                </Text>
                <Text variant="sub" tone={step.state === "attention" ? "attentionText" : "muted"}>
                  {step.detail}
                </Text>
              </View>
              {step.state === "done" ? (
                <Icon
                  name="check"
                  color={colors.positiveStrong}
                  testID={`setup-done-${step.key}`}
                />
              ) : (
                <>
                  <Text variant="callout" tone="muted">
                    Not yet
                  </Text>
                  {tappable ? <Icon name="chevronRight" size="xs" color={colors.faint} /> : null}
                </>
              )}
            </Pressable>
          );
        })}
      </View>
      <View style={styles.actions}>
        <Button label="Open in browser" icon="external" full onPress={props.onOpenWeb} />
        <Button
          label="Check again"
          icon="refresh"
          variant="quiet"
          full
          onPress={props.onCheckAgain}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { paddingBottom: SPACE.xl },
  head: { paddingTop: 36, paddingHorizontal: 24, paddingBottom: 26, gap: SPACE.sm },
  group: { marginHorizontal: SPACE.lg, borderRadius: RADIUS.card, overflow: "hidden" },
  step: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    minHeight: 64,
    paddingHorizontal: SPACE.lg,
  },
  grow: { flex: 1, minWidth: 0 },
  actions: { paddingHorizontal: 24, paddingTop: SPACE.xxl, gap: SPACE.md },
});
