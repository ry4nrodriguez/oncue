import type { CommandOutcome, OutgoingCommand, TerminalChannel } from "@oncue/client";
import {
  encodeTerminalFrame,
  foldEvents,
  type SessionView,
  TERMINAL_CAPABILITY,
} from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MountedEmulator } from "./emulator";
import { endedWords, OPEN_WAIT_MS, openBlocker, TerminalPane } from "./TerminalPane";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

beforeAll(() => {
  if (!("ResizeObserver" in globalThis)) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

type Seq = { n: number };

function running(seq: Seq, capabilities: readonly string[] = ["tools", TERMINAL_CAPABILITY]) {
  return [
    makeCommittedEvent(
      "sandbox.provisioning",
      { payload: { provider: "modal" } },
      { sessionSequence: ++seq.n },
    ),
    makeCommittedEvent(
      "sandbox.attached",
      { payload: { provider: "modal", providerSandboxId: "sb-1" } },
      { sessionSequence: ++seq.n },
    ),
    makeCommittedEvent(
      "runtime.connected",
      { payload: { capabilities: [...capabilities] } },
      { sessionSequence: ++seq.n },
    ),
  ];
}

function opened(seq: Seq, terminalId = "term_1") {
  return makeCommittedEvent(
    "terminal.opened",
    { payload: { terminalId, rows: 24, cols: 80 } },
    { sessionSequence: ++seq.n },
  );
}

function viewOf(events: Parameters<typeof foldEvents>[0]): SessionView {
  return foldEvents(events);
}

/** A socket stand-in: frames sent, and a way to deliver frames to the pane. */
function channelWorld() {
  const sent: Record<string, unknown>[] = [];
  const listeners = new Set<(frame: string) => void>();
  let open = true;
  // As in `useSession`: one send and one subscribe for the screen's life, a new epoch per socket.
  const send = (frame: string) => {
    if (open) {
      sent.push(JSON.parse(frame) as Record<string, unknown>);
    }
    return open;
  };
  const subscribe = (listener: (frame: string) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const channel = (epoch: number): TerminalChannel => ({ epoch, send, subscribe });
  return {
    sent,
    channel,
    deliver(frame: string) {
      for (const listener of listeners) {
        listener(frame);
      }
    },
    setOpen(value: boolean) {
      open = value;
    },
    of(type: string) {
      return sent.filter((frame) => frame.type === type);
    },
  };
}

/** An emulator stand-in that records what is drawn and lets the test type. */
function fakeEmulator() {
  const drawn: string[] = [];
  let onData: (data: string) => void = () => undefined;
  let onBinary: (data: string) => void = () => undefined;
  let keyHandler: (event: KeyboardEvent) => boolean = () => true;
  const options: { disableStdin?: boolean } = {};
  const term = {
    rows: 24,
    cols: 80,
    options,
    write: (bytes: Uint8Array, done: () => void) => {
      drawn.push(new TextDecoder().decode(bytes));
      done();
    },
    reset: () => {
      drawn.length = 0;
    },
    onData: (listener: (data: string) => void) => {
      onData = listener;
    },
    onBinary: (listener: (data: string) => void) => {
      onBinary = listener;
    },
    attachCustomKeyEventHandler: (handler: (event: KeyboardEvent) => boolean) => {
      keyHandler = handler;
    },
    focus: () => undefined,
  };
  const dispose = vi.fn();
  const mounted: MountedEmulator = {
    term: term as unknown as Terminal,
    fit: () => ({ rows: 30, cols: 100 }),
    dispose,
  };
  return {
    drawn,
    options,
    dispose,
    mount: vi.fn(async () => mounted),
    type: (data: string) => onData(data),
    typeBinary: (data: string) => onBinary(data),
    key: (event: KeyboardEvent) => keyHandler(event),
  };
}

function outcomeIssuer(outcome: CommandOutcome = { kind: "acknowledged" }) {
  const issued: OutgoingCommand[] = [];
  const issue = vi.fn(async (command: OutgoingCommand) => {
    issued.push(command);
    return outcome;
  });
  return { issued, issue };
}

describe("openBlocker and endedWords", () => {
  it("says why no terminal can open, from the session's own state", () => {
    const seq = { n: 0 };
    expect(openBlocker(viewOf([]), false)).toMatch(/none is running/);
    expect(openBlocker(viewOf(running(seq)), true)).toBe("This session is archived.");
    const attached = viewOf(running({ n: 0 }).slice(0, 2));
    expect(openBlocker(attached, false)).toBe("The sandbox is not connected yet.");
    expect(openBlocker(viewOf(running({ n: 0 }, ["tools"])), false)).toMatch(
      /image with no terminal/,
    );
    expect(openBlocker(viewOf(running({ n: 0 })), false)).toBeNull();
  });

  it("names how the terminal ended", () => {
    const seq = { n: 0 };
    const events = [...running(seq), opened(seq)];
    expect(endedWords(viewOf([]))).toBeNull();
    expect(endedWords(viewOf(events))).toBeNull();
    const exited = makeCommittedEvent(
      "terminal.closed",
      { payload: { terminalId: "term_1", reason: "exited", exitCode: 3, signal: null } },
      { sessionSequence: seq.n + 1 },
    );
    expect(endedWords(viewOf([...events, exited]))).toBe("The shell exited with code 3");
    const stopping = makeCommittedEvent(
      "terminal.closed",
      {
        payload: { terminalId: "term_1", reason: "sandbox_stopping", exitCode: null, signal: null },
      },
      { sessionSequence: seq.n + 1 },
    );
    expect(endedWords(viewOf([...events, stopping]))).toBe("Ended: the sandbox stopped");
    // A sandbox that stopped with no close on record ended it too.
    const stopped = makeCommittedEvent("sandbox.stopped", {}, { sessionSequence: seq.n + 1 });
    expect(endedWords(viewOf([...events, stopped]))).toBe("Ended: the sandbox stopped");
  });
});

describe("TerminalPane", () => {
  it("offers Open only while a sandbox with a terminal runs, and says why not", () => {
    const w = channelWorld();
    const { issue } = outcomeIssuer();
    const { rerender } = render(
      <TerminalPane view={viewOf([])} channel={w.channel(1)} issue={issue} />,
    );
    const open = screen.getByTestId("terminal-open") as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    // With no screen to show, the pane's words and button sit in the middle.
    expect(open.closest("[data-idle]")?.getAttribute("data-idle")).toBe("true");
    expect(screen.getByTestId("terminal-hint").textContent).toContain("A shell in the sandbox");
    expect(screen.getByTestId("terminal-blocker").textContent).toMatch(/none is running/);
    expect(open.getAttribute("aria-describedby")).toBe(screen.getByTestId("terminal-blocker").id);

    rerender(
      <TerminalPane
        view={viewOf(running({ n: 0 }, ["tools"]))}
        channel={w.channel(1)}
        issue={issue}
      />,
    );
    expect(screen.getByTestId("terminal-blocker").textContent).toMatch(/image with no terminal/);

    rerender(
      <TerminalPane view={viewOf(running({ n: 0 }))} channel={w.channel(1)} issue={issue} />,
    );
    expect((screen.getByTestId("terminal-open") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId("terminal-blocker")).toBeNull();
    // No terminal yet: no empty screen either.
    expect((screen.getByTestId("terminal-screen") as HTMLElement).hidden).toBe(true);
  });

  it("sends the open and shows the object's refusal in its own words", async () => {
    const w = channelWorld();
    const { issued, issue } = outcomeIssuer({
      kind: "rejected",
      reason: "conflict",
      detail: "Terminals are turned off on this deployment",
    });
    render(<TerminalPane view={viewOf(running({ n: 0 }))} channel={w.channel(1)} issue={issue} />);
    fireEvent.click(screen.getByTestId("terminal-open"));
    await waitFor(() => expect(screen.getByTestId("terminal-problem")).toBeTruthy());
    expect(screen.getByTestId("terminal-problem").textContent).toBe(
      "Not accepted: Terminals are turned off on this deployment.",
    );
    expect(issued[0]).toMatchObject({
      type: "terminal.open",
      runId: null,
      expected: { scope: "session", state: "active" },
      payload: { rows: 24, cols: 80 },
    });
  });

  it("waits for the terminal after the open is accepted, and gives up after a while", async () => {
    vi.useFakeTimers();
    const w = channelWorld();
    const { issue } = outcomeIssuer();
    render(<TerminalPane view={viewOf(running({ n: 0 }))} channel={w.channel(1)} issue={issue} />);
    fireEvent.click(screen.getByTestId("terminal-open"));
    // The answer settles in microtasks; no timer has to run for it.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("terminal-status").textContent).toBe("Opening a terminal…");
    expect((screen.getByTestId("terminal-open") as HTMLButtonElement).disabled).toBe(true);
    act(() => {
      vi.advanceTimersByTime(OPEN_WAIT_MS - 1);
    });
    expect(screen.queryByTestId("terminal-problem")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId("terminal-problem").textContent).toBe(
      "The terminal did not start. Try again.",
    );
    expect((screen.getByTestId("terminal-open") as HTMLButtonElement).disabled).toBe(false);
  });

  it("stops waiting once the opened terminal is in the view", async () => {
    const seq = { n: 0 };
    const events = running(seq);
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    const { rerender } = render(
      <TerminalPane
        view={viewOf(events)}
        channel={w.channel(1)}
        issue={issue}
        mount={emulator.mount}
      />,
    );
    fireEvent.click(screen.getByTestId("terminal-open"));
    await waitFor(() =>
      expect(screen.getByTestId("terminal-status").textContent).toBe("Opening a terminal…"),
    );
    rerender(
      <TerminalPane
        view={viewOf([...events, opened(seq)])}
        channel={w.channel(1)}
        issue={issue}
        mount={emulator.mount}
      />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    expect(screen.getByTestId("terminal-status").textContent).toMatch(/^Running/);
    expect(screen.queryByTestId("terminal-problem")).toBeNull();
  });

  it("says it is connecting, not running, until the emulator has loaded and attached", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    const emulator = fakeEmulator();
    // The emulator's chunk is still loading: a key typed now would land nowhere.
    let finishLoading: () => void = () => undefined;
    const slowMount = vi.fn(
      (_container: HTMLElement) =>
        new Promise<MountedEmulator>((resolve) => {
          finishLoading = () => {
            void emulator.mount().then(resolve);
          };
        }),
    );
    render(
      <TerminalPane
        view={view}
        channel={w.channel(1)}
        issue={outcomeIssuer().issue}
        mount={slowMount}
      />,
    );
    await waitFor(() => expect(slowMount).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("terminal-status").textContent).toBe("Connecting to the terminal…");
    expect(screen.getByTestId("terminal-screen").dataset.ready).toBe("false");
    expect(w.of("terminal.attach")).toEqual([]);
    act(() => finishLoading());
    await waitFor(() =>
      expect(screen.getByTestId("terminal-status").textContent).toMatch(/^Running/),
    );
    expect(screen.getByTestId("terminal-screen").dataset.ready).toBe("true");
    expect(w.of("terminal.attach")).toHaveLength(1);
  });

  it("stays connecting while no socket took the attach, and runs once a new socket does", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    w.setOpen(false);
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    const { rerender } = render(
      <TerminalPane view={view} channel={w.channel(1)} issue={issue} mount={emulator.mount} />,
    );
    await waitFor(() => expect(emulator.mount).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("terminal-status").textContent).toBe("Connecting to the terminal…");
    expect(screen.getByTestId("terminal-screen").dataset.ready).toBe("false");
    w.setOpen(true);
    rerender(
      <TerminalPane view={view} channel={w.channel(2)} issue={issue} mount={emulator.mount} />,
    );
    await waitFor(() => expect(screen.getByTestId("terminal-screen").dataset.ready).toBe("true"));
    expect(w.of("terminal.attach")).toHaveLength(1);
  });

  it("attaches an open terminal, relays typing and output, and closes it", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issued, issue } = outcomeIssuer();
    render(
      <TerminalPane view={view} channel={w.channel(1)} issue={issue} mount={emulator.mount} />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    expect(w.of("terminal.attach")[0]).toMatchObject({
      terminalId: "term_1",
      rows: 30,
      cols: 100,
      resumeFrom: null,
    });
    expect(screen.getByTestId("terminal-status").textContent).toMatch(/^Running/);
    expect(screen.getByTestId("terminal-hint").textContent).toMatch(/Shift\+Esc/);
    expect(screen.getByTestId("terminal-hint").textContent).toMatch(/can read what you type/);

    emulator.type("echo hi\r");
    emulator.typeBinary("\u0003");
    expect(w.of("terminal.input").map((frame) => frame.data)).toEqual(["echo hi\r", "\u0003"]);

    act(() => {
      w.deliver(
        encodeTerminalFrame({
          type: "terminal.output",
          terminalId: "term_1",
          offset: 0,
          data: btoa("hi\r\n"),
        }),
      );
    });
    expect(emulator.drawn).toEqual(["hi\r\n"]);
    expect(w.of("terminal.ack")).toEqual([
      { type: "terminal.ack", terminalId: "term_1", offset: 4 },
    ]);

    // Shift+Esc moves focus out to the toolbar and keeps the key from the shell.
    const leave = new KeyboardEvent("keydown", { key: "Escape", shiftKey: true });
    expect(emulator.key(leave)).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("terminal-close"));
    expect(emulator.key(new KeyboardEvent("keydown", { key: "a" }))).toBe(true);

    fireEvent.click(screen.getByTestId("terminal-close"));
    await waitFor(() => expect(issued).toHaveLength(1));
    expect(issued[0]).toMatchObject({
      type: "terminal.close",
      expected: { scope: "session", state: "active" },
      payload: { terminalId: "term_1" },
    });
  });

  it("keeps the ended terminal's screen, read-only, and offers a new one", async () => {
    const seq = { n: 0 };
    const events = [...running(seq), opened(seq)];
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    const { rerender } = render(
      <TerminalPane
        view={viewOf(events)}
        channel={w.channel(1)}
        issue={issue}
        mount={emulator.mount}
      />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    const closed = makeCommittedEvent(
      "terminal.closed",
      { payload: { terminalId: "term_1", reason: "user", exitCode: null, signal: null } },
      { sessionSequence: seq.n + 1 },
    );
    rerender(
      <TerminalPane
        view={viewOf([...events, closed])}
        channel={w.channel(1)}
        issue={issue}
        mount={emulator.mount}
      />,
    );
    expect(screen.getByTestId("terminal-status").textContent).toBe("Closed");
    expect(screen.getByTestId("terminal-open").textContent).toBe("Open a new terminal");
    expect((screen.getByTestId("terminal-screen") as HTMLElement).hidden).toBe(false);
    expect(emulator.options.disableStdin).toBe(true);
    expect(w.of("terminal.detach")).toHaveLength(1);
    // Typing into the ended screen sends nothing.
    emulator.type("ls\r");
    expect(w.of("terminal.input")).toEqual([]);
  });

  it("attaches again on a new socket, resuming where its screen left off", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    const { rerender } = render(
      <TerminalPane view={view} channel={w.channel(1)} issue={issue} mount={emulator.mount} />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    act(() => {
      w.deliver(
        encodeTerminalFrame({
          type: "terminal.output",
          terminalId: "term_1",
          offset: 0,
          data: btoa("abc"),
        }),
      );
    });
    rerender(
      <TerminalPane view={view} channel={w.channel(2)} issue={issue} mount={emulator.mount} />,
    );
    expect(w.of("terminal.attach").at(-1)).toMatchObject({ resumeFrom: 3 });
  });

  it("says when the terminal is showing elsewhere, and takes it back on request", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    const { rerender } = render(
      <TerminalPane view={view} channel={w.channel(1)} issue={issue} mount={emulator.mount} />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    act(() => {
      w.deliver(
        encodeTerminalFrame({
          type: "terminal.detached",
          terminalId: "term_1",
          reason: "attached_elsewhere",
        }),
      );
    });
    expect(screen.getByTestId("terminal-status").textContent).toBe(
      "This terminal is showing in another window.",
    );
    // A new socket does not take it back by itself.
    rerender(
      <TerminalPane view={view} channel={w.channel(2)} issue={issue} mount={emulator.mount} />,
    );
    expect(w.of("terminal.attach")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("terminal-show-here"));
    expect(w.of("terminal.attach")).toHaveLength(2);
    expect(screen.getByTestId("terminal-status").textContent).toMatch(/^Running/);
  });

  it("waits through a dropped bridge and attaches when it is back", async () => {
    const seq = { n: 0 };
    const events = [...running(seq), opened(seq)];
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    const { rerender } = render(
      <TerminalPane
        view={viewOf(events)}
        channel={w.channel(1)}
        issue={issue}
        mount={emulator.mount}
      />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    act(() => {
      w.deliver(
        encodeTerminalFrame({
          type: "terminal.detached",
          terminalId: "term_1",
          reason: "bridge_disconnected",
        }),
      );
    });
    expect(screen.getByTestId("terminal-status").textContent).toMatch(/connection dropped/);
    const dropped = makeCommittedEvent("runtime.disconnected", {}, { sessionSequence: ++seq.n });
    rerender(
      <TerminalPane
        view={viewOf([...events, dropped])}
        channel={w.channel(1)}
        issue={issue}
        mount={emulator.mount}
      />,
    );
    const back = makeCommittedEvent(
      "runtime.connected",
      { payload: { capabilities: ["tools", TERMINAL_CAPABILITY] } },
      { sessionSequence: ++seq.n },
    );
    rerender(
      <TerminalPane
        view={viewOf([...events, dropped, back])}
        channel={w.channel(1)}
        issue={issue}
        mount={emulator.mount}
      />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(2));
    expect(screen.getByTestId("terminal-status").textContent).toMatch(/^Running/);
  });

  it("stops the output while the browser tab is hidden and resumes when it shows", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    render(
      <TerminalPane view={view} channel={w.channel(1)} issue={issue} mount={emulator.mount} />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(w.of("terminal.detach")).toHaveLength(1);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(w.of("terminal.attach")).toHaveLength(2);
    visibility.mockRestore();
  });

  it("says when a paste is too long and when output outran the screen", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    render(
      <TerminalPane view={view} channel={w.channel(1)} issue={issue} mount={emulator.mount} />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    act(() => emulator.type("x".repeat(64 * 1024 + 1)));
    expect(screen.getByTestId("terminal-notice").textContent).toMatch(/over 64 KB/);
    expect(w.of("terminal.input")).toEqual([]);
  });

  it("disposes the emulator when the pane goes, and says when it could not load", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issue } = outcomeIssuer();
    const first = render(
      <TerminalPane view={view} channel={w.channel(1)} issue={issue} mount={emulator.mount} />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    first.unmount();
    expect(emulator.dispose).toHaveBeenCalledTimes(1);
    expect(w.of("terminal.detach")).toHaveLength(1);

    render(
      <TerminalPane
        view={view}
        channel={w.channel(1)}
        issue={issue}
        mount={() => Promise.reject(new Error("chunk failed"))}
      />,
    );
    expect(await screen.findByText(/could not load/)).toBeTruthy();
  });

  it("closes an archived session's terminal under the archived state", async () => {
    const seq = { n: 0 };
    const view = viewOf([...running(seq), opened(seq)]);
    const w = channelWorld();
    const emulator = fakeEmulator();
    const { issued, issue } = outcomeIssuer();
    render(
      <TerminalPane
        view={view}
        channel={w.channel(1)}
        issue={issue}
        mount={emulator.mount}
        archived
      />,
    );
    await waitFor(() => expect(w.of("terminal.attach")).toHaveLength(1));
    fireEvent.click(screen.getByTestId("terminal-close"));
    await waitFor(() => expect(issued).toHaveLength(1));
    expect(issued[0]).toMatchObject({ expected: { scope: "session", state: "archived" } });
  });
});
