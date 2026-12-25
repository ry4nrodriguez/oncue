/**
 * Settings, Harnesses: each coding agent the sandbox image installs, with
 * whether it can run now. Read from `GET /api/me`'s enabled harnesses and the
 * workspace's active keys, as the web's page reads them. A harness that needs
 * a key leads to Model providers.
 */
import type { ModelProvider } from "@oncue/client";
import { useRouter } from "expo-router";
import { listModelConnections } from "../../api/keys";
import { readMe } from "../../api/routes";
import { useServices } from "../../services";
import { BrandMark } from "../../ui/BrandMark";
import { Text } from "../../ui/Text";
import { type HarnessOption, harnessOptions, keysLine } from "./harness-state";
import { Group, GroupFoot, Problem, Row, SettingsPage, useLoaded } from "./parts";

export async function readHarnesses(
  api: Parameters<typeof readMe>[0],
): Promise<readonly HarnessOption[] | null> {
  const [me, keys] = await Promise.all([readMe(api), listModelConnections(api)]);
  if (me.kind !== "allowed" || keys.kind !== "listed") {
    return null;
  }
  const connected = new Set<ModelProvider>(
    keys.connections.filter((row) => row.status === "active").map((row) => row.provider),
  );
  return harnessOptions(me.setup.kind === "ready" ? me.setup.runtimes : undefined, connected);
}

export function HarnessesScreen() {
  const { api } = useServices();
  const router = useRouter();
  const harnesses = useLoaded(() => readHarnesses(api));
  return (
    <SettingsPage
      title="Harnesses"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={harnesses.reload}
    >
      {harnesses.loading || harnesses.result !== null ? null : (
        <Problem>OnCue couldn't read this. Pull down to try again.</Problem>
      )}
      {harnesses.result === null ? null : (
        <Group testID="harness-list">
          {harnesses.result.map((harness) => (
            <Row
              key={harness.id}
              lead={<BrandMark id={harness.id} tile="md" />}
              label={harness.name}
              detail={keysLine(harness.providers)}
              trailing={
                <Text
                  variant="callout"
                  tone={harness.state === "ready" ? "positive" : "muted"}
                  testID={`harness-state-${harness.id}`}
                >
                  {harness.state === "ready"
                    ? "Ready"
                    : harness.state === "needs_key"
                      ? "Needs a key"
                      : "Not available"}
                </Text>
              }
              {...(harness.state === "needs_key"
                ? { onPress: () => router.push("/settings/providers") }
                : {})}
              testID={`harness-${harness.id}`}
            />
          ))}
        </Group>
      )}
      <GroupFoot>
        The coding agent inside your sandbox. You choose one for each session beside the model.
      </GroupFoot>
    </SettingsPage>
  );
}
