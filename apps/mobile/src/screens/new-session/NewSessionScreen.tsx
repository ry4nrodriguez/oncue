/**
 * The new-session screen: the OnCue mark and one question, three rows that
 * say where the session works and which agent runs it (each opens its
 * sheet), and the tall composer with Add, the approvals and connections
 * chips, dictation, and
 * a black Send that starts the session and replaces this screen with it.
 * Opened by Home's microphone, it listens on arrival.
 */
import { connectionLabel, HARNESS_BRAND_MARK } from "@oncue/client";
import { useIsFocused, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import {
  type HostInstance,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  type TextInputInstance,
  View,
} from "react-native";
import { Banner, Screen } from "../../components/common";
import { DictationNote } from "../../dictation/DictationNote";
import { takeDictationRequest } from "../../dictation/home-request";
import { phoneRecognizer, type Recognizer } from "../../dictation/recognizer";
import { useDictation } from "../../dictation/use-dictation";
import { phoneForeground, phoneTimers } from "../../platform/ports";
import { SPACE } from "../../theme/tokens";
import { BrandMark, OnCueMark } from "../../ui/BrandMark";
import { Button } from "../../ui/Button";
import { Chip } from "../../ui/Chip";
import { Composer } from "../../ui/Composer";
import { ABOVE_KEYBOARD, useKeyboardHeight } from "../../ui/keyboard";
import { RoundButton } from "../../ui/RoundButton";
import { Text } from "../../ui/Text";
import { TopBar, useInsets, useTopBarInset } from "../../ui/TopBar";
import { agentDetail, branchWords, harnessAsksPermission, modeChoice } from "./choices";
import type { ConnectionsChoice } from "./connection-choice";
import { DisclosureCard } from "./DisclosureCard";
import { useNewSessionState } from "./NewSessionContext";
import { AttachmentStrip, ContextRow } from "./parts";

const SETUP_WORDS: Readonly<Record<string, string>> = {
  connect_github: "Connect a repository to run this against real code.",
  github_stuck: "Connect a repository to run this against real code.",
  add_model: "Add a model connection to run this on your own credentials.",
  connect_modal: "Connect your Modal account so sessions have somewhere to run.",
};

/** The session screen's title until its own list read names it: the first line, as the Worker derives it. */
export function provisionalTitle(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line || "Session";
}

/** The chip for what is on: one connection by name, more by count; null with none on. */
export function connectionsChipLabel(connections: ConnectionsChoice): string | null {
  const chosen = connections.chosen ?? [];
  if (chosen.length === 0) {
    return null;
  }
  const list = connections.list;
  const only = chosen.length === 1 ? chosen[0] : undefined;
  const row =
    only === undefined || list.kind !== "read"
      ? undefined
      : list.rows.find((entry) => entry.connectionId === only.connectionId);
  if (row !== undefined && list.kind === "read") {
    return connectionLabel(row, list.providers);
  }
  return chosen.length === 1 ? "1 connection" : `${chosen.length} connections`;
}

/** `recognizer` is for tests; the app uses the phone's own. */
export function NewSessionScreen(props: { readonly recognizer?: Recognizer | null }) {
  const state = useNewSessionState();
  const router = useRouter();
  const top = useTopBarInset();
  const insets = useInsets();
  const keyboardUp = useKeyboardHeight() > 0;
  const field = useRef<TextInputInstance | null>(null);
  const composer = useRef<HostInstance | null>(null);
  const focused = useIsFocused();
  const dictation = useDictation({
    recognizer: props.recognizer === undefined ? phoneRecognizer : props.recognizer,
    text: state.text,
    onText: (next) => {
      state.setText(next);
      if (state.notice !== null) {
        state.setNotice(null);
      }
    },
    field,
    focused,
    blocked: state.busy,
    scope: "new",
    timers: phoneTimers,
    foreground: phoneForeground,
  });
  const { press } = dictation;
  useEffect(() => {
    // Taken once, so closing a sheet never opens the microphone again.
    if (focused && takeDictationRequest()) {
      press();
    }
  }, [focused, press]);

  const open = (sessionId: string, title: string, place: string) => {
    router.replace({ pathname: "/sessions/[id]", params: { id: sessionId, title, place } });
  };
  const place = (): string =>
    [
      state.repository?.fullName,
      state.repository === null || state.branch.name === null ? null : state.branch.name,
    ]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join(" · ");
  const send = async () => {
    dictation.end();
    const title = provisionalTitle(state.text);
    const where = place();
    const sessionId = await state.send();
    if (sessionId !== null) {
      open(sessionId, title, where);
    }
  };

  const branch = branchWords(state.branch, state.defaultBranch);
  const asks = harnessAsksPermission(state.harness?.id ?? null);
  const setupWords =
    state.setup !== null && state.setup.kind !== "ready"
      ? (SETUP_WORDS[state.setup.kind] ?? null)
      : null;
  const notice = state.notice;
  const connectionsChip = connectionsChipLabel(state.connections);

  return (
    <Screen>
      <TopBar
        left={
          <RoundButton
            icon="back"
            label="Back"
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
          />
        }
      />
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={[styles.body, { paddingTop: top }]}
      >
        <View style={styles.hero}>
          <OnCueMark size={44} />
          <Text variant="nav" style={styles.question} accessibilityRole="header">
            What would you like to build?
          </Text>
        </View>

        <View style={styles.notes}>
          {state.setupRead === "unreachable" && state.setup === null ? (
            <Banner
              title="OnCue couldn't be reached"
              sentence="Your repositories and models will show once it answers."
              action={{ label: "Try again", onPress: state.reloadSetup }}
            />
          ) : null}
          {setupWords === null ? null : (
            <Banner
              title="Finish setup"
              sentence={setupWords}
              tone="caution"
              action={{ label: "Open setup", onPress: () => router.push("/settings") }}
            />
          )}
          {state.disclosure === null ? null : (
            <DisclosureCard
              disclosure={state.disclosure}
              onAnswer={(answer) => {
                const title = provisionalTitle(state.text);
                const where = place();
                void state.answerDisclosure(answer).then((sessionId) => {
                  if (sessionId !== null) {
                    open(sessionId, title, where);
                  }
                });
              }}
            />
          )}
          {notice === null ? null : (
            <View style={styles.notice} accessibilityRole="alert" testID="new-session-notice">
              <Text variant="callout" tone="danger">
                {notice.text}
              </Text>
              {notice.sessionId === undefined || notice.sessionId === null ? null : (
                <Button
                  label="Open that session"
                  variant="link"
                  onPress={() =>
                    router.push({
                      pathname: "/sessions/[id]",
                      params: { id: notice.sessionId as string },
                    })
                  }
                />
              )}
              {notice.modelKeys ? (
                <Button
                  label="Open model keys"
                  variant="link"
                  onPress={() => router.push("/settings")}
                />
              ) : null}
            </View>
          )}
        </View>

        <View style={styles.rows}>
          <ContextRow
            icon="folder"
            value={state.repository?.fullName ?? "Choose a repository"}
            empty={state.repository === null}
            label={
              state.repository === null
                ? "Repository: none chosen. Choose one"
                : `Repository: ${state.repository.fullName}. Change it`
            }
            onPress={() => router.push("/new/repo")}
            testID="row-repository"
          />
          {state.repository === null ? null : (
            <ContextRow
              icon="branch"
              value={branch.value}
              detail={branch.detail}
              label={`Branch: ${[branch.value, branch.detail].filter(Boolean).join(" ")}. Change it`}
              onPress={() => router.push("/new/repo")}
              testID="row-branch"
            />
          )}
          <ContextRow
            lead={
              state.harness === null ? undefined : (
                <BrandMark id={HARNESS_BRAND_MARK[state.harness.id]} tile="sm" />
              )
            }
            icon="agents"
            value={state.harness?.name ?? "Agent"}
            detail={agentDetail(state.model, state.effort)}
            label={`Agent: ${[state.harness?.name, agentDetail(state.model, state.effort)].filter(Boolean).join(", ")}. Change it`}
            onPress={() => router.push("/new/agent")}
            testID="row-agent"
          />
        </View>

        <View
          ref={composer}
          style={[
            styles.composer,
            // The keyboard's own height already covers the home indicator, so the composer sits just above it.
            {
              paddingBottom: keyboardUp ? ABOVE_KEYBOARD : Math.max(insets.bottom, SPACE.md) + 6,
            },
          ]}
          testID="new-composer"
          onLayout={() =>
            composer.current?.measureInWindow((_x, y) => {
              state.setComposerTop(y);
            })
          }
        >
          <Composer
            tall
            placeholder="Describe the task"
            value={state.text}
            onChangeText={dictation.onChangeText}
            onSelectionChange={dictation.onSelectionChange}
            inputRef={field}
            onAdd={() => router.push("/new/add")}
            dictation={dictation.button}
            onSend={() => void send()}
            sendLabel="Start session"
            sendDisabled={state.busy || state.attachments.blocking}
            above={
              <AttachmentStrip
                items={state.attachments.items}
                notice={state.attachments.notice}
                onRemove={state.attachments.remove}
                disabled={state.busy}
              />
            }
            accessory={
              asks || connectionsChip !== null ? (
                <>
                  {asks ? (
                    <Chip
                      icon="shield"
                      label={
                        state.approvalMode === null
                          ? "Approvals"
                          : modeChoice(state.approvalMode).chip
                      }
                      onPress={() => router.push("/new/add")}
                    />
                  ) : null}
                  {connectionsChip === null ? null : (
                    <Chip
                      icon="globe"
                      label={connectionsChip}
                      onPress={() => router.push("/new/add")}
                    />
                  )}
                </>
              ) : null
            }
          />
          {dictation.note === null ? null : (
            <View style={styles.dictation}>
              <DictationNote note={dictation.note} />
            </View>
          )}
        </View>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { flex: 1 },
  hero: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: 14,
    overflow: "hidden",
  },
  question: { fontSize: 22, lineHeight: 28, textAlign: "center", paddingHorizontal: SPACE.xl },
  notes: { paddingHorizontal: SPACE.md, gap: SPACE.sm },
  notice: { paddingHorizontal: SPACE.sm, gap: 4, alignItems: "flex-start" },
  rows: { paddingHorizontal: SPACE.lg, paddingBottom: SPACE.md, paddingTop: SPACE.sm, gap: 2 },
  composer: { paddingHorizontal: SPACE.md },
  dictation: { paddingTop: 6, paddingHorizontal: 14 },
});
