/**
 * Settings, Repositories (records 07 and 08): GitHub's connection, with a way
 * to the GitHub App's page in the system browser to add or remove
 * repositories, and each repository OnCue has with its network preset. A
 * repository opens its own page: the preset and its development secrets.
 */
import type { EgressPreset } from "@oncue/protocol";
import { useRouter } from "expo-router";
import { Linking, StyleSheet, View } from "react-native";
import { requestOutcome } from "../../actions/use-request";
import { listRepositories, requestInstallUrl } from "../../api/repositories";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { Button } from "../../ui/Button";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { alertTell, type Tell } from "../home/row-actions";
import { Group, GroupFoot, GroupLabel, Problem, Row, SettingsPage, useLoaded } from "./parts";

export const PRESET_LABELS: Readonly<Record<EgressPreset, string>> = {
  all_public_https: "Public HTTPS",
  package_managers: "Registries only",
  none: "No network",
};

export function RepositoriesScreen(props: { readonly tell?: Tell }) {
  const { api } = useServices();
  const router = useRouter();
  const { colors } = useTheme();
  const tell = props.tell ?? alertTell;
  const list = useLoaded(() => listRepositories(api));
  const repositories =
    list.result?.kind === "listed"
      ? list.result.repositories.filter((repository) => repository.removedAt === null)
      : null;

  const manage = () => {
    // GitHub returns to the deployment's own page, not the app; this page reads again on return.
    void requestInstallUrl(api).then((result) => {
      if (result.kind === "minted") {
        void Linking.openURL(result.installUrl);
      } else {
        tell("Couldn't open GitHub", requestOutcome(result).problem ?? "Try again.");
      }
    });
  };

  return (
    <SettingsPage
      title="Repositories"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={list.reload}
    >
      <GroupLabel>GitHub</GroupLabel>
      <Group>
        <Row
          lead={<View style={[styles.dot, { backgroundColor: colors.positiveStrong }]} />}
          label={repositories === null || repositories.length > 0 ? "Connected" : "No repositories"}
          trailing={<Button label="Manage" icon="external" variant="link" onPress={manage} />}
        />
      </Group>

      {list.result !== null && repositories === null ? (
        <Problem>OnCue couldn't read your repositories. Pull down to try again.</Problem>
      ) : null}
      {repositories === null || repositories.length === 0 ? null : (
        <>
          <GroupLabel>
            {repositories.length === 1 ? "1 repository" : `${repositories.length} repositories`}
          </GroupLabel>
          <Group testID="repository-list">
            {repositories.map((repository) => (
              <Row
                key={repository.repositoryConnectionId}
                lead={<Icon name="folder" size="sm" color={colors.muted} />}
                label={repository.fullName}
                trailing={
                  <View style={styles.chip}>
                    <Icon name="globe" size="xs" color={colors.muted} />
                    <Text variant="caption" tone="muted">
                      {PRESET_LABELS[repository.egress.preset]}
                    </Text>
                  </View>
                }
                onPress={() =>
                  router.push({
                    pathname: "/settings/repositories/[repo]",
                    params: { repo: repository.repositoryConnectionId },
                  })
                }
                testID={`repository-${repository.fullName}`}
              />
            ))}
          </Group>
        </>
      )}
      <GroupFoot>
        Secret values are write-only: once saved, no one can read them back here.
      </GroupFoot>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  dot: { width: 8, height: 8, borderRadius: 4 },
  chip: { flexDirection: "row", alignItems: "center", gap: 4 },
});
