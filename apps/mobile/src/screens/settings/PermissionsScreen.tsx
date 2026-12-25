/**
 * Settings, Agent permissions (record 09): what every new session does when
 * the coding agent asks for something outside the usual, and the kinds of
 * ask the workspace has said "Always allow" to, each of which can be
 * forgotten, or all at once. This is the only place a saved rule is
 * forgotten. The control plane decides every ask from this; the words are
 * the web's (`@oncue/client`'s approvals).
 */
import {
  type ApprovalSettings,
  CATEGORY_LABEL,
  DEFAULT_CHOICES,
  harnessAskLines,
  QUIET_ASKS_SENTENCE,
  SAVED_RULES_SENTENCE,
} from "@oncue/client";
import type { PermissionCategory } from "@oncue/protocol";
import { useState } from "react";
import { requestOutcome } from "../../actions/use-request";
import {
  forgetApprovalRules,
  readApprovalSettings,
  removeApprovalRule,
  setApprovalDefault,
} from "../../api/settings";
import { useServices } from "../../services";
import { Button } from "../../ui/Button";
import {
  ChoiceRow,
  Group,
  GroupFoot,
  GroupLabel,
  Problem,
  Row,
  SettingsPage,
  useLoaded,
} from "./parts";

/** Settings' row names for saved rules, shared with the web. */
export const CATEGORY_WORDS: Readonly<Record<PermissionCategory, string>> = CATEGORY_LABEL;

export function PermissionsScreen() {
  const { api } = useServices();
  const loaded = useLoaded(() => readApprovalSettings(api));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const settings: ApprovalSettings | null =
    loaded.result?.kind === "read" ? loaded.result.settings : null;

  const apply = async (work: () => ReturnType<typeof setApprovalDefault>) => {
    if (busy) {
      return;
    }
    setBusy(true);
    setProblem(null);
    const result = await work();
    setBusy(false);
    if (result.kind === "read") {
      loaded.set(result);
    } else {
      setProblem(requestOutcome(result).problem ?? "OnCue couldn't save that. Try again.");
    }
  };

  return (
    <SettingsPage
      title="Agent permissions"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={loaded.reload}
    >
      {loaded.result !== null && settings === null ? (
        <Problem>OnCue couldn't read this setting. Pull down to try again.</Problem>
      ) : null}
      {settings === null ? null : (
        <>
          <GroupLabel>Every new session</GroupLabel>
          <Group testID="approval-default">
            {DEFAULT_CHOICES.map((choice) => (
              <ChoiceRow
                key={choice.mode}
                label={choice.name}
                detail={choice.description}
                chosen={settings.defaultMode === choice.mode}
                disabled={busy}
                onPress={() => {
                  if (settings.defaultMode !== choice.mode) {
                    void apply(() => setApprovalDefault(api, choice.mode));
                  }
                }}
                testID={`approval-default-${choice.mode}`}
              />
            ))}
          </Group>
          <Problem>{problem}</Problem>
          {settings.rules.length === 0 ? null : (
            <>
              <GroupLabel>Always allowed</GroupLabel>
              <Group testID="approval-rules">
                {settings.rules.map((rule) => (
                  <Row
                    key={rule.category}
                    label={CATEGORY_WORDS[rule.category]}
                    trailing={
                      <Button
                        label="Forget"
                        variant="link"
                        disabled={busy}
                        onPress={() => void apply(() => removeApprovalRule(api, rule.category))}
                      />
                    }
                    testID={`approval-rule-${rule.category}`}
                  />
                ))}
                <Row
                  label="Forget all"
                  trailing={
                    <Button
                      label="Forget all"
                      variant="link"
                      disabled={busy}
                      onPress={() => void apply(() => forgetApprovalRules(api))}
                      testID="approval-rules-forget-all"
                    />
                  }
                />
              </Group>
              <GroupFoot>{SAVED_RULES_SENTENCE}</GroupFoot>
            </>
          )}
          <GroupFoot>
            Secret files such as .env always ask. Actions OnCue never allows, such as force pushes,
            stay unavailable.
          </GroupFoot>
          <GroupFoot>{QUIET_ASKS_SENTENCE}</GroupFoot>
          <GroupFoot>{harnessAskLines().join(" ")}</GroupFoot>
        </>
      )}
    </SettingsPage>
  );
}
