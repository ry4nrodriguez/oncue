/**
 * Settings, Connections: outside services a session can read, Notion first.
 * The list shows each offered service with its connection, or Connect; a
 * connection's own page tests, reconnects, and disconnects it. Sign-in opens
 * the system sheet and comes back to the same page; when the sheet closes
 * without an answer, the page reads the connections again and shows what the
 * Worker says.
 */
import {
  reconnectByText,
  reconnectSoon,
  type StartToolConnectionResult,
  TOOL_CONNECTION_COPY,
  type ToolConnectionProvider,
  type ToolConnectionRow,
} from "@oncue/client";
import * as Linking from "expo-linking";
import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import {
  disconnectToolConnection,
  listToolConnections,
  testToolConnection,
} from "../../api/tool-connections";
import {
  type ConnectionSignInOutcome,
  type OpenSheet,
  RETURN_PATH,
  signInToConnection,
} from "../../auth/connection-sign-in";
import { useServices } from "../../services";
import { SPACE } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { alertConfirm, type Confirm } from "../home/row-actions";
import {
  Group,
  GroupFoot,
  GroupLabel,
  Note,
  Problem,
  Row,
  SettingsPage,
  StatusLine,
  Tile,
  useLoaded,
} from "./parts";

/** The system's sign-in sheet, which hands back the address the vendor's page ended on. */
export const systemSheet: OpenSheet = (url, returnAddress) =>
  WebBrowser.openAuthSessionAsync(url, returnAddress);

/** `oncue://connections/finished` in a built app; Expo Go's own address in development. */
export function phoneReturnAddress(): string {
  return Linking.createURL(RETURN_PATH);
}

export type SignInDeps = {
  readonly openSheet?: OpenSheet;
  readonly returnAddress?: () => string;
};

function startWords(result: StartToolConnectionResult, name: string): string {
  if (result.kind === "started") {
    return TOOL_CONNECTION_COPY.unreachable;
  }
  if (result.kind !== "failed") {
    return result.kind === "denied"
      ? TOOL_CONNECTION_COPY.denied
      : TOOL_CONNECTION_COPY.unreachable;
  }
  switch (result.reason) {
    case "not_offered":
      return TOOL_CONNECTION_COPY.notOffered(name);
    case "not_found":
    case "bad_return":
      return TOOL_CONNECTION_COPY.ended;
    case "vendor_unreachable":
      return TOOL_CONNECTION_COPY.vendorUnreachable(name);
    case "vendor_refused":
      return TOOL_CONNECTION_COPY.vendorRefused(name);
  }
}

/** The words for a sign-in's end: a note when it connected, a problem otherwise, or nothing. */
export function signInWords(
  outcome: ConnectionSignInOutcome,
  name: string,
): { readonly note: string | null; readonly problem: string | null } {
  switch (outcome.kind) {
    case "not_started":
      return { note: null, problem: startWords(outcome.result, name) };
    case "closed":
    case "already_handled":
      return { note: null, problem: null };
    case "declined":
      return { note: null, problem: TOOL_CONNECTION_COPY.declined(name) };
    case "ended":
      return { note: null, problem: TOOL_CONNECTION_COPY.ended };
    case "finished": {
      const result = outcome.result;
      if (result.kind === "connected") {
        return { note: `${name} connected.`, problem: null };
      }
      const problem = {
        ended: TOOL_CONNECTION_COPY.ended,
        refused: TOOL_CONNECTION_COPY.refused(name),
        vendor_unreachable: TOOL_CONNECTION_COPY.vendorUnreachable(name),
        conflict: TOOL_CONNECTION_COPY.conflict(name),
        denied: TOOL_CONNECTION_COPY.denied,
        unreachable: TOOL_CONNECTION_COPY.unreachable,
      }[result.kind];
      return { note: null, problem };
    }
  }
}

function statusOf(row: ToolConnectionRow, name: string, now: Date) {
  if (!row.available) {
    return { tone: "muted" as const, words: "Turned off" };
  }
  if (row.status === "reauth_required") {
    return { tone: "danger" as const, words: `Reconnect ${name}` };
  }
  if (reconnectSoon(row.reconnectBy, now)) {
    return { tone: "attention" as const, words: "Reconnect soon" };
  }
  return { tone: "positive" as const, words: "Connected" };
}

/** A hook for both pages: start a sign-in and say how it ended. */
function useSignIn(deps: SignInDeps, onDone: () => void) {
  const { api } = useServices();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = async (provider: ToolConnectionProvider, reconnects: string | null) => {
    setBusy(true);
    setProblem(null);
    setNote(null);
    const outcome = await signInToConnection({
      api,
      providerId: provider.id,
      reconnects,
      returnAddress: (deps.returnAddress ?? phoneReturnAddress)(),
      openSheet: deps.openSheet ?? systemSheet,
    });
    setBusy(false);
    const words = signInWords(outcome, provider.name);
    setProblem(words.problem);
    setNote(words.note);
    onDone();
  };
  return { busy, problem, note, setProblem, setNote, run };
}

export function ConnectionsScreen(props: SignInDeps & { readonly now?: () => Date }) {
  const { api } = useServices();
  const router = useRouter();
  const loaded = useLoaded(() => listToolConnections(api));
  const signIn = useSignIn(props, loaded.reload);
  const now = (props.now ?? (() => new Date()))();
  const result = loaded.result;
  const providers = result?.kind === "read" ? result.providers : [];
  const connections = result?.kind === "read" ? result.connections : [];
  const orphans = connections.filter((row) => !providers.some((p) => p.id === row.provider));
  return (
    <SettingsPage
      title="Connections"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={loaded.reload}
    >
      {result !== null && result.kind !== "read" ? (
        <Problem>
          {result.kind === "denied"
            ? TOOL_CONNECTION_COPY.denied
            : "OnCue couldn't read your connections. Pull down to try again."}
        </Problem>
      ) : null}
      {result?.kind === "read" && providers.length === 0 && connections.length === 0 ? (
        <Note>This OnCue offers no connections. The operator turns them on.</Note>
      ) : null}
      <Problem>{signIn.problem}</Problem>
      {signIn.note === null ? null : <Note tone="positive">{signIn.note}</Note>}
      {providers.map((provider) => {
        const mine = connections.filter((row) => row.provider === provider.id);
        const reads = provider.tools.filter((tool) => tool.kind === "read");
        return (
          <View key={provider.id} testID={`provider-${provider.id}`}>
            <GroupLabel>{provider.name}</GroupLabel>
            {mine.length === 0 ? (
              <>
                <Group>
                  <Row
                    lead={<Tile icon="globe" color="#37352f" />}
                    label={provider.name}
                    detail={provider.blurb}
                    trailing={<StatusLine tone="muted">Not connected</StatusLine>}
                  />
                </Group>
                <View style={styles.actions}>
                  <Button
                    label={signIn.busy ? "Opening…" : `Connect ${provider.name}`}
                    size="sm"
                    disabled={signIn.busy}
                    onPress={() => void signIn.run(provider, null)}
                  />
                </View>
                <GroupFoot>
                  {provider.name} gives OnCue everything you can access in the workspace you choose.
                  OnCue uses only the tools below, and only in sessions where you turn it on.
                </GroupFoot>
              </>
            ) : (
              <Group>
                {mine.map((row) => {
                  const state = statusOf(row, provider.name, now);
                  return (
                    <Row
                      key={row.connectionId}
                      lead={<Tile icon="globe" color="#37352f" />}
                      label={row.outsideWorkspaceName ?? `${provider.name} workspace`}
                      detail={row.reconnectBy === null ? null : reconnectByText(row.reconnectBy)}
                      value={state.words}
                      onPress={() => router.push(`/settings/connections/${row.connectionId}`)}
                      testID={`connection-${row.connectionId}`}
                    />
                  );
                })}
              </Group>
            )}
            {reads.length === 0 ? null : (
              <>
                <GroupLabel>{`${provider.name} can read`}</GroupLabel>
                <Group>
                  {reads.map((tool) => (
                    <Row
                      key={tool.name}
                      label={tool.name.replaceAll("_", " ")}
                      detail={tool.description}
                    />
                  ))}
                </Group>
                <GroupFoot>
                  Reads run without asking in a session that has the connection.
                </GroupFoot>
              </>
            )}
          </View>
        );
      })}
      {orphans.length === 0 ? null : (
        <>
          <GroupLabel>No longer offered</GroupLabel>
          <Group>
            {orphans.map((row) => (
              <Row
                key={row.connectionId}
                label={row.provider}
                detail={TOOL_CONNECTION_COPY.unavailable(row.provider)}
                onPress={() => router.push(`/settings/connections/${row.connectionId}`)}
              />
            ))}
          </Group>
        </>
      )}
    </SettingsPage>
  );
}

export function ConnectionScreen(
  props: SignInDeps & {
    readonly connectionId: string;
    readonly confirm?: Confirm;
    readonly now?: () => Date;
  },
) {
  const { api } = useServices();
  const router = useRouter();
  const loaded = useLoaded(() => listToolConnections(api));
  const signIn = useSignIn(props, loaded.reload);
  const [working, setWorking] = useState(false);
  const result = loaded.result;
  const row =
    result?.kind === "read"
      ? (result.connections.find((item) => item.connectionId === props.connectionId) ?? null)
      : null;
  const provider =
    result?.kind === "read" && row !== null
      ? (result.providers.find((item) => item.id === row.provider) ?? null)
      : null;
  const name = provider?.name ?? row?.provider ?? "Connection";
  const busy = working || signIn.busy;

  const test = async () => {
    if (row === null) {
      return;
    }
    setWorking(true);
    signIn.setProblem(null);
    signIn.setNote(null);
    const answer = await testToolConnection(api, row.connectionId);
    setWorking(false);
    if (answer.kind === "ok") {
      if (answer.missing.length === 0) {
        signIn.setNote(TOOL_CONNECTION_COPY.testOk(name));
      } else {
        signIn.setProblem(TOOL_CONNECTION_COPY.testMissing(name, answer.missing));
      }
      return;
    }
    signIn.setProblem(
      {
        not_found: TOOL_CONNECTION_COPY.ended,
        reauth_required: TOOL_CONNECTION_COPY.reauth(name),
        vendor_unreachable: TOOL_CONNECTION_COPY.vendorUnreachable(name),
        denied: TOOL_CONNECTION_COPY.denied,
        unreachable: TOOL_CONNECTION_COPY.unreachable,
      }[answer.kind],
    );
    loaded.reload();
  };

  const disconnect = async () => {
    if (row === null) {
      return;
    }
    const yes = await (props.confirm ?? alertConfirm)({
      title: `Disconnect ${name}?`,
      message: "Sessions stop reaching it at once, and OnCue asks it to remove OnCue's access.",
      cancel: "Keep it",
      confirm: "Disconnect",
      destructive: true,
    });
    if (!yes) {
      return;
    }
    setWorking(true);
    signIn.setProblem(null);
    signIn.setNote(null);
    const answer = await disconnectToolConnection(api, row.connectionId);
    setWorking(false);
    if (answer.kind === "disconnected" && answer.vendor === "unconfirmed") {
      signIn.setProblem(
        TOOL_CONNECTION_COPY.disconnected.unconfirmed(name, provider?.removeAccessHint ?? ""),
      );
      loaded.reload();
      return;
    }
    if (answer.kind === "disconnected" || answer.kind === "not_found") {
      router.back();
      return;
    }
    signIn.setProblem(
      answer.kind === "denied" ? TOOL_CONNECTION_COPY.denied : TOOL_CONNECTION_COPY.unreachable,
    );
  };

  const now = (props.now ?? (() => new Date()))();
  return (
    <SettingsPage
      title={name}
      backLabel="Back to connections"
      refreshing={false}
      onRefresh={loaded.reload}
    >
      {result !== null && result.kind !== "read" ? (
        <Problem>OnCue couldn't read this connection. Pull down to try again.</Problem>
      ) : null}
      {result?.kind === "read" && row === null ? <Note>This connection was removed.</Note> : null}
      {row === null ? null : (
        <>
          <GroupLabel>Connected workspace</GroupLabel>
          <Group>
            <Row
              lead={<Tile icon="globe" color="#37352f" />}
              label={row.outsideWorkspaceName ?? `${name} workspace`}
              detail={
                [
                  row.connectedAt === null ? null : `Connected ${row.connectedAt.slice(0, 10)}`,
                  row.reconnectBy === null ? null : reconnectByText(row.reconnectBy),
                ]
                  .filter((part) => part !== null)
                  .join(" · ") || null
              }
              trailing={
                <StatusLine tone={statusOf(row, name, now).tone}>
                  {statusOf(row, name, now).words}
                </StatusLine>
              }
              testID="tool-connection"
            />
          </Group>
          {row.status === "reauth_required" ? (
            <Problem>{TOOL_CONNECTION_COPY.reauth(name)}</Problem>
          ) : null}
          {row.available ? null : <Problem>{TOOL_CONNECTION_COPY.unavailable(name)}</Problem>}
          <Problem>{signIn.problem}</Problem>
          {signIn.note === null ? null : <Note tone="positive">{signIn.note}</Note>}
          <View style={styles.actions}>
            {row.available && row.status === "active" ? (
              <Button
                label={working ? "Testing…" : "Test"}
                size="sm"
                variant="outline"
                disabled={busy}
                onPress={() => void test()}
              />
            ) : null}
            {row.available && provider !== null ? (
              <Button
                label={signIn.busy ? "Opening…" : "Reconnect"}
                size="sm"
                variant={row.status === "active" ? "outline" : "primary"}
                disabled={busy}
                onPress={() => void signIn.run(provider, row.connectionId)}
              />
            ) : null}
          </View>
          <View style={styles.disconnect}>
            <Button
              label={`Disconnect ${name}`}
              variant="danger"
              full
              disabled={busy}
              onPress={() => void disconnect()}
            />
          </View>
        </>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACE.md,
    paddingHorizontal: 32,
    paddingTop: SPACE.md,
  },
  disconnect: { paddingTop: 28, paddingHorizontal: SPACE.lg },
});
