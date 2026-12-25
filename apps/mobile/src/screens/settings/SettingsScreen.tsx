/**
 * Settings: the workspace's setup, each row opening its page with what is in
 * force now beside it, then this phone, then where it is signed in. Every
 * value is read again on each return, so a change on a page shows here.
 * Signing out forgets the cache and the drafts as well as the token.
 */
import { dollars, type ModelConnectionRow, type ModelProvider } from "@oncue/client";
import { useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { listModelConnections, readModalConnection } from "../../api/keys";
import { listRepositories } from "../../api/repositories";
import type { Api } from "../../api/request";
import { readMe } from "../../api/routes";
import { readApprovalSettings, readLimits, readNotifications } from "../../api/settings";
import { listToolConnections } from "../../api/tool-connections";
import { phoneDrafts, signOutAndForget } from "../../auth/sign-out";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { harnessOptions } from "./harness-state";
import { Group, GroupLabel, Logo, Row, SettingsPage, Tile, useLoaded } from "./parts";

export type SettingsSummary = {
  readonly repositories: number | null;
  readonly keys: number | null;
  readonly harnessesReady: number | null;
  readonly permissions: "ask" | "always" | null;
  /** The amount a session's run pauses at, in words. */
  readonly spending: string | null;
  readonly modal: "connected" | "invalid" | "none" | null;
  /** Connections to outside services, counted; null when they could not be read. */
  readonly connections: number | null;
  readonly notifications: string | null;
  readonly release: string | null;
};

function activeProviders(rows: readonly ModelConnectionRow[]): ReadonlySet<ModelProvider> {
  return new Set(rows.filter((row) => row.status === "active").map((row) => row.provider));
}

/** What each row shows, read together; a read that fails leaves its value out. */
export async function readSummary(api: Api): Promise<SettingsSummary> {
  const [repositories, keys, me, approvals, limits, modal, notifications, health, tools] =
    await Promise.all([
      listRepositories(api),
      listModelConnections(api),
      readMe(api),
      readApprovalSettings(api),
      readLimits(api),
      readModalConnection(api),
      readNotifications(api),
      api.request("/api/health"),
      listToolConnections(api),
    ]);
  const runtimes =
    me.kind === "allowed" && me.setup.kind === "ready" ? me.setup.runtimes : undefined;
  const release =
    health.kind === "answered" &&
    typeof health.body === "object" &&
    health.body !== null &&
    typeof (health.body as { release?: unknown }).release === "string"
      ? (health.body as { release: string }).release.slice(0, 7)
      : null;
  let notified: string | null = null;
  if (notifications.kind === "read") {
    const { needsYou, finished } = notifications.settings.preferences.push;
    notified =
      needsYou && finished
        ? "Needs you, finished"
        : needsYou
          ? "Needs you"
          : finished
            ? "Finished"
            : "Off";
  }
  return {
    repositories:
      repositories.kind === "listed"
        ? repositories.repositories.filter((row) => row.removedAt === null).length
        : null,
    keys:
      keys.kind === "listed"
        ? keys.connections.filter((row) => row.status !== "revoked").length
        : null,
    harnessesReady:
      keys.kind === "listed" && me.kind === "allowed"
        ? harnessOptions(runtimes, activeProviders(keys.connections)).filter(
            (option) => option.state === "ready",
          ).length
        : null,
    permissions: approvals.kind === "read" ? approvals.settings.defaultMode : null,
    spending:
      limits.kind === "read" ? `Pauses at ${dollars(limits.limits.spend.pauseCents)}` : null,
    modal:
      modal.kind === "read"
        ? modal.connection === null
          ? "none"
          : modal.connection.status === "active"
            ? "connected"
            : "invalid"
        : null,
    notifications: notified,
    connections: tools.kind === "read" ? tools.connections.length : null,
    release,
  };
}

function count(value: number | null, one: string, many: string): string | null {
  return value === null ? null : `${value} ${value === 1 ? one : many}`;
}

export function SettingsScreen(props: {
  /** Tests pass their own; the phone clears its cache and drafts, then the token. */
  readonly signOut?: () => Promise<void>;
}) {
  const services = useServices();
  const router = useRouter();
  const { colors } = useTheme();
  const summary = useLoaded(() => readSummary(services.api));
  const [leaving, setLeaving] = useState(false);
  const value = summary.result;
  const host = services.config.origin.replace(/^https?:\/\//, "");
  const signOut =
    props.signOut ??
    (() => signOutAndForget({ auth: services.auth, cache: services.cache, drafts: phoneDrafts }));
  return (
    <SettingsPage title="Settings" refreshing={false} onRefresh={summary.reload}>
      <GroupLabel>Workspace</GroupLabel>
      <Group>
        <Row
          lead={<Logo id="github" />}
          label="Repositories"
          value={value?.repositories == null ? null : String(value.repositories)}
          onPress={() => router.push("/settings/repositories")}
        />
        <Row
          lead={<Tile icon="key" color={colors.accent} />}
          label="Model providers"
          value={count(value?.keys ?? null, "key", "keys")}
          onPress={() => router.push("/settings/providers")}
        />
        <Row
          lead={<Tile icon="harness" color="#57534e" />}
          label="Harnesses"
          value={value?.harnessesReady == null ? null : `${value.harnessesReady} ready`}
          onPress={() => router.push("/settings/harnesses")}
        />
        <Row
          lead={<Tile icon="shield" color="#2f6fed" />}
          label="Agent permissions"
          value={
            value?.permissions == null ? null : value.permissions === "ask" ? "Ask" : "Always allow"
          }
          onPress={() => router.push("/settings/permissions")}
        />
        <Row
          lead={<Tile icon="stop" color="#b45309" />}
          label="Spending limit"
          value={value?.spending ?? null}
          onPress={() => router.push("/settings/spending")}
        />
        <Row
          lead={<Tile icon="globe" color="#37352f" />}
          label="Connections"
          value={count(value?.connections ?? null, "connected", "connected")}
          onPress={() => router.push("/settings/connections")}
        />
        <Row
          lead={<Logo id="modal" />}
          label="Modal"
          value={
            value?.modal == null
              ? null
              : value.modal === "connected"
                ? "Connected"
                : value.modal === "invalid"
                  ? "Needs a new token"
                  : "Not connected"
          }
          onPress={() => router.push("/settings/modal")}
        />
        <Row
          lead={<Tile icon="bell" color={colors.danger} />}
          label="Notifications"
          value={value?.notifications ?? null}
          onPress={() => router.push("/settings/notifications")}
        />
        <Row
          lead={<Tile icon="usage" color="#0f766e" />}
          label="Usage"
          onPress={() => router.push("/settings/usage")}
        />
      </Group>

      <GroupLabel>This phone</GroupLabel>
      <Group>
        <Row lead={<Tile icon="appearance" color="#6b6965" />} label="Appearance" value="System" />
      </Group>

      <GroupLabel>About</GroupLabel>
      <Group>
        <Row label="Server" value={host} />
        {value?.release == null ? null : <Row label="Release" value={value.release} />}
      </Group>

      <View style={styles.signOut}>
        <Button
          label="Sign out"
          variant="danger"
          full
          disabled={leaving}
          onPress={() => {
            setLeaving(true);
            void signOut().finally(() => setLeaving(false));
          }}
        />
      </View>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  signOut: { paddingTop: 22, paddingHorizontal: SPACE.lg },
});
