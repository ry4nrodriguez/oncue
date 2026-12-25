/**
 * The Terminal (records 02, 04 and 13): the owner's login shell in the
 * running sandbox, as the agent's user, which can do what the agent can and
 * nothing more. The socket half is the client package's `TerminalClient`,
 * the browser's own; the screen is xterm in a web view (`page.ts`) fed the
 * bytes the client hands it, and the key row adds the keys a phone keyboard
 * lacks. Its bytes are drawn and forgotten: the emulator's scrollback is the
 * only copy, and it goes with the screen.
 */
import {
  TerminalClient,
  type TerminalNotice,
  terminalCloseCommand,
  terminalOpenCommand,
} from "@oncue/client";
import {
  type SessionView,
  TERMINAL_CAPABILITY,
  type TerminalDetachReason,
  terminalOpen,
} from "@oncue/protocol";
import * as Clipboard from "expo-clipboard";
import {
  type ComponentType,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AppState,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import NativeWebView from "react-native-webview";
import type { IOSWebViewProps } from "react-native-webview/lib/WebViewTypes";
import { phoneIds } from "../../../actions/ids";
import { bytesToBase64 } from "../../../api/base64";
import { phoneTimers } from "../../../platform/ports";
import { ThemeProvider } from "../../../theme/theme";
import { BAR_HEIGHT, ROUND_SIZE, SPACE, TERMINAL } from "../../../theme/tokens";
import { Button } from "../../../ui/Button";
import { Icon } from "../../../ui/Icon";
import { useReducedMotion } from "../../../ui/motion";
import { RoundButton } from "../../../ui/RoundButton";
import { Text } from "../../../ui/Text";
import { useInsets } from "../../../ui/TopBar";
import { DetailSession, type SessionDetail } from "../DetailSession";
import { useClose } from "../parts";
import { bindAction } from "../use-action";
import { decodeBase64 } from "./decode-base64";
import {
  type NamedKey,
  parseFromPage,
  type ToPage,
  terminalPageHtml,
  withControl,
  type XtermAssets,
} from "./page";
import xtermAssets from "./xterm-assets";

const DETACH_WORDS: Readonly<Record<TerminalDetachReason, string>> = {
  attached_elsewhere: "This terminal is showing in another window.",
  bridge_disconnected: "The sandbox's connection dropped. The terminal reconnects when it is back.",
  not_open: "This terminal is no longer open.",
  rate_exceeded: "This screen sent more than OnCue allows, so it was disconnected.",
};

const NOTICE_WORDS: Readonly<Record<TerminalNotice, string>> = {
  too_fast: "Output was too fast to show, so the screen started over at the latest output.",
  paste_too_long: "That paste is over 64 KB, so none of it was sent.",
};

const CLOSE_WORDS = {
  user: "Closed",
  exited: "The shell exited",
  failed_to_start: "The terminal could not start",
  sandbox_stopping: "Ended: the sandbox stopped",
  rate_exceeded: "Ended: the terminal sent more than OnCue allows",
} as const;

/** How long an accepted open waits for its terminal before saying it did not start. */
export const OPEN_WAIT_MS = 20_000;

/** Why a terminal cannot open now, in the browser's words, or null when it can. */
export function openBlocker(view: SessionView, archived: boolean): string | null {
  if (archived) {
    return "This session is archived.";
  }
  const sandbox = view.sandbox;
  if (sandbox.state !== "active" && sandbox.state !== "attached") {
    return "A terminal opens in a running sandbox, and none is running. Send a message to start one.";
  }
  const runtime = sandbox.runtime;
  if (runtime === null || !runtime.connected) {
    return "The sandbox is not connected yet.";
  }
  if (!runtime.capabilities.includes(TERMINAL_CAPABILITY)) {
    return "This sandbox was started from an image with no terminal. The next sandbox will have one.";
  }
  return null;
}

/** How the latest terminal ended, in words; null while it is open or there is none. */
export function endedWords(view: SessionView): string | null {
  const terminal = view.terminal;
  if (terminal === null || terminalOpen(view)) {
    return null;
  }
  if (terminal.closed === null) {
    return "Ended: the sandbox stopped";
  }
  return terminal.closed.reason === "exited" && terminal.closed.exitCode !== null
    ? `The shell exited with code ${terminal.closed.exitCode}`
    : CLOSE_WORDS[terminal.closed.reason];
}

/** What the screen needs of a web view: the page, its messages, and a way to post to it. */
export type PageHandle = { postMessage(message: string): void };
export type PageView = ComponentType<{
  readonly ref?: Ref<PageHandle>;
  readonly html: string;
  readonly onMessage: (data: string) => void;
}>;

// The package types its props as every platform's intersected, which reduces
// to `never`; the props given here are iOS's, which Android's view also takes.
const WebView = NativeWebView as unknown as ComponentType<
  IOSWebViewProps & { readonly ref?: Ref<PageHandle> | undefined }
>;

/** The system web view, locked to the inlined page: it loads nothing else and follows no link. */
function SystemPage(props: {
  readonly ref?: Ref<PageHandle>;
  readonly html: string;
  readonly onMessage: (data: string) => void;
}) {
  return (
    <WebView
      ref={props.ref}
      source={{ html: props.html }}
      originWhitelist={["about:*"]}
      onShouldStartLoadWithRequest={(request) => request.url.startsWith("about:")}
      onMessage={(event) => props.onMessage(event.nativeEvent.data)}
      javaScriptEnabled
      hideKeyboardAccessoryView
      keyboardDisplayRequiresUserAction={false}
      javaScriptCanOpenWindowsAutomatically={false}
      allowsLinkPreview={false}
      dataDetectorTypes="none"
      cacheEnabled={false}
      incognito
      scrollEnabled={false}
      bounces={false}
      automaticallyAdjustContentInsets={false}
      style={styles.page}
      testID="terminal-page"
    />
  );
}

const KEYS: readonly {
  readonly key: NamedKey | "ctrl";
  readonly label: string;
  readonly name: string;
}[] = [
  { key: "esc", label: "esc", name: "Escape" },
  { key: "tab", label: "tab", name: "Tab" },
  { key: "ctrl", label: "ctrl", name: "Control" },
  { key: "up", label: "↑", name: "Up" },
  { key: "down", label: "↓", name: "Down" },
  { key: "left", label: "←", name: "Left" },
  { key: "right", label: "→", name: "Right" },
];

export function TerminalBody(props: {
  readonly detail: SessionDetail;
  /** The web view; a test passes its own. */
  readonly Page?: PageView;
  readonly assets?: XtermAssets;
}) {
  const { detail } = props;
  const { view, actions, terminal: channel } = detail;
  const Page = props.Page ?? SystemPage;
  const insets = useInsets();
  const close = useClose(detail.sessionId);
  const reduced = useReducedMotion();
  const open = terminalOpen(view);
  const terminalId = view.terminal?.terminalId ?? null;
  const archived = detail.row?.state === "archived";
  const blocker = openBlocker(view, archived);
  const ended = endedWords(view);
  const runtimeConnected = view.sandbox.runtime?.connected === true;

  const page = useRef<PageHandle | null>(null);
  const client = useRef<TerminalClient | null>(null);
  const drawn = useRef(new Map<number, () => void>());
  const nextWrite = useRef(0);
  const sendRef = useRef(channel.send);
  sendRef.current = channel.send;
  const [pageSize, setPageSize] = useState<{ rows: number; cols: number } | null>(null);
  // The terminal this screen drew; its scrollback stays, read-only, after it ends.
  const [shown, setShown] = useState<string | null>(null);
  const [attachedId, setAttachedId] = useState<string | null>(null);
  const [detached, setDetached] = useState<TerminalDetachReason | null>(null);
  const [notice, setNotice] = useState<TerminalNotice | null>(null);
  const [ctrl, setCtrl] = useState(false);
  // The terminal shown when Open was pressed: an open is under way until another appears.
  const [awaiting, setAwaiting] = useState<{ readonly before: string | null } | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const html = useMemo(
    () =>
      terminalPageHtml(
        props.assets ?? xtermAssets,
        {
          background: TERMINAL.bg,
          foreground: TERMINAL.text,
          green: TERMINAL.prompt,
          yellow: TERMINAL.warn,
          red: "#ef7568",
        },
        reduced,
      ),
    [props.assets, reduced],
  );

  const post = useCallback((message: ToPage) => {
    page.current?.postMessage(JSON.stringify(message));
  }, []);

  // One client per terminal, once the page has drawn its first screen.
  const ready = pageSize !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the page's first size is read once, when the client is made.
  useEffect(() => {
    if (!open || terminalId === null || !ready) {
      return;
    }
    setDetached(null);
    setNotice(null);
    const next = new TerminalClient({
      terminalId,
      viewerId: phoneIds(),
      send: (frame) => sendRef.current(frame),
      screen: {
        write: (bytes, done) => {
          nextWrite.current += 1;
          drawn.current.set(nextWrite.current, done);
          post({ type: "write", id: nextWrite.current, data: bytesToBase64(bytes) });
        },
        clear: () => {
          drawn.current.clear();
          post({ type: "reset" });
        },
      },
      onDetached: setDetached,
      onNotice: setNotice,
      timers: phoneTimers,
      decodeBase64,
    });
    client.current = next;
    post({ type: "stdin", on: true });
    if (next.attach(pageSize.rows, pageSize.cols)) {
      setAttachedId(terminalId);
    }
    setShown(terminalId);
    post({ type: "focus" });
    return () => {
      next.dispose();
      if (client.current === next) {
        client.current = null;
      }
    };
  }, [open, terminalId, ready, post]);

  // A terminal that ended keeps its screen and takes no more keys.
  useEffect(() => {
    if (!open) {
      post({ type: "stdin", on: false });
    }
  }, [open, post]);

  // Frames for this terminal, from the session socket.
  useEffect(
    () => channel.subscribe((frame) => client.current?.receive(frame)),
    [channel.subscribe],
  );

  // A new socket, or the sandbox's bridge back: attach again where the screen left off.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the epoch and the connection are the triggers.
  useEffect(() => {
    const current = client.current;
    if (
      current === null ||
      pageSize === null ||
      !runtimeConnected ||
      detached === "attached_elsewhere"
    ) {
      return;
    }
    if (current.attach(pageSize.rows, pageSize.cols)) {
      setAttachedId(terminalId);
    }
  }, [channel.epoch, runtimeConnected]);

  // In the background the phone suspends the socket, so the screen detaches and attaches on return.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      const current = client.current;
      if (current === null || pageSize === null) {
        return;
      }
      if (state === "background") {
        current.detach();
      } else if (state === "active" && !current.isAttached && detached !== "attached_elsewhere") {
        current.attach(pageSize.rows, pageSize.cols);
      }
    });
    return () => subscription.remove();
  }, [pageSize, detached]);

  const onPage = useCallback(
    (raw: string) => {
      const message = parseFromPage(raw);
      if (message === null) {
        return;
      }
      switch (message.type) {
        case "ready":
          setPageSize({ rows: message.rows, cols: message.cols });
          return;
        case "size":
          setPageSize({ rows: message.rows, cols: message.cols });
          client.current?.resize(message.rows, message.cols);
          return;
        case "drawn": {
          const done = drawn.current.get(message.id);
          drawn.current.delete(message.id);
          done?.();
          return;
        }
        case "data": {
          const data = ctrl && !message.key ? withControl(message.data) : message.data;
          if (ctrl && !message.key) {
            setCtrl(false);
          }
          client.current?.input(data);
          return;
        }
        case "selection":
          if (message.text.length > 0) {
            void Clipboard.setStringAsync(message.text);
          }
          return;
      }
    },
    [ctrl],
  );

  const openAction = {
    key: "terminal:open",
    build: (commandId: string) =>
      terminalOpenCommand(commandId, pageSize ?? { rows: 24, cols: 80 }),
  };
  const opening = bindAction(actions, openAction);
  const closing = bindAction(actions, {
    key: `terminal:close:${terminalId ?? ""}`,
    build: (commandId) =>
      terminalId === null ? null : terminalCloseCommand(commandId, terminalId, archived),
  });

  // An accepted open is still opening until its terminal appears; after a while it says so.
  const refused = opening.state.kind === "failed" || opening.state.kind === "not_sent";
  const waiting = awaiting !== null && !refused;
  useEffect(() => {
    if (awaiting !== null && (terminalId !== awaiting.before || refused)) {
      setAwaiting(null);
    }
  }, [awaiting, terminalId, refused]);
  useEffect(() => {
    if (awaiting === null) {
      return;
    }
    const timer = setTimeout(() => {
      setAwaiting(null);
      setTimedOut(true);
    }, OPEN_WAIT_MS);
    return () => clearTimeout(timer);
  }, [awaiting]);
  const openTerminal = () => {
    setTimedOut(false);
    setAwaiting({ before: terminalId });
    opening.press();
  };

  const press = (key: NamedKey | "ctrl") => {
    if (key === "ctrl") {
      setCtrl((current) => !current);
    } else {
      post({ type: "key", key });
    }
  };

  const keepScreen = open || (shown !== null && shown === terminalId);
  const attached = open && attachedId === terminalId && shown === terminalId;
  const status = open
    ? !attached
      ? "Connecting to the terminal…"
      : detached !== null
        ? DETACH_WORDS[detached]
        : "sandbox · login shell"
    : opening.busy || waiting
      ? "Opening a terminal…"
      : (ended ?? "No terminal is open");
  const problem =
    opening.problem ??
    closing.problem ??
    (timedOut && !open ? "The terminal did not start. Try again." : null);

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={[styles.screen, { backgroundColor: TERMINAL.bg }]}
    >
      <View style={[styles.bar, { paddingTop: insets.top }]}>
        <View style={styles.barRow}>
          <RoundButton icon="close" label="Close terminal screen" onPress={close} />
          <View style={styles.title} accessible accessibilityRole="header">
            <Text variant="nav" style={styles.light} numberOfLines={1}>
              Terminal
            </Text>
            <Text variant="sub" style={styles.dim} numberOfLines={1} testID="terminal-status">
              {status}
            </Text>
          </View>
          {open ? (
            <RoundButton
              icon="copy"
              label="Copy selection"
              onPress={() => post({ type: "selection" })}
            />
          ) : (
            <View style={styles.spacer} />
          )}
        </View>
      </View>

      <View style={styles.body}>
        {/* The page stays mounted, so an ended terminal's screen stays to read. */}
        <View style={[styles.fill, keepScreen ? null : styles.hidden]}>
          <Page ref={page} html={html} onMessage={onPage} />
        </View>
        {keepScreen ? null : (
          <View style={styles.idle}>
            <Icon name="terminal" size="lg" color={TERMINAL.dim} />
            <Text variant="callout" style={[styles.dim, styles.centre]}>
              A shell in the sandbox, as the agent's user. It can do what the agent can, and nothing
              more. Anything running as the agent can read what you type.
            </Text>
          </View>
        )}
        {problem === null && notice === null && (open || blocker === null) ? null : (
          <Text
            variant="sub"
            style={[styles.note, problem === null ? styles.warn : styles.danger]}
            accessibilityRole={problem === null ? undefined : "alert"}
            testID="terminal-note"
          >
            {problem ?? (notice === null ? blocker : NOTICE_WORDS[notice])}
          </Text>
        )}
      </View>

      <View style={[styles.keys, { paddingBottom: open ? 8 : insets.bottom + 8 }]}>
        {open ? (
          <>
            <View style={styles.keyRow} accessibilityRole="toolbar">
              {KEYS.map((entry) => {
                const on = entry.key === "ctrl" && ctrl;
                return (
                  <Pressable
                    key={entry.key}
                    accessibilityRole="button"
                    accessibilityLabel={entry.name}
                    accessibilityState={entry.key === "ctrl" ? { selected: on } : undefined}
                    onPress={() => press(entry.key)}
                    style={({ pressed }) => [
                      styles.key,
                      { backgroundColor: on ? TERMINAL.text : TERMINAL.key },
                      pressed ? styles.pressed : null,
                    ]}
                  >
                    <Text style={[styles.keyLabel, { color: on ? TERMINAL.bg : TERMINAL.text }]}>
                      {entry.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.closeRow}>
              <Button
                label={closing.busy ? "Closing…" : "Close terminal"}
                variant="outline"
                size="sm"
                disabled={closing.busy}
                onPress={closing.press}
              />
            </View>
          </>
        ) : (
          <Button
            label={ended === null ? "Open a terminal" : "Open a new terminal"}
            full
            disabled={blocker !== null || opening.busy || waiting}
            onPress={openTerminal}
          />
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

/** The terminal is dark in both themes, so its controls are drawn as dark mode draws them. */
export function TerminalScreen(props: { readonly sessionId: string }) {
  return (
    <ThemeProvider scheme="dark">
      <DetailSession sessionId={props.sessionId}>
        {(detail) => <TerminalBody detail={detail} />}
      </DetailSession>
    </ThemeProvider>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  bar: { backgroundColor: TERMINAL.keyRow },
  barRow: {
    height: BAR_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: SPACE.lg,
  },
  title: { flex: 1, minWidth: 0, alignItems: "center" },
  light: { color: TERMINAL.text },
  dim: { color: TERMINAL.dim },
  warn: { color: TERMINAL.warn },
  danger: { color: "#ef7568" },
  spacer: { width: ROUND_SIZE },
  body: { flex: 1 },
  fill: { flex: 1 },
  hidden: { position: "absolute", width: 1, height: 1, opacity: 0 },
  page: { flex: 1, backgroundColor: TERMINAL.bg },
  idle: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: SPACE.xxl },
  centre: { textAlign: "center" },
  note: { paddingHorizontal: SPACE.lg, paddingVertical: 8 },
  keys: { backgroundColor: TERMINAL.keyRow, paddingTop: 8, paddingHorizontal: 10, gap: 8 },
  keyRow: { flexDirection: "row", gap: 6 },
  key: {
    flex: 1,
    height: 34,
    minWidth: 38,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  keyLabel: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 13 },
  pressed: { opacity: 0.6 },
  closeRow: { flexDirection: "row", justifyContent: "flex-end" },
});
