/**
 * The agent's questions (record 12), one at a time above the composer: the
 * question, its choices (one, or several), a typed answer where the agent
 * allows one, and Skip and Next, which reads Send on the last. Dismiss closes
 * the card without an answer. Every string is the agent's and draws as text.
 */
import type { AskedQuestion, QuestionView, SessionView } from "@oncue/protocol";
import { useState } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import {
  type QuestionPick,
  questionAnswerAction,
  questionDismissAction,
} from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import { useTheme } from "../../theme/theme";
import { DecisionCard } from "../../ui/DecisionCard";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { CardProblem } from "./CardProblem";
import { useCardActions } from "./use-card-actions";

const EMPTY: QuestionPick = { chosen: [], typed: "" };

/** A choice made: one replaces another and choosing it again keeps it; several toggle. */
export function choose(question: AskedQuestion, pick: QuestionPick, label: string): QuestionPick {
  if (question.multiple) {
    return {
      ...pick,
      chosen: pick.chosen.includes(label)
        ? pick.chosen.filter((entry) => entry !== label)
        : [...pick.chosen, label],
    };
  }
  // A single choice clears a typed answer, which would otherwise win.
  return { chosen: [label], typed: "" };
}

/** Typing an answer to a single choice clears the row it replaces. */
export function typeAnswer(
  question: AskedQuestion,
  pick: QuestionPick,
  typed: string,
): QuestionPick {
  return question.multiple ? { ...pick, typed } : { chosen: [], typed };
}

export function QuestionCard(props: {
  readonly view: SessionView;
  readonly question: QuestionView;
  readonly actions: SessionActions;
}) {
  const { view, question } = props;
  const { colors, scheme } = useTheme();
  const card = useCardActions(props.actions);
  const [index, setIndex] = useState(0);
  const [picks, setPicks] = useState<readonly QuestionPick[]>(() =>
    question.questions.map(() => EMPTY),
  );
  const total = question.questions.length;
  const current = question.questions[index] as AskedQuestion;
  const pick = picks[index] ?? EMPTY;
  const last = index === total - 1;

  const update = (next: QuestionPick) =>
    setPicks((all) => all.map((entry, at) => (at === index ? next : entry)));
  const submit = (final: readonly QuestionPick[]) =>
    card.send(questionAnswerAction(view, question, final));
  const next = () => {
    if (last) {
      submit(picks);
    } else {
      setIndex(index + 1);
    }
  };
  // A skipped question is sent empty, whatever was picked on it.
  const skip = () => {
    const skipped = picks.map((entry, at) => (at === index ? EMPTY : entry));
    setPicks(skipped);
    if (last) {
      submit(skipped);
    } else {
      setIndex(index + 1);
    }
  };

  return (
    <DecisionCard
      title={current.text}
      {...(total > 1 ? { trailing: `${index + 1}/${total}` } : {})}
      testID="question-card"
      actions={[
        {
          label: "Skip",
          variant: "quiet",
          onPress: skip,
          disabled: card.busy,
          testID: "question-skip",
        },
        {
          label: last ? "Send" : "Next",
          onPress: next,
          disabled: card.busy,
          testID: "question-next",
        },
      ]}
      footer={
        <>
          <View style={styles.footer}>
            {index > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Previous question"
                onPress={() => setIndex(index - 1)}
                hitSlop={8}
              >
                <Text variant="sub" tone="muted" strong>
                  Back
                </Text>
              </Pressable>
            ) : (
              <View />
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss the question"
              accessibilityState={{ disabled: card.busy }}
              disabled={card.busy}
              onPress={() => card.send(questionDismissAction(view, question))}
              hitSlop={8}
              testID="question-dismiss"
            >
              <Text variant="sub" tone="muted" strong>
                Dismiss
              </Text>
            </Pressable>
          </View>
          <CardProblem problem={card.problem} onRetry={card.retry} testID="question-problem" />
        </>
      }
    >
      <View style={styles.options} accessibilityRole={current.multiple ? "list" : "radiogroup"}>
        {current.options.map((option) => {
          const on = pick.chosen.includes(option.label);
          return (
            <Pressable
              key={option.label}
              accessibilityRole={current.multiple ? "checkbox" : "radio"}
              accessibilityState={{ checked: on, disabled: card.busy }}
              accessibilityLabel={option.label}
              accessibilityHint={option.description}
              disabled={card.busy}
              onPress={() => update(choose(current, pick, option.label))}
              testID={`question-option-${option.label}`}
              style={[
                styles.option,
                { borderColor: on ? colors.text : colors.line },
                on ? { borderWidth: 2 } : null,
              ]}
            >
              <View
                style={[
                  current.multiple ? styles.box : styles.radio,
                  {
                    borderColor: on ? colors.text : colors.lineStrong,
                    borderWidth: on && !current.multiple ? 6 : 1.8,
                    backgroundColor: on && current.multiple ? colors.text : "transparent",
                  },
                ]}
              >
                {on && current.multiple ? <Icon name="check" size="xs" color={colors.bg} /> : null}
              </View>
              <View style={styles.optionText}>
                <Text variant="body">{option.label}</Text>
                {option.description.length === 0 ? null : (
                  <Text variant="sub" tone="muted">
                    {option.description}
                  </Text>
                )}
              </View>
            </Pressable>
          );
        })}
        {current.allowOther ? (
          <TextInput
            value={pick.typed ?? ""}
            onChangeText={(typed) => update(typeAnswer(current, pick, typed))}
            editable={!card.busy}
            placeholder="Something else"
            placeholderTextColor={colors.faint}
            keyboardAppearance={scheme}
            accessibilityLabel="Your own answer"
            testID="question-other"
            style={[styles.other, { borderColor: colors.line, color: colors.text }]}
          />
        ) : null}
      </View>
    </DecisionCard>
  );
}

const styles = StyleSheet.create({
  options: { gap: 8 },
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 14,
    borderWidth: 1,
  },
  radio: { width: 20, height: 20, borderRadius: 10 },
  box: { width: 20, height: 20, borderRadius: 6, alignItems: "center", justifyContent: "center" },
  optionText: { flex: 1, minWidth: 0 },
  other: {
    minHeight: 44,
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontSize: 16,
  },
  footer: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
});
