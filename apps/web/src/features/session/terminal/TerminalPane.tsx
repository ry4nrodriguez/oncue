/**
 * The Terminal tab (records 02 and 13): one login shell in the running
 * sandbox, as the agent's user, for the owner to type into. It grants nothing
 * the agent lacks, and the agent can see what is typed, so the pane says so.
 * Its bytes are drawn and forgotten: the emulator's scrollback is the only
 * copy in the browser, and it goes with the tab.
 */

import type { OutgoingCommand, TerminalChannel } from "@oncue/client";
import {
  type CommandOutcome,
  outcomeProblem,
  TerminalClient,
  type TerminalNotice,
  terminalCloseCommand,
  terminalOpenCommand,
} from "@oncue/client";
import {
  type SessionView,
  TERMINAL_CAPABILITY,
  type TerminalDetachReason,
  type TerminalView,
  terminalOpen,
} from "@oncue/protocol";
import { SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ROW_ACTION } from "@/components/ui/button-classes";
import { TONE_TEXT_CLASS } from "@/features/status-tone";
import { browserBase64, browserTimers } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { PANE_EMPTY_ACTION, PANE_EMPTY_MARK } from "../PaneEmpty";
import type { MountedEmulator } from "./emulator";

/** The status with nothing to report: said to a screen reader, not drawn in the idle pane. */
const NO_TERMINAL = "No terminal is open.";

export type TerminalPaneProps = {
  readonly view: SessionView;
  readonly channel: TerminalChannel;
  /** Sends a command and resolves with the object's answer. */
  readonly issue: (command: OutgoingCommand) => Promise<CommandOutcome>;
  /** An archived session shows what ended and opens nothing. */
  readonly archived?: boolean;
  /** Loads the emulator; a test passes its own. */
  readonly mount?: (container: HTMLElement) => Promise<MountedEmulator>;
};

const CLOSE_WORDS: Record<NonNullable<TerminalView["closed"]>["reason"], string> = {
  user: "Closed",
  exited: "The shell exited",
  failed_to_start: "The terminal could not start",
  sandbox_stopping: "Ended: the sandbox stopped",
  rate_exceeded: "Ended: the terminal sent more than OnCue allows",
};

const DETACH_WORDS: Record<TerminalDetachReason, string> = {
  attached_elsewhere: "This terminal is showing in another window.",
  bridge_disconnected: "The sandbox's connection dropped. The terminal reconnects when it is back.",
  not_open: "This terminal is no longer open.",
  rate_exceeded: "This window sent more than OnCue allows, so it was disconnected.",
};

const NOTICE_WORDS: Record<TerminalNotice, string> = {
  too_fast: "Output was too fast to show, so the screen started over at the latest output.",
  paste_too_long: "That paste is over 64 KB, so none of it was sent.",
};

/** Why a terminal cannot open now, in words, or null when it can. */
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
  return terminal.closed === null
    ? "Ended: the sandbox stopped"
    : terminal.closed.reason === "exited" && terminal.closed.exitCode !== null
      ? `The shell exited with code ${terminal.closed.exitCode}`
      : CLOSE_WORDS[terminal.closed.reason];
}

function newId(): string {
  return crypto.randomUUID();
}

/**
 * How long an admitted open waits for `terminal.opened`. A start that fails
 * closes a terminal the view never saw open, so nothing else would end the
 * wait; the object gives up on its side after 15 seconds.
 */
export const OPEN_WAIT_MS = 20_000;

export function TerminalPane({ view, channel, issue, archived = false, mount }: TerminalPaneProps) {
  const open = terminalOpen(view);
  const terminalId = view.terminal?.terminalId ?? null;
  const blocker = openBlocker(view, archived);
  const ended = endedWords(view);
  const hintId = useId();

  const container = useRef<HTMLDivElement | null>(null);
  const closeButton = useRef<HTMLButtonElement | null>(null);
  const emulator = useRef<MountedEmulator | null>(null);
  const client = useRef<TerminalClient | null>(null);
  // The terminal this pane drew; its scrollback stays, read-only, after it ends.
  const [shown, setShown] = useState<string | null>(null);
  // The terminal this pane's client last attached to on an open socket: until
  // then a key typed into the screen would reach nothing.
  const [attachedId, setAttachedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<"opening" | "closing" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [detached, setDetached] = useState<TerminalDetachReason | null>(null);
  const [notice, setNotice] = useState<TerminalNotice | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const runtimeConnected = view.sandbox.runtime?.connected === true;
  // The client sends through whichever socket is current, without remounting.
  const sendRef = useRef(channel.send);
  sendRef.current = channel.send;

  // One emulator per terminal: a new terminal starts on a clean screen.
  useEffect(() => {
    if (!open || terminalId === null || container.current === null) {
      return;
    }
    let cancelled = false;
    const host = container.current;
    const load =
      mount ??
      (async (element: HTMLElement) => (await import("./emulator")).mountEmulator(element));
    setLoadFailed(false);
    setDetached(null);
    setNotice(null);
    // Not ready again until this load has attached.
    setShown(null);
    setAttachedId(null);
    void load(host).then(
      (mounted) => {
        if (cancelled) {
          mounted.dispose();
          return;
        }
        emulator.current?.dispose();
        emulator.current = mounted;
        const next = new TerminalClient({
          terminalId,
          viewerId: newId(),
          send: (frame) => sendRef.current(frame),
          screen: {
            write: (bytes, drawn) => mounted.term.write(bytes, drawn),
            clear: () => mounted.term.reset(),
          },
          onDetached: (reason) => setDetached(reason),
          onNotice: (what) => setNotice(what),
          timers: browserTimers,
          decodeBase64: browserBase64,
        });
        client.current = next;
        mounted.term.onData((data) => {
          next.input(data);
        });
        mounted.term.onBinary((data) => {
          next.input(data);
        });
        mounted.term.attachCustomKeyEventHandler((event) => {
          // Shift+Esc leaves the terminal, which otherwise keeps every key.
          if (event.type === "keydown" && event.key === "Escape" && event.shiftKey) {
            closeButton.current?.focus();
            return false;
          }
          return true;
        });
        const size = mounted.fit() ?? { rows: 24, cols: 80 };
        if (next.attach(size.rows, size.cols)) {
          setAttachedId(terminalId);
        }
        mounted.term.focus();
        setShown(terminalId);
      },
      () => {
        if (!cancelled) {
          setLoadFailed(true);
        }
      },
    );
    return () => {
      cancelled = true;
      client.current?.dispose();
      client.current = null;
    };
  }, [open, terminalId, mount]);

  // The emulator goes when the pane does.
  useEffect(
    () => () => {
      emulator.current?.dispose();
      emulator.current = null;
    },
    [],
  );

  // A terminal that ended keeps its screen and takes no more keys.
  useEffect(() => {
    if (!open && emulator.current !== null) {
      emulator.current.term.options.disableStdin = true;
      client.current?.dispose();
      client.current = null;
    }
  }, [open]);

  // Frames for this terminal, from the session socket.
  useEffect(
    () =>
      channel.subscribe((frame) => {
        client.current?.receive(frame);
      }),
    [channel.subscribe],
  );

  // A new socket, or the sandbox's bridge back: attach again where the screen left off.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the epoch and the connection are the triggers.
  useEffect(() => {
    const current = client.current;
    const mounted = emulator.current;
    if (current === null || mounted === null || !runtimeConnected) {
      return;
    }
    setDetached((reason) => (reason === "attached_elsewhere" ? reason : null));
    if (detached === "attached_elsewhere") {
      return;
    }
    if (current.attach(mounted.term.rows, mounted.term.cols)) {
      setAttachedId(terminalId);
    }
  }, [channel.epoch, runtimeConnected]);

  // A hidden browser tab stops its output; showing it again resumes.
  useEffect(() => {
    const onVisibility = () => {
      const current = client.current;
      const mounted = emulator.current;
      if (current === null || mounted === null) {
        return;
      }
      if (document.visibilityState === "hidden") {
        current.detach();
      } else if (
        !current.isAttached &&
        detached !== "attached_elsewhere" &&
        current.attach(mounted.term.rows, mounted.term.cols)
      ) {
        setAttachedId(terminalId);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [detached, terminalId]);

  // The panel's size drives the terminal's.
  useEffect(() => {
    const host = container.current;
    if (host === null || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      const size = emulator.current?.fit() ?? null;
      if (size !== null) {
        client.current?.resize(size.rows, size.cols);
      }
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  // An admitted open is still opening until its terminal appears in the view.
  const [awaiting, setAwaiting] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (awaiting === undefined) {
      return;
    }
    if (terminalId !== awaiting) {
      setAwaiting(undefined);
      return;
    }
    const timer = window.setTimeout(() => {
      setAwaiting(undefined);
      setProblem("The terminal did not start. Try again.");
    }, OPEN_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [awaiting, terminalId]);

  const send = useCallback(
    async (command: OutgoingCommand, what: "opening" | "closing") => {
      setBusy(what);
      setProblem(null);
      const before = terminalId;
      const outcome = await issue(command);
      setBusy(null);
      setProblem(outcomeProblem(outcome));
      if (what === "opening" && outcome.kind === "acknowledged") {
        setAwaiting(before);
      }
    },
    [issue, terminalId],
  );

  const openTerminal = () => {
    void send(terminalOpenCommand(newId(), { rows: 24, cols: 80 }), "opening");
  };

  const closeTerminal = () => {
    if (terminalId !== null) {
      void send(terminalCloseCommand(newId(), terminalId, archived), "closing");
    }
  };

  const showHere = () => {
    const current = client.current;
    const mounted = emulator.current;
    if (current !== null && mounted !== null) {
      setDetached(null);
      if (current.attach(mounted.term.rows, mounted.term.cols)) {
        setAttachedId(terminalId);
      }
    }
  };

  // The screen takes keys once its emulator has loaded and attached; until
  // then a key would land nowhere, so the pane does not yet say it runs.
  const ready = open && shown === terminalId && attachedId === terminalId && !loadFailed;
  const status = open
    ? !ready
      ? "Connecting to the terminal…"
      : detached !== null
        ? DETACH_WORDS[detached]
        : "Running: a login shell as the agent's user."
    : busy === "opening" || awaiting !== undefined
      ? "Opening a terminal…"
      : (ended ?? NO_TERMINAL);
  // An ended terminal's screen stays only in the pane that drew it.
  const keepScreen = open || (shown !== null && shown === terminalId);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="panel-terminal">
      <div
        className={cn(
          "flex flex-col gap-2",
          // With no screen to show, the pane is its words and one button, in the middle.
          keepScreen
            ? "px-4 pt-4 pb-2"
            : "min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 pt-6 pb-16 text-center",
        )}
        data-idle={keepScreen ? "false" : "true"}
      >
        {keepScreen ? null : (
          <span className={PANE_EMPTY_MARK} aria-hidden="true">
            <SquareTerminal />
          </span>
        )}
        <div
          className={cn(
            "flex items-center gap-2",
            keepScreen ? "flex-wrap" : "max-w-xs flex-col gap-1.5",
          )}
        >
          <span className="font-medium text-[14px] text-text">Terminal</span>
          {/* Idle, "no terminal is open" is what the pane already shows; only news is said. */}
          <p
            role="status"
            aria-live="polite"
            data-testid="terminal-status"
            className={cn(
              keepScreen ? "min-w-0 flex-1 text-[12px]" : "text-[13px]",
              !keepScreen && status === NO_TERMINAL ? "sr-only" : "",
              ready && detached === null ? TONE_TEXT_CLASS.positive : "text-muted-foreground",
            )}
          >
            {status}
          </p>
          {keepScreen ? null : (
            <p
              id={hintId}
              className="text-[13px] text-muted-foreground leading-5"
              data-testid="terminal-hint"
            >
              A shell in the sandbox, as the agent's user. It can do what the agent can, and nothing
              more.
            </p>
          )}
          {open ? (
            <button
              ref={closeButton}
              type="button"
              data-testid="terminal-close"
              disabled={busy !== null}
              onClick={closeTerminal}
              className={cn(ROW_ACTION, "border border-border text-text")}
            >
              {busy === "closing" ? "Closing…" : "Close terminal"}
            </button>
          ) : (
            <button
              type="button"
              data-testid="terminal-open"
              disabled={blocker !== null || busy !== null || awaiting !== undefined}
              aria-describedby={blocker === null ? undefined : `${hintId}-blocker`}
              onClick={openTerminal}
              className={
                keepScreen
                  ? cn(ROW_ACTION, "border border-border text-text")
                  : cn(PANE_EMPTY_ACTION, "mt-2.5")
              }
            >
              {ended === null ? "Open a terminal" : "Open a new terminal"}
            </button>
          )}
        </div>
        {open && detached === "attached_elsewhere" ? (
          <button
            type="button"
            data-testid="terminal-show-here"
            onClick={showHere}
            className={cn(ROW_ACTION, "self-start border border-border text-text")}
          >
            Show it here
          </button>
        ) : null}
        {!open && blocker !== null ? (
          <p
            id={`${hintId}-blocker`}
            data-testid="terminal-blocker"
            className="text-[12px] text-faint"
          >
            {blocker}
          </p>
        ) : null}
        {problem === null ? null : (
          <p
            role="alert"
            data-testid="terminal-problem"
            className={cn("text-[12px]", TONE_TEXT_CLASS.danger)}
          >
            {problem}
          </p>
        )}
        {notice === null ? null : (
          <p role="status" data-testid="terminal-notice" className="text-[12px] text-caution">
            {NOTICE_WORDS[notice]}
          </p>
        )}
        {loadFailed ? (
          <p role="alert" className={cn("text-[12px]", TONE_TEXT_CLASS.danger)}>
            The terminal could not load. Reload the page to try again.
          </p>
        ) : null}
        {keepScreen ? (
          <p id={hintId} className="text-[12px] text-faint" data-testid="terminal-hint">
            {open
              ? "Shift+Esc leaves the terminal. Anything running as the agent can read what you type here and draw on this screen."
              : "A shell in the sandbox, as the agent's user. It can do what the agent can, and nothing more."}
          </p>
        ) : null}
      </div>
      <div
        ref={container}
        data-testid="terminal-screen"
        data-ready={ready ? "true" : "false"}
        aria-describedby={hintId}
        hidden={!keepScreen}
        className="mx-3 mb-3 min-h-0 flex-1 overflow-hidden rounded-lg border border-border-soft bg-surface p-2"
      />
    </div>
  );
}
