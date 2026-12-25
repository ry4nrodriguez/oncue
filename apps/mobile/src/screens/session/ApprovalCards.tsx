/**
 * The two kinds of approval card above the composer. The agent's own
 * permission ask (record 09): what it wants in full (the whole command or
 * path), Deny and Allow once side by side, and the wider allows beneath; a
 * secret file offers only once or deny. Any other approval (a secret the run
 * needs, a push the policy holds): what it is for, its target and scope, and
 * Deny or Approve. Nothing is allowed without its detail on screen, and every
 * word comes from the session object. A card has no deadline: it says whether
 * the sandbox still holds the call, or stopped and starts again on an answer.
 */
import {
  APPROVAL_WAIT_WORDS,
  approvalWait,
  CATEGORY_LABEL,
  NO_REPOSITORY_WAIT_WORDS,
  askedDetail as sharedAskedDetail,
  widerAnswersReach,
} from "@oncue/client";
import type { ApprovalView, PermissionCategory, SessionView, ToolView } from "@oncue/protocol";
import { Pressable, StyleSheet, View } from "react-native";
import { approvalAction, permissionAction, scopesFor } from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import { MONO } from "../../theme/tokens";
import { CodeBox } from "../../ui/CodeBox";
import { DecisionCard } from "../../ui/DecisionCard";
import { Text } from "../../ui/Text";
import { CardProblem } from "./CardProblem";
import { useCardActions } from "./use-card-actions";

const TOOL_WORD: Partial<Record<NonNullable<ToolView["category"]>, string>> = {
  shell: "Shell",
  verification: "Shell",
  file_read: "Read",
  file_write: "Edit",
  search: "Search",
  web: "Web",
  browser: "Browser",
  git_local: "Git",
  git_remote: "Git",
};

/** What the ask is about, whole, by the rule the web's card uses. */
export function askedDetail(
  view: SessionView,
  approval: ApprovalView,
): { readonly text: string; readonly command: boolean } {
  return sharedAskedDetail(view, approval);
}

export function PermissionCard(props: {
  readonly view: SessionView;
  readonly approval: ApprovalView;
  /** A session with no repository loses its files when the sandbox stops, so the card says so. */
  readonly hasRepository?: boolean;
  readonly actions: SessionActions;
}) {
  const { view, approval } = props;
  const card = useCardActions(props.actions);
  const category = approval.category as PermissionCategory;
  const scopes = scopesFor(category);
  const run = { runId: approval.runId };
  const detail = askedDetail(view, approval);
  const answer = (decision: "approved" | "rejected", scope?: "once" | "session" | "always") =>
    card.send(permissionAction(run, approval, decision, scope));
  const word = approval.toolCategory === null ? undefined : TOOL_WORD[approval.toolCategory];
  const wait = approvalWait(view, approval);
  return (
    <DecisionCard
      title={approval.title}
      {...(word === undefined ? {} : { trailing: word })}
      testID="permission-card"
      actions={[
        {
          label: "Deny",
          variant: "quiet",
          onPress: () => answer("rejected"),
          disabled: card.busy,
          testID: "permission-deny",
        },
        {
          label: "Allow once",
          onPress: () => answer("approved", "once"),
          disabled: card.busy,
          testID: "permission-allow-once",
        },
      ]}
      footer={
        <>
          {scopes.length > 1 ? (
            <View style={styles.wider}>
              {scopes.includes("session") ? (
                <QuietAnswer
                  label="Allow for this session"
                  disabled={card.busy}
                  onPress={() => answer("approved", "session")}
                  testID="permission-allow-session"
                />
              ) : null}
              {scopes.includes("always") ? (
                <QuietAnswer
                  label="Always allow"
                  disabled={card.busy}
                  onPress={() => answer("approved", "always")}
                  testID="permission-allow-always"
                />
              ) : null}
            </View>
          ) : null}
          {scopes.length > 1 ? (
            <Text variant="caption" tone="faint" testID="permission-reach">
              {widerAnswersReach(category)}
            </Text>
          ) : null}
          <CardProblem problem={card.problem} onRetry={card.retry} testID="permission-problem" />
        </>
      }
    >
      <CodeBox
        sections={[{ text: detail.command ? `$ ${detail.text}` : detail.text }]}
        label={`Asked: ${detail.text}`}
        testID="permission-detail"
      />
      <Text variant="sub" tone="muted">
        {approval.intendedAction}
      </Text>
      <Text variant="caption" tone="faint" testID="permission-wait">
        {`${CATEGORY_LABEL[category]} · ${APPROVAL_WAIT_WORDS[wait]}`}
      </Text>
      {props.hasRepository === false ? (
        <Text variant="caption" tone="faint" testID="permission-no-repository">
          {NO_REPOSITORY_WAIT_WORDS[wait]}
        </Text>
      ) : null}
    </DecisionCard>
  );
}

function QuietAnswer(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled: boolean;
  readonly testID: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={6}
      testID={props.testID}
      style={({ pressed }) => ({ opacity: props.disabled ? 0.4 : pressed ? 0.6 : 1 })}
    >
      <Text variant="callout" tone="muted" strong>
        {props.label}
      </Text>
    </Pressable>
  );
}

/** A secret the run needs, a push the policy holds: what it is for, its target and scope, yes or no. */
export function OtherApprovalCard(props: {
  readonly view: SessionView;
  readonly approval: ApprovalView;
  readonly actions: SessionActions;
}) {
  const { approval } = props;
  const card = useCardActions(props.actions);
  return (
    <DecisionCard
      title={approval.title}
      testID="approval-card"
      actions={[
        {
          label: "Deny",
          variant: "quiet",
          disabled: card.busy,
          onPress: () => card.send(approvalAction(approval.runId, approval.approvalId, "rejected")),
          testID: "approval-deny",
        },
        {
          label: "Approve",
          disabled: card.busy,
          onPress: () => card.send(approvalAction(approval.runId, approval.approvalId, "approved")),
          testID: "approval-approve",
        },
      ]}
      footer={<CardProblem problem={card.problem} onRetry={card.retry} testID="approval-problem" />}
    >
      <Text variant="callout">{approval.intendedAction}</Text>
      <View style={styles.facts}>
        <Fact label="Target" value={approval.resource} mono />
        <Fact label="Scope" value={approval.requestedScope} />
      </View>
      <Text variant="caption" tone="faint" testID="approval-wait">
        {APPROVAL_WAIT_WORDS[approvalWait(props.view, approval)]}
      </Text>
      <Text variant="caption" tone="faint">
        Nothing is supplied unless you approve.
      </Text>
    </DecisionCard>
  );
}

function Fact(props: { readonly label: string; readonly value: string; readonly mono?: boolean }) {
  return (
    <View style={styles.fact}>
      <Text variant="sub" tone="muted" style={styles.factLabel}>
        {props.label}
      </Text>
      <Text variant="sub" style={[styles.factValue, props.mono ? styles.mono : null]} selectable>
        {props.value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wider: { flexDirection: "row", justifyContent: "center", gap: 22, flexWrap: "wrap" },
  facts: { gap: 4 },
  fact: { flexDirection: "row", gap: 10 },
  factLabel: { width: 62 },
  factValue: { flex: 1 },
  mono: { fontFamily: MONO },
});
