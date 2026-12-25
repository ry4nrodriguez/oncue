/**
 * One repository's settings (records 08 and 09): its network preset, which
 * each session's next sandbox uses, and its development secrets. A secret's
 * value is typed into a secure field that is emptied as the request leaves;
 * the Worker never answers with a value, so a saved secret can be replaced
 * or removed here but never read.
 */
import type { RepositoryRow, SecretSummary } from "@oncue/client";
import {
  type EgressHostProblem,
  type EgressPreset,
  PACKAGE_REGISTRY_HOSTS,
  parseEgressHosts,
} from "@oncue/protocol";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { requestOutcome } from "../../actions/use-request";
import {
  deleteSecret,
  listRepositories,
  listSecrets,
  saveRepositoryEgress,
  saveSecret,
} from "../../api/repositories";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { MONO, SPACE } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { IconButton } from "../../ui/IconButton";
import { Text } from "../../ui/Text";
import { alertConfirm, type Confirm } from "../home/row-actions";
import {
  ChoiceRow,
  Field,
  Group,
  GroupFoot,
  GroupLabel,
  Note,
  Problem,
  Row,
  SettingsPage,
  useLoaded,
} from "./parts";

const PRESETS: readonly {
  readonly preset: EgressPreset;
  readonly label: string;
  readonly detail: string;
}[] = [
  {
    preset: "all_public_https",
    label: "All public HTTPS",
    detail:
      "Any public site over HTTPS. Plain HTTP, other ports, and private addresses stay blocked.",
  },
  {
    preset: "package_managers",
    label: "Package managers and listed hosts",
    detail: "OnCue, GitHub, the common package registries, and the hosts you list.",
  },
  {
    preset: "none",
    label: "None",
    detail: "Only OnCue and GitHub. Installs and web lookups will fail.",
  },
];

const HOST_PROBLEMS: Readonly<Record<EgressHostProblem, string>> = {
  empty: "is empty",
  scheme: "is not a host name: leave out the scheme",
  path: "is not a host name: leave out the path",
  port: "is not a host name: leave out the port, which is always 443",
  ip_address: "is an address: only host names can be allowed",
  wildcard_only: "allows everything: choose All public HTTPS instead",
  not_ascii: "is not plain ASCII: use its xn-- form",
  too_long: "is too long for a host name",
  not_a_host: "is not a host name",
};

/** The Worker's reasons a secret is refused, in words. */
export const SECRET_REFUSALS: Readonly<Record<string, string>> = {
  name_malformed:
    "A name is capital letters, digits, and underscores, starts with a letter, and is at most 64 characters.",
  name_reserved: "That name is reserved: it would change how the sandbox itself runs.",
  name_platform_credential:
    "That is a platform credential. OnCue supplies model and GitHub access itself and never puts those keys in a sandbox.",
  value_too_short:
    "A value needs at least 8 characters, so it can be redacted if it shows up in output.",
  value_too_long: "That value is too large.",
  value_control_character: "A value cannot contain a line break.",
  value_missing: "Enter a value.",
};

function NetworkSection(props: {
  readonly repository: RepositoryRow;
  readonly onSaved: () => void;
}) {
  const { api } = useServices();
  const { repository } = props;
  const [preset, setPreset] = useState<EgressPreset>(repository.egress.preset);
  const [hosts, setHosts] = useState(repository.egress.extraHosts.join("\n"));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    setPreset(repository.egress.preset);
    setHosts(repository.egress.extraHosts.join("\n"));
  }, [repository]);
  const changed =
    preset !== repository.egress.preset ||
    hosts.trim() !== repository.egress.extraHosts.join("\n").trim();

  const save = async () => {
    setSaved(false);
    // The listed hosts are kept under every preset, so a change of preset and back loses none.
    const parsed = parseEgressHosts(hosts.split("\n"));
    if (parsed.kind === "invalid") {
      setProblem(`"${parsed.entry}" ${HOST_PROBLEMS[parsed.problem]}.`);
      return;
    }
    if (parsed.kind !== "ok") {
      setProblem("That is more hosts than a sandbox can allow. List fewer.");
      return;
    }
    setBusy(true);
    setProblem(null);
    const result = await saveRepositoryEgress(
      api,
      repository.repositoryConnectionId,
      preset,
      parsed.hosts,
    );
    setBusy(false);
    const outcome = requestOutcome(result);
    if (outcome.status === "sent") {
      setSaved(true);
      props.onSaved();
    } else {
      setProblem(outcome.problem);
    }
  };

  return (
    <>
      <GroupLabel>Network</GroupLabel>
      <Group testID="network-presets">
        {PRESETS.map((choice) => (
          <ChoiceRow
            key={choice.preset}
            label={choice.label}
            detail={choice.detail}
            chosen={preset === choice.preset}
            disabled={busy}
            onPress={() => {
              setSaved(false);
              setPreset(choice.preset);
            }}
            testID={`preset-${choice.preset}`}
          />
        ))}
        <Field
          label={
            preset === "package_managers"
              ? `Also allow (one host a line; ${PACKAGE_REGISTRY_HOSTS.length} registries are already in)`
              : "Listed hosts (used only by Package managers and listed hosts)"
          }
          value={hosts}
          onChangeText={(next) => {
            setSaved(false);
            setHosts(next);
          }}
          editable={preset === "package_managers"}
          multiline
          mono
          placeholder="api.example.com"
          testID="extra-hosts"
        />
      </Group>
      <GroupFoot>Each session uses this from its next sandbox start.</GroupFoot>
      <Problem>{problem}</Problem>
      {saved ? <Note tone="positive">Saved.</Note> : null}
      {changed ? (
        <View style={styles.action}>
          <Button
            label={busy ? "Saving…" : "Save network"}
            size="sm"
            disabled={busy}
            onPress={() => void save()}
          />
        </View>
      ) : null}
    </>
  );
}

function SecretsSection(props: {
  readonly repositoryConnectionId: string;
  readonly confirm: Confirm;
}) {
  const { api } = useServices();
  const { colors } = useTheme();
  const list = useLoaded(() => listSecrets(api, props.repositoryConnectionId));
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const secrets: readonly SecretSummary[] | null =
    list.result?.kind === "listed" ? list.result.secrets : null;

  const save = async () => {
    // A paste often ends in a line break nobody typed. The value leaves this
    // screen in the request and nowhere else: the field is emptied first.
    const sending = value.replace(/[\r\n]+$/, "");
    const savingAs = name.trim();
    setValue("");
    setBusy(true);
    setProblem(null);
    setNote(null);
    const result = await saveSecret(api, props.repositoryConnectionId, savingAs, sending);
    setBusy(false);
    if (result.kind === "saved") {
      setName("");
      setNote(`${result.secret.name} saved.`);
      list.reload();
      return;
    }
    setProblem(
      result.kind === "invalid"
        ? (SECRET_REFUSALS[result.reason] ?? "That could not be saved.")
        : (requestOutcome(result).problem ?? "That could not be saved. Try again."),
    );
  };

  const remove = async (secretName: string) => {
    const yes = await props.confirm({
      title: `Remove ${secretName}?`,
      message: "New sandboxes won't have it. A session that asks for it will ask again.",
      cancel: "Keep it",
      confirm: "Remove",
      destructive: true,
    });
    if (!yes) {
      return;
    }
    setBusy(true);
    setProblem(null);
    setNote(null);
    const result = await deleteSecret(api, props.repositoryConnectionId, secretName);
    setBusy(false);
    if (result.kind !== "deleted" && result.kind !== "not_found") {
      setProblem(requestOutcome(result).problem);
    }
    list.reload();
  };

  return (
    <>
      <GroupLabel>Development secrets</GroupLabel>
      {secrets !== null && secrets.length > 0 ? (
        <Group testID="secret-list">
          {secrets.map((secret) => (
            <Row
              key={secret.secretId}
              lead={<Icon name="key" size="sm" color={colors.muted} />}
              label={secret.name}
              detail={secret.status === "unreadable" ? "Can't be read: save it again" : null}
              trailing={
                <IconButton
                  label={`Remove ${secret.name}`}
                  icon="trash"
                  {...(busy ? {} : { onPress: () => void remove(secret.name) })}
                />
              }
            />
          ))}
        </Group>
      ) : null}
      {list.result !== null && secrets === null ? (
        <Problem>OnCue couldn't read the saved secrets. Pull down to try again.</Problem>
      ) : null}
      <View style={secrets !== null && secrets.length > 0 ? styles.gap : null}>
        <Group testID="secret-form">
          <Field
            label="Name"
            value={name}
            onChangeText={(next) => setName(next.toUpperCase())}
            autoCapitalize="characters"
            mono
            placeholder="STRIPE_TEST_KEY"
            testID="secret-name"
          />
          <Field
            label="Value"
            value={value}
            onChangeText={setValue}
            secret
            mono
            placeholder="Never shown again"
            testID="secret-value"
          />
        </Group>
      </View>
      <Problem>{problem}</Problem>
      {note === null ? null : <Note tone="positive">{note}</Note>}
      <View style={styles.action}>
        <Button
          label={busy ? "Saving…" : "Save secret"}
          size="sm"
          disabled={busy || name.trim().length === 0 || value.length === 0}
          onPress={() => void save()}
        />
      </View>
      <GroupFoot>
        Development and test values only: a session's code and the model can read a secret it is
        given. A saved value is never shown again.
      </GroupFoot>
    </>
  );
}

export function RepositoryScreen(props: {
  readonly repositoryConnectionId: string;
  readonly confirm?: Confirm;
}) {
  const { api } = useServices();
  const list = useLoaded(() => listRepositories(api));
  const repository =
    list.result?.kind === "listed"
      ? (list.result.repositories.find(
          (row) => row.repositoryConnectionId === props.repositoryConnectionId,
        ) ?? null)
      : null;
  return (
    <SettingsPage
      title={repository?.fullName.split("/").pop() ?? "Repository"}
      backLabel="Back to repositories"
    >
      {repository === null ? null : (
        <Text variant="sub" tone="muted" style={styles.full}>
          {repository.fullName}
        </Text>
      )}
      {list.result !== null && repository === null ? (
        <Problem>
          {list.result.kind === "listed"
            ? "OnCue no longer has this repository."
            : "OnCue couldn't read this repository. Go back and try again."}
        </Problem>
      ) : null}
      {repository === null ? null : (
        <>
          <NetworkSection repository={repository} onSaved={list.reload} />
          <SecretsSection
            repositoryConnectionId={repository.repositoryConnectionId}
            confirm={props.confirm ?? alertConfirm}
          />
        </>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  full: { paddingHorizontal: 24, fontFamily: MONO },
  action: { flexDirection: "row", paddingHorizontal: 32, paddingTop: SPACE.md },
  gap: { paddingTop: SPACE.md },
});
