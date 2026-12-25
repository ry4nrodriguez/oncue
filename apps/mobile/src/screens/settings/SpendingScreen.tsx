/**
 * Settings, Spending limit (record 06), as the web's page has it: the model
 * spend at which each session of the workspace is warned, and at which its run
 * pauses until someone allows more. Modal's compute is not counted. A change
 * applies from each session's next run; the control plane enforces it.
 */
import { centsFromDollars, dollars, type SpendLimits } from "@oncue/client";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { requestOutcome } from "../../actions/use-request";
import { readLimits, setSpendLimits } from "../../api/settings";
import { useServices } from "../../services";
import { Button } from "../../ui/Button";
import {
  Field,
  Group,
  GroupFoot,
  GroupLabel,
  Note,
  Problem,
  SettingsPage,
  useLoaded,
} from "./parts";

/** An amount as the field shows it: "2" for whole dollars, "2.50" otherwise. */
export function shownDollars(cents: number): string {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

/** What the form would send, or why it cannot. Pure, and the web's rules. */
export function spendFromFields(
  warn: string,
  pause: string,
): { readonly spend: SpendLimits } | { readonly problem: string } {
  const warnCents = centsFromDollars(warn);
  const pauseCents = centsFromDollars(pause);
  if (warnCents === null || pauseCents === null || pauseCents < 1) {
    return { problem: "Enter each amount in dollars, up to $1000." };
  }
  if (warnCents > pauseCents) {
    return { problem: "The warning has to come at or before the pause." };
  }
  return { spend: { warnCents, pauseCents } };
}

export function SpendingScreen() {
  const { api } = useServices();
  const loaded = useLoaded(() => readLimits(api));
  const saved = loaded.result?.kind === "read" ? loaded.result.limits.spend : null;
  const [warn, setWarn] = useState("");
  const [pause, setPause] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (saved !== null) {
      setWarn(shownDollars(saved.warnCents));
      setPause(shownDollars(saved.pauseCents));
    }
  }, [saved]);

  const save = async () => {
    if (busy) {
      return;
    }
    setNote(null);
    const form = spendFromFields(warn, pause);
    if ("problem" in form) {
      setProblem(form.problem);
      return;
    }
    setProblem(null);
    setBusy(true);
    const result = await setSpendLimits(api, form.spend);
    setBusy(false);
    if (result.kind === "read") {
      loaded.set(result);
      setNote("Saved.");
    } else {
      setProblem(requestOutcome(result).problem ?? "OnCue couldn't save that. Try again.");
    }
  };

  return (
    <SettingsPage
      title="Spending limit"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={loaded.reload}
    >
      {loaded.result !== null && saved === null ? (
        <Problem>OnCue couldn't read this setting. Pull down to try again.</Problem>
      ) : null}
      {saved === null ? null : (
        <>
          <GroupLabel>Model spend per session</GroupLabel>
          <Group testID="spending-form">
            <Field
              label="Warn at ($)"
              value={warn}
              onChangeText={setWarn}
              editable={!busy}
              testID="spending-warn"
            />
            <Field
              label="Pause at ($)"
              value={pause}
              onChangeText={setPause}
              editable={!busy}
              testID="spending-pause"
            />
          </Group>
          <GroupFoot>
            {`Past the warning the session says so once. At the pause the run stops and its sandbox stops, and a card offers ${dollars(100)} more, or to stop. Modal's compute is billed to your Modal account and is not counted. A change applies from each session's next run.`}
          </GroupFoot>
          <Problem>{problem}</Problem>
          {note === null ? null : <Note tone="positive">{note}</Note>}
          <View style={styles.actions}>
            <Button
              label="Save"
              size="sm"
              disabled={busy}
              onPress={() => void save()}
              testID="spending-save"
            />
          </View>
        </>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({ actions: { alignItems: "flex-end", paddingHorizontal: 16 } });
