/**
 * Settings, Notifications (record 17): when OnCue tells the person, per
 * channel. This phone gets no notifications of its own yet (native push is
 * not built), so the switches here set the workspace's browser channel and,
 * where one is set, its webhook. A notification carries a session's title
 * and nothing from the conversation.
 */
import type { ChannelPreferences, NotificationPreferences } from "@oncue/client";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { requestOutcome } from "../../actions/use-request";
import { readNotifications, saveNotificationPreferences } from "../../api/settings";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { RADIUS, SPACE } from "../../theme/tokens";
import { OnCueMark } from "../../ui/BrandMark";
import { Icon } from "../../ui/Icon";
import { StatusMark } from "../../ui/StatusMark";
import { Text } from "../../ui/Text";
import { Toggle } from "../../ui/Toggle";
import { Group, GroupFoot, GroupLabel, Problem, Row, SettingsPage, useLoaded } from "./parts";

function Example() {
  const { colors, shadows } = useTheme();
  return (
    <View
      style={[styles.banner, { backgroundColor: colors.grouped, boxShadow: shadows.bar }]}
      accessible
      accessibilityLabel="An example notification: Needs you, with the session's title"
    >
      <OnCueMark size={38} />
      <View style={styles.grow}>
        <View style={styles.head}>
          <Text variant="sub" tone="muted" style={styles.grow}>
            OnCue
          </Text>
          <Text variant="sub" tone="muted">
            now
          </Text>
        </View>
        <Text variant="callout" strong>
          Needs you
        </Text>
        <Text variant="callout">Add a retry helper with a budget</Text>
      </View>
    </View>
  );
}

export function NotificationsScreen() {
  const { api } = useServices();
  const loaded = useLoaded(() => readNotifications(api));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const settings = loaded.result?.kind === "read" ? loaded.result.settings : null;

  const change = async (
    channel: keyof NotificationPreferences,
    key: keyof ChannelPreferences,
    value: boolean,
  ) => {
    if (settings === null || busy) {
      return;
    }
    const next: NotificationPreferences = {
      ...settings.preferences,
      [channel]: { ...settings.preferences[channel], [key]: value },
    };
    setBusy(true);
    setProblem(null);
    const result = await saveNotificationPreferences(api, next);
    setBusy(false);
    if (result.kind === "read") {
      loaded.set(result);
    } else {
      setProblem(requestOutcome(result).problem ?? "OnCue couldn't save that. Try again.");
    }
  };

  const switches = (channel: keyof NotificationPreferences, where: string) =>
    settings === null ? null : (
      <Group testID={`notify-${channel}`}>
        <Row
          lead={<StatusMark kind="needs_you" />}
          label="A session needs me"
          trailing={
            <Toggle
              label={`${where}: when a session needs me`}
              value={settings.preferences[channel].needsYou}
              disabled={busy}
              onChange={(value) => void change(channel, "needsYou", value)}
            />
          }
        />
        <Row
          lead={<StatusMark kind="new" />}
          label="A run finishes"
          trailing={
            <Toggle
              label={`${where}: when a run finishes`}
              value={settings.preferences[channel].finished}
              disabled={busy}
              onChange={(value) => void change(channel, "finished", value)}
            />
          }
        />
      </Group>
    );

  return (
    <SettingsPage
      title="Notifications"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={loaded.reload}
    >
      <Example />
      <Text variant="sub" tone="muted" style={styles.under}>
        A notification names the session and nothing from the conversation.
      </Text>
      {loaded.result !== null && settings === null ? (
        <Problem>OnCue couldn't read these settings. Pull down to try again.</Problem>
      ) : null}
      {settings === null ? null : (
        <>
          <GroupLabel>In your browsers</GroupLabel>
          {switches("push", "Browsers")}
          <GroupFoot>
            {settings.push.devices.length === 0
              ? "No browser is turned on yet. This phone gets none of its own yet."
              : `${settings.push.devices.length === 1 ? "1 browser" : `${settings.push.devices.length} browsers`}. This phone gets none of its own yet.`}
          </GroupFoot>
          <Problem>{problem}</Problem>
          <GroupLabel>Webhook</GroupLabel>
          {settings.webhook === null ? (
            <Group>
              <Row
                lead={<Icon name="globe" size="sm" />}
                label="Webhook"
                value="Set in the browser"
              />
            </Group>
          ) : (
            <>
              {switches("webhook", "Webhook")}
              <GroupFoot>{`Sent to ${settings.webhook.host}.`}</GroupFoot>
            </>
          )}
        </>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  banner: {
    marginHorizontal: SPACE.lg,
    marginTop: SPACE.md,
    borderRadius: RADIUS.bubble + 2,
    paddingVertical: SPACE.md,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: SPACE.md,
  },
  grow: { flex: 1, minWidth: 0 },
  head: { flexDirection: "row", alignItems: "center", gap: 6 },
  under: { paddingTop: 10, paddingHorizontal: 32 },
});
