/**
 * Preview (records 09 and 13): the session's running app. Opening the sheet
 * starts the declared app once per sandbox generation, as opening the
 * browser's tab does. With the app up, Open asks the Worker for a
 * single-use ticket and opens it at once in the system's in-app browser,
 * which keeps the app's page apart from OnCue's own: the page is untrusted,
 * so it never runs in a view that could message the app. Reload opens it
 * again on a fresh ticket; Stop stops the app.
 *
 * The browser's "point at something" annotations are not offered: the picker
 * runs inside the previewed page and talks to the page that framed it, and an
 * in-app browser frames nothing the app can hear (record 25).
 */
import {
  failureSentence,
  type PreviewState,
  previewPath,
  previewStateOf,
  shouldAutoStart,
  stoppedSentence,
} from "@oncue/client";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, TextInput, View } from "react-native";
import { appAction } from "../../actions/session-commands";
import { useRequest } from "../../actions/use-request";
import { requestPreviewTicket } from "../../api/sessions";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { MONO, SPACE } from "../../theme/tokens";
import { Button } from "../../ui/Button";
import { CodeBox } from "../../ui/CodeBox";
import { Text } from "../../ui/Text";
import { DetailSession, type SessionDetail } from "./DetailSession";
import { DetailSheet, Note } from "./parts";
import { bindAction } from "./use-action";

export const START_EXAMPLE = "start:\n  command: npm run dev\n  port: 5173";

/** The title and sentence for every state but a running app. */
export function previewWords(state: PreviewState): {
  readonly title: string;
  readonly sentence: string | null;
} {
  switch (state.kind) {
    case "no_sandbox":
      return {
        title: "No sandbox yet",
        sentence: "The preview runs in the session's sandbox. Send a message to start one.",
      };
    case "starting":
      return { title: "Starting the sandbox…", sentence: null };
    case "stopped":
      return { title: "The sandbox has stopped", sentence: stoppedSentence(state.why) };
    case "unavailable":
      return {
        title: "No preview for this sandbox",
        sentence:
          "This sandbox was started without a preview: previews are off on this deployment, or the sandbox predates them. The next sandbox may have one.",
      };
    case "reading":
      return { title: "Reading the project…", sentence: null };
    case "not_declared":
      return {
        title: "This repository doesn't say how to start its app",
        sentence: "Add a `start` entry to `.oncue/project.yaml`. The app must listen on 127.0.0.1.",
      };
    case "idle":
      return state.stopped
        ? { title: "The app is stopped", sentence: "Start it again to see it here." }
        : { title: "Starting your app…", sentence: null };
    case "app_starting":
      return { title: `Starting your app on port ${state.port}…`, sentence: null };
    case "app_failed":
      return { title: "Your app didn't start", sentence: failureSentence(state) };
    case "app_exited":
      return {
        title:
          state.exitCode === null
            ? "Your app stopped"
            : `Your app stopped (exit code ${state.exitCode})`,
        sentence: null,
      };
    case "app_ready":
      return { title: `Your app is running on port ${state.port}`, sentence: null };
  }
}

/** Opens a ticket's URL in the system's in-app browser. */
async function openInBrowser(url: string): Promise<void> {
  await WebBrowser.openBrowserAsync(url, {
    presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
  }).catch(() => undefined);
}

export function PreviewBody(props: {
  readonly detail: SessionDetail;
  readonly open?: (url: string) => Promise<void>;
}) {
  const { detail } = props;
  const { view, actions } = detail;
  const services = useServices();
  const { colors } = useTheme();
  const state = previewStateOf(view);
  const [path, setPath] = useState("/");
  const start = bindAction(actions, appAction(true));
  const stop = bindAction(actions, appAction(false));
  const open = props.open ?? openInBrowser;
  const ticket = useRequest(() =>
    requestPreviewTicket(services.api, detail.sessionId, "tab", previewPath(path)),
  );

  // Opening the sheet starts the declared app, once per sandbox generation.
  const started = useRef<number | null>(null);
  const generation = view.sandbox.generation;
  useEffect(() => {
    if (shouldAutoStart(state) && started.current !== generation) {
      started.current = generation;
      start.press();
    }
  }, [state, generation, start]);

  const openApp = async () => {
    const result = await ticket.run();
    if (result?.kind === "issued") {
      await open(result.url);
    }
  };

  const words = previewWords(state);
  const ready = state.kind === "app_ready";
  const appUp = ready || state.kind === "app_starting";
  const canStart =
    state.kind === "not_declared" ||
    state.kind === "app_failed" ||
    state.kind === "app_exited" ||
    (state.kind === "idle" && state.stopped);

  return (
    <DetailSheet sessionId={detail.sessionId} title="Preview">
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={[styles.url, { backgroundColor: colors.surface2 }]}>
          <View
            style={[
              styles.dot,
              { backgroundColor: ready ? colors.positiveStrong : colors.lineStrong },
            ]}
          />
          <Text style={[styles.mono, { color: colors.muted }]}>
            {ready ? `:${state.port} ` : ""}
          </Text>
          <TextInput
            value={path}
            onChangeText={setPath}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Path to open"
            style={[styles.mono, styles.path, { color: colors.text }]}
            onSubmitEditing={() => ready && void openApp()}
            returnKeyType="go"
          />
        </View>

        <View style={styles.words}>
          <Text variant="nav" testID="preview-title">
            {words.title}
          </Text>
          {words.sentence === null ? null : (
            <Text variant="callout" tone="muted">
              {words.sentence}
            </Text>
          )}
        </View>
        {state.kind === "not_declared" ? <CodeBox sections={[{ text: START_EXAMPLE }]} /> : null}
        {state.kind === "app_failed" && state.outputTail !== null ? (
          // The app's own output, redacted by the bridge, drawn as text.
          <CodeBox sections={[{ title: "Output", text: state.outputTail, output: true }]} />
        ) : null}

        <View style={styles.actions}>
          {ready ? (
            <>
              <Button
                label="Open the app"
                full
                disabled={ticket.status === "sending"}
                onPress={() => void openApp()}
              />
              <Button
                label="Reload"
                icon="refresh"
                variant="quiet"
                full
                disabled={ticket.status === "sending"}
                onPress={() => void openApp()}
              />
            </>
          ) : null}
          {canStart ? (
            <Button
              label={state.kind === "not_declared" ? "Check again" : "Start the app"}
              variant="quiet"
              full
              disabled={start.busy}
              onPress={start.press}
            />
          ) : null}
          {appUp ? (
            <Button
              label="Stop the app"
              icon="stop"
              variant="outline"
              full
              disabled={stop.busy}
              onPress={stop.press}
            />
          ) : null}
        </View>
        <Note tone="danger">{ticket.problem ?? start.problem ?? stop.problem}</Note>
      </ScrollView>
    </DetailSheet>
  );
}

export function PreviewScreen(props: { readonly sessionId: string }) {
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => <PreviewBody detail={detail} />}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  scroll: { gap: 14, paddingBottom: 40 },
  url: {
    height: 40,
    borderRadius: 20,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  mono: { fontFamily: MONO, fontSize: 13 },
  path: { flex: 1, paddingVertical: 0 },
  words: { gap: 4, paddingTop: SPACE.sm },
  actions: { gap: 10 },
});
