/**
 * Settings, Model providers (record 06): one card per provider, with its key's
 * state and what can be done with it. A key is typed into a secure field,
 * which is cleared as the request leaves; the Worker checks it with the
 * provider, seals it, and never sends it back, so the page shows a key's
 * state and never the key.
 */
import {
  catalogProviders,
  lastWorked,
  type ModelConnectionRow,
  type ModelProvider,
  PROVIDER_BRAND_MARK,
  PROVIDER_LABEL,
} from "@oncue/client";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { requestOutcome } from "../../actions/use-request";
import {
  addModelConnection,
  checkModelKey,
  listModelConnections,
  removeModelKey,
  replaceModelKey,
} from "../../api/keys";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { RADIUS, SPACE } from "../../theme/tokens";
import { BrandMark } from "../../ui/BrandMark";
import { Button } from "../../ui/Button";
import { Text } from "../../ui/Text";
import { alertConfirm, type Confirm } from "../home/row-actions";
import { Field, GroupFoot, Note, Problem, SettingsPage, StatusLine, useLoaded } from "./parts";

/** A key's state in a few words, and how it is coloured. */
export function keyStatus(
  row: ModelConnectionRow,
  now?: number,
): { readonly tone: "positive" | "danger" | "attention"; readonly words: string } {
  switch (row.status) {
    case "active":
      return {
        tone: "positive",
        words:
          row.lastValidatedAt === null
            ? "Working"
            : `Working · checked ${lastWorked(Date.parse(row.lastValidatedAt), now)}`,
      };
    case "invalid":
      return { tone: "danger", words: "Key rejected" };
    case "expired":
      return { tone: "danger", words: "Key expired" };
    case "attention_required":
      return { tone: "attention", words: "Needs attention" };
    case "revoked":
      return { tone: "danger", words: "Removed" };
  }
}

type Editing = { readonly provider: ModelProvider; readonly connectionId: string | null };

function ProviderCard(props: {
  readonly provider: ModelProvider;
  readonly row: ModelConnectionRow | null;
  readonly editing: boolean;
  readonly busy: boolean;
  readonly problem: string | null;
  readonly note: string | null;
  readonly onEdit: () => void;
  readonly onCancel: () => void;
  readonly onSave: (key: string) => void;
  readonly onCheck: () => void;
  readonly onRemove: () => void;
}) {
  const { colors } = useTheme();
  const [key, setKey] = useState("");
  const name = PROVIDER_LABEL[props.provider];
  const { row } = props;
  const status = row === null ? null : keyStatus(row);
  const save = () => {
    // A paste often ends in a line break nobody typed; the field is emptied before the request leaves.
    const sending = key.replace(/[\r\n]+$/, "").trim();
    setKey("");
    props.onSave(sending);
  };
  return (
    <View
      style={[styles.card, { backgroundColor: colors.grouped }]}
      testID={`provider-${props.provider}`}
    >
      <View style={styles.top}>
        <BrandMark id={PROVIDER_BRAND_MARK[props.provider]} tile="lg" />
        <View style={styles.grow}>
          <Text variant="row" strong>
            {name}
          </Text>
          {status === null ? (
            <Text variant="sub" tone="muted">
              Not connected
            </Text>
          ) : (
            <StatusLine tone={status.tone}>{status.words}</StatusLine>
          )}
        </View>
      </View>
      {row !== null && row.status !== "active" && row.activeSessions > 0 ? (
        <Text variant="sub" tone="muted">
          {row.activeSessions === 1
            ? "1 session is paused until this key works."
            : `${row.activeSessions} sessions are paused until this key works.`}
        </Text>
      ) : null}
      {props.editing ? (
        <View style={styles.form}>
          <View style={styles.flush}>
            <Field
              label={row === null ? `${name} API key` : `New ${name} API key`}
              value={key}
              onChangeText={setKey}
              secret
              mono
              placeholder="Paste the key"
              testID={`key-field-${props.provider}`}
            />
          </View>
          <View style={styles.acts}>
            <View style={styles.grow}>
              <Button label="Cancel" variant="quiet" size="sm" full onPress={props.onCancel} />
            </View>
            <View style={styles.grow}>
              <Button
                label={props.busy ? "Checking…" : "Save key"}
                size="sm"
                full
                disabled={props.busy || key.trim().length === 0}
                onPress={save}
              />
            </View>
          </View>
        </View>
      ) : (
        <View style={styles.acts}>
          {row === null ? (
            <View style={styles.grow}>
              <Button label="Add key" size="sm" full disabled={props.busy} onPress={props.onEdit} />
            </View>
          ) : (
            <>
              <View style={styles.grow}>
                <Button
                  label="Remove"
                  variant="quiet"
                  size="sm"
                  full
                  disabled={props.busy}
                  onPress={props.onRemove}
                />
              </View>
              {row.status === "active" ? (
                <View style={styles.grow}>
                  <Button
                    label="Check"
                    icon="refresh"
                    variant="quiet"
                    size="sm"
                    full
                    disabled={props.busy}
                    onPress={props.onCheck}
                  />
                </View>
              ) : null}
              <View style={styles.grow}>
                <Button
                  label={row.status === "active" ? "Replace" : "Replace key"}
                  variant={row.status === "active" ? "quiet" : "primary"}
                  size="sm"
                  full
                  disabled={props.busy}
                  onPress={props.onEdit}
                />
              </View>
            </>
          )}
        </View>
      )}
      {props.problem === null && props.note === null ? null : (
        <View style={styles.notes}>
          <Problem>{props.problem}</Problem>
          {props.note === null ? null : <Note tone="positive">{props.note}</Note>}
        </View>
      )}
    </View>
  );
}

export function ProvidersScreen(props: { readonly confirm?: Confirm }) {
  const { api } = useServices();
  const confirm = props.confirm ?? alertConfirm;
  const list = useLoaded(() => listModelConnections(api));
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState<ModelProvider | null>(null);
  const [problems, setProblems] = useState<Partial<Record<ModelProvider, string>>>({});
  const [notes, setNotes] = useState<Partial<Record<ModelProvider, string>>>({});
  const rows = list.result?.kind === "listed" ? list.result.connections : null;
  // A card for each provider the Worker can take a key for; an older Worker lists fewer.
  const providers = list.result?.kind === "listed" ? catalogProviders(list.result.catalog) : [];

  const say = (provider: ModelProvider, problem: string | null, note: string | null = null) => {
    setProblems((current) => ({ ...current, [provider]: problem ?? undefined }));
    setNotes((current) => ({ ...current, [provider]: note ?? undefined }));
  };

  /** One request per provider at a time; nothing is retried by itself. */
  const act = async (provider: ModelProvider, work: () => Promise<void>) => {
    if (busy !== null) {
      return;
    }
    setBusy(provider);
    say(provider, null);
    try {
      await work();
    } finally {
      setBusy(null);
    }
  };

  const save = (provider: ModelProvider, connectionId: string | null, key: string) =>
    act(provider, async () => {
      const result =
        connectionId === null
          ? await addModelConnection(api, provider, key)
          : await replaceModelKey(api, connectionId, key);
      const outcome = requestOutcome(result);
      if (outcome.status === "sent") {
        setEditing(null);
        say(provider, null, connectionId === null ? "Key added." : "Key replaced.");
        list.reload();
      } else {
        say(provider, outcome.problem);
      }
    });

  const check = (provider: ModelProvider, connectionId: string) =>
    act(provider, async () => {
      const result = await checkModelKey(api, connectionId);
      if (result.kind === "checked") {
        say(
          provider,
          result.check === "rejected" ? "The provider rejected this key." : null,
          result.check === "accepted"
            ? "The key works."
            : result.check === "unreachable"
              ? "OnCue couldn't reach the provider to check it. Try again in a moment."
              : null,
        );
        list.reload();
      } else {
        say(provider, requestOutcome(result).problem);
        list.reload();
      }
    });

  const remove = async (provider: ModelProvider, connectionId: string) => {
    const yes = await confirm({
      title: `Remove the ${PROVIDER_LABEL[provider]} key?`,
      message:
        "OnCue forgets it. Sessions on this key can't reach the model until you add a key again.",
      cancel: "Keep it",
      confirm: "Remove",
      destructive: true,
    });
    if (!yes) {
      return;
    }
    await act(provider, async () => {
      const result = await removeModelKey(api, connectionId);
      const outcome = requestOutcome(result);
      say(provider, outcome.status === "sent" ? null : outcome.problem);
      list.reload();
    });
  };

  return (
    <SettingsPage
      title="Model providers"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={list.reload}
    >
      <View style={styles.list}>
        {list.result !== null && rows === null ? (
          <Problem>OnCue couldn't read your keys. Pull down to try again.</Problem>
        ) : null}
        {rows === null
          ? null
          : providers.map((provider) => {
              // The newest key that is not removed; a removed one leaves room for a new key.
              const row =
                rows.find(
                  (candidate) => candidate.provider === provider && candidate.status !== "revoked",
                ) ?? null;
              const open = editing?.provider === provider;
              return (
                <ProviderCard
                  key={provider}
                  provider={provider}
                  row={row}
                  editing={open}
                  busy={busy === provider}
                  problem={problems[provider] ?? null}
                  note={notes[provider] ?? null}
                  onEdit={() => {
                    say(provider, null);
                    setEditing({ provider, connectionId: row?.connectionId ?? null });
                  }}
                  onCancel={() => setEditing(null)}
                  onSave={(key) =>
                    void save(provider, open ? (editing?.connectionId ?? null) : null, key)
                  }
                  onCheck={() => row !== null && void check(provider, row.connectionId)}
                  onRemove={() => row !== null && void remove(provider, row.connectionId)}
                />
              );
            })}
      </View>
      <GroupFoot>Keys stay on the server. The phone never sees them.</GroupFoot>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  list: { gap: 14, paddingTop: SPACE.md },
  card: { marginHorizontal: SPACE.lg, borderRadius: RADIUS.card + 2, padding: SPACE.lg, gap: 14 },
  top: { flexDirection: "row", alignItems: "center", gap: SPACE.md },
  grow: { flex: 1, minWidth: 0 },
  acts: { flexDirection: "row", gap: SPACE.sm },
  form: { gap: SPACE.sm },
  // The group's own padding is the card's here.
  flush: { marginHorizontal: -SPACE.lg },
  // The problem line's own inset is the page's; inside a card the card's padding is enough.
  notes: { marginHorizontal: -32, marginTop: -SPACE.sm },
});
