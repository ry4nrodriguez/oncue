/**
 * A run stopped on its model, its key, or a pause (record 15): the failure in
 * a few words, what to do about it, and the ways on the web offers: another
 * model (chosen in a sheet, carried by the next message), Replace key (in
 * Settings), and Continue, which picks the run up from its last checkpoint
 * once a message can reach it. Continue starts a sandbox, so it is only ever
 * sent by its own tap.
 */
import { isModelProvider } from "@oncue/client";
import type { RunView } from "@oncue/protocol";
import { Pressable, StyleSheet } from "react-native";
import { CONTINUE_MESSAGE, messageCommand } from "../../actions/compose";
import type { SessionAction } from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import { useTheme } from "../../theme/theme";
import { type DecisionAction, DecisionCard } from "../../ui/DecisionCard";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { CardProblem } from "./CardProblem";
import type { Decision } from "./decisions";
import {
  KEY_GUIDANCE,
  modelFailureNote,
  modelFailureSentence,
  modelFailureTitle,
  type RunConnectionState,
  WAIT_GUIDANCE,
} from "./model-failure";
import { useCardActions } from "./use-card-actions";

type Stopped = Extract<Decision, { readonly kind: "stopped" }>;

/** Continue, as the web's rail sends it: an ordinary follow-up the timeline shows. */
export function continueAction(run: RunView, sandboxLive: boolean): SessionAction {
  return {
    key: `continue:${run.runId}`,
    build: (commandId) =>
      messageCommand({ run, text: CONTINUE_MESSAGE, sandboxLive, runModelUsable: true }, commandId),
  };
}

export type StoppedWords = {
  readonly title: string;
  readonly body: string | null;
  readonly linksToKeys: boolean;
  /** A key that stopped working draws a key; anything else the yellow dot. */
  readonly keyMark: boolean;
};

/** What the card says, from the stop and what is known of the key. Pure. */
export function stoppedWords(
  stop: Stopped,
  context: {
    readonly sandboxLive: boolean;
    /** Null until the key's state has been read since the pause. */
    readonly connection: RunConnectionState | null;
  },
): StoppedWords {
  const { run, failure } = stop;
  if (failure !== null) {
    const note = modelFailureNote({
      failure,
      sandboxLive: context.sandboxLive,
      connection: context.connection,
    });
    const provider = run.model?.provider;
    const title = modelFailureTitle(failure, isModelProvider(provider) ? provider : null);
    const sentence = modelFailureSentence(failure);
    return {
      title,
      body: note.next ?? (title === sentence ? null : sentence),
      linksToKeys: note.linksToKeys,
      keyMark:
        failure.category === "authentication_failed" || failure.category === "usage_limit_reached",
    };
  }
  if (stop.needsNewKey && context.connection !== null && context.connection !== "active") {
    return {
      title: "The model key stopped working",
      body: KEY_GUIDANCE[context.connection],
      linksToKeys: true,
      keyMark: true,
    };
  }
  const title = run.state === "interrupted" ? "Run interrupted" : "Run paused";
  return {
    title,
    body:
      stop.wait !== null
        ? WAIT_GUIDANCE[stop.wait]
        : stop.canContinue
          ? "Continue picks the run up from its last checkpoint."
          : null,
    linksToKeys: false,
    keyMark: false,
  };
}

export function StoppedCard(props: {
  readonly stop: Stopped;
  readonly sandboxLive: boolean;
  readonly connection: RunConnectionState | null;
  /** Another model can be chosen for the next run. */
  readonly offersAnotherModel: boolean;
  readonly onOtherModel: () => void;
  readonly onReplaceKey: () => void;
  readonly actions: SessionActions;
}) {
  const { stop, sandboxLive } = props;
  const { colors } = useTheme();
  const card = useCardActions(props.actions);
  const words = stoppedWords(stop, { sandboxLive, connection: props.connection });
  const choices: DecisionAction[] = [];
  if (props.offersAnotherModel && (words.linksToKeys || stop.needsNewKey)) {
    choices.push({
      label: "Other model",
      variant: "quiet",
      onPress: props.onOtherModel,
      testID: "stopped-other-model",
    });
  }
  if (words.linksToKeys) {
    choices.push({
      label: "Replace key",
      onPress: props.onReplaceKey,
      testID: "stopped-replace-key",
    });
  }
  if (stop.canContinue) {
    choices.push({
      label: "Continue",
      onPress: () => card.send(continueAction(stop.run, sandboxLive)),
      disabled: card.busy,
      testID: "stopped-continue",
    });
  }
  // Two answers side by side at most; a third becomes a quiet line under them.
  const [extra, ...shown] = choices.length > 2 ? choices : [undefined, ...choices];
  const actions = shown
    .filter((choice): choice is DecisionAction => choice !== undefined)
    .map((choice, at, all) =>
      at < all.length - 1 ? { ...choice, variant: "quiet" as const } : choice,
    );
  return (
    <DecisionCard
      title={words.title}
      {...(words.keyMark ? { mark: <Icon name="key" size="md" color={colors.danger} /> } : {})}
      testID="stopped-card"
      actions={actions}
      footer={
        <>
          {extra === undefined ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={extra.label}
              onPress={extra.onPress}
              hitSlop={6}
              style={styles.extra}
              testID={extra.testID}
            >
              <Text variant="callout" tone="muted" strong>
                {extra.label}
              </Text>
            </Pressable>
          )}
          <CardProblem problem={card.problem} onRetry={card.retry} testID="stopped-problem" />
        </>
      }
    >
      {words.body === null ? null : (
        <Text variant="callout" tone="muted">
          {words.body}
        </Text>
      )}
    </DecisionCard>
  );
}

const styles = StyleSheet.create({ extra: { alignSelf: "center" } });
