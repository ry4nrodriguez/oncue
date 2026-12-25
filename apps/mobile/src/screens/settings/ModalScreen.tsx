/**
 * Settings, Modal (record 02): the workspace's own Modal account, where its
 * sandboxes run and bill. The token pair is typed here and sent once; the
 * Worker tests it with Modal, seals it, and never sends the secret back, so
 * this page shows the account's name and state and never the token. Both
 * fields are emptied as the request leaves.
 */
import type { ModalConnectionRow } from "@oncue/client";
import { useState } from "react";
import { Linking, StyleSheet, View } from "react-native";
import { requestOutcome } from "../../actions/use-request";
import { disconnectModal, readModalConnection, saveModalConnection } from "../../api/keys";
import { useServices } from "../../services";
import { SPACE } from "../../theme/tokens";
import { BrandMark } from "../../ui/BrandMark";
import { Button } from "../../ui/Button";
import { alertConfirm, type Confirm } from "../home/row-actions";
import {
  Field,
  Group,
  GroupFoot,
  GroupLabel,
  Note,
  Problem,
  Row,
  SettingsPage,
  StatusLine,
  useLoaded,
} from "./parts";

/** Where a person makes the token pair. */
export const MODAL_TOKEN_URL = "https://modal.com/settings/tokens";

function Connection(props: { readonly connection: ModalConnectionRow }) {
  const { connection } = props;
  return (
    <Row
      lead={<BrandMark id="modal" tile="md" label="Modal" />}
      label={connection.workspaceName}
      detail={
        connection.environmentName === null ? null : `Environment ${connection.environmentName}`
      }
      trailing={
        <StatusLine tone={connection.status === "active" ? "positive" : "danger"}>
          {connection.status === "active" ? "Connected" : "Not working"}
        </StatusLine>
      }
      testID="modal-connection"
    />
  );
}

export function ModalScreen(props: { readonly confirm?: Confirm }) {
  const { api } = useServices();
  const loaded = useLoaded(() => readModalConnection(api));
  const [tokenId, setTokenId] = useState("");
  const [tokenSecret, setTokenSecret] = useState("");
  const [environment, setEnvironment] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const connection = loaded.result?.kind === "read" ? loaded.result.connection : null;

  const save = async () => {
    const sending = {
      tokenId: tokenId.trim(),
      tokenSecret: tokenSecret.trim(),
      environmentName: environment.trim().length === 0 ? null : environment.trim(),
    };
    // Emptied before the request leaves, whatever comes back.
    setTokenId("");
    setTokenSecret("");
    setBusy(true);
    setProblem(null);
    setNote(null);
    const result = await saveModalConnection(api, sending);
    setBusy(false);
    const outcome = requestOutcome(result);
    if (outcome.status === "sent") {
      setEnvironment("");
      setNote("Modal is connected.");
      loaded.reload();
    } else {
      setProblem(outcome.problem);
    }
  };

  const disconnect = async () => {
    const yes = await (props.confirm ?? alertConfirm)({
      title: "Disconnect Modal?",
      message: "OnCue forgets the token. No new sandbox can start until you connect Modal again.",
      cancel: "Keep it",
      confirm: "Disconnect",
      destructive: true,
    });
    if (!yes) {
      return;
    }
    setBusy(true);
    setProblem(null);
    setNote(null);
    const result = await disconnectModal(api);
    setBusy(false);
    if (result.kind !== "disconnected" && result.kind !== "not_found") {
      setProblem(requestOutcome(result).problem);
    }
    loaded.reload();
  };

  return (
    <SettingsPage
      title="Modal"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={loaded.reload}
    >
      {loaded.result !== null && loaded.result.kind !== "read" ? (
        <Problem>OnCue couldn't read the Modal connection. Pull down to try again.</Problem>
      ) : null}
      {connection === null ? null : (
        <>
          <GroupLabel>Connected account</GroupLabel>
          <Group>
            <Connection connection={connection} />
          </Group>
        </>
      )}
      <GroupLabel>{connection === null ? "Connect Modal" : "Use a new token"}</GroupLabel>
      <Group testID="modal-form">
        <Field
          label="Token ID"
          value={tokenId}
          onChangeText={setTokenId}
          mono
          placeholder="ak-…"
          testID="modal-token-id"
        />
        <Field
          label="Token secret"
          value={tokenSecret}
          onChangeText={setTokenSecret}
          secret
          mono
          placeholder="as-…"
          testID="modal-token-secret"
        />
        <Field
          label="Environment (optional)"
          value={environment}
          onChangeText={setEnvironment}
          placeholder="main"
          testID="modal-environment"
        />
      </Group>
      <Problem>{problem}</Problem>
      {note === null ? null : <Note tone="positive">{note}</Note>}
      <View style={styles.actions}>
        <Button
          label={busy ? "Checking with Modal…" : connection === null ? "Connect" : "Replace token"}
          size="sm"
          disabled={busy || tokenId.trim().length === 0 || tokenSecret.trim().length === 0}
          onPress={() => void save()}
        />
        <Button
          label="Make a token"
          icon="external"
          variant="link"
          onPress={() => void Linking.openURL(MODAL_TOKEN_URL)}
        />
      </View>
      <GroupFoot>
        Sandboxes run and bill in your Modal account. A personal token can do anything in its
        workspace, so a workspace just for OnCue is safest.
      </GroupFoot>
      {connection === null ? null : (
        <View style={styles.disconnect}>
          <Button
            label="Disconnect Modal"
            variant="danger"
            full
            disabled={busy}
            onPress={() => void disconnect()}
          />
        </View>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACE.lg,
    paddingHorizontal: 32,
    paddingTop: SPACE.md,
  },
  disconnect: { paddingTop: 28, paddingHorizontal: SPACE.lg },
});
