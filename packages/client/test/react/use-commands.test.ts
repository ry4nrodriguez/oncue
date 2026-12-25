// @vitest-environment jsdom
/**
 * The command hooks' use of their ports: the answer's deadline runs on the
 * platform's timers and a retry id comes from its id generator. The web
 * app's suite (`apps/web/src/features/session/use-commands.test.tsx`) covers
 * the outcomes themselves through the browser's implementations.
 */
import type { CommandId, SessionView } from "@oncue/protocol";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ANSWER_TIMEOUT_MS, cancelRunCommand, type SendResult } from "../../src";
import type { Timers } from "../../src/ports";
import { useCommandAction, useCommands } from "../../src/react";

afterEach(cleanup);

const RUN = { runId: "run_1" as never, state: "running" as const };
const NONE: SessionView["commands"] = new Map();

function timers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const port: Timers = {
    setTimer: (run) => {
      pending.set(next, run);
      next += 1;
      return next - 1;
    },
    clearTimer: (timer) => {
      pending.delete(timer as number);
    },
  };
  return { port, pending };
}

function answered(commandId: string): SessionView["commands"] {
  return new Map([
    [
      commandId as CommandId,
      {
        commandId: commandId as CommandId,
        commandType: "run.cancel",
        state: "acknowledged",
        acceptedBy: "control_plane",
        rejection: null,
        at: "2026-10-04T00:00:00.000Z",
      },
    ],
  ]) as unknown as SessionView["commands"];
}

describe("useCommands through its ports", () => {
  it("starts the answer's deadline on the platform's timer and clears it on the answer", async () => {
    const clock = timers();
    const delays: number[] = [];
    const port: Timers = {
      setTimer: (run, ms) => {
        delays.push(ms);
        return clock.port.setTimer(run, ms);
      },
      clearTimer: clock.port.clearTimer,
    };
    const send = (_command: unknown, options: { onSent?: () => void } = {}): SendResult => {
      options.onSent?.();
      return "sent";
    };
    const hook = renderHook(
      ({ commands }) =>
        useCommands(commands, send, () => false, { timers: port, newId: () => "unused" }),
      { initialProps: { commands: NONE } },
    );
    let issued: ReturnType<typeof hook.result.current.issue> | undefined;
    act(() => {
      issued = hook.result.current.issue(cancelRunCommand(RUN, "cmd_1"));
    });
    expect(delays).toEqual([ANSWER_TIMEOUT_MS]);
    expect(clock.pending.size).toBe(1);

    hook.rerender({ commands: answered("cmd_1") });
    await expect(issued?.outcome).resolves.toEqual({ kind: "acknowledged" });
    expect(clock.pending.size).toBe(0);
  });

  it("calls a command unanswered when the platform's timer fires first", async () => {
    const clock = timers();
    const send = (_command: unknown, options: { onSent?: () => void } = {}): SendResult => {
      options.onSent?.();
      return "sent";
    };
    const hook = renderHook(() =>
      useCommands(NONE, send, () => false, { timers: clock.port, newId: () => "unused" }),
    );
    let issued: ReturnType<typeof hook.result.current.issue> | undefined;
    act(() => {
      issued = hook.result.current.issue(cancelRunCommand(RUN, "cmd_1"));
    });
    act(() => [...clock.pending.values()][0]?.());
    await expect(issued?.outcome).resolves.toEqual({ kind: "unanswered" });
  });

  it("mints an action's command id from the platform, and keeps it for a retry until an answer", async () => {
    const clock = timers();
    const minted = ["id_1", "id_2"];
    const send = (_command: unknown, options: { onSent?: () => void } = {}): SendResult => {
      options.onSent?.();
      return "sent";
    };
    const hook = renderHook(() =>
      useCommands(NONE, send, () => false, {
        timers: clock.port,
        newId: () => minted.shift() ?? "none",
      }),
    );
    expect(hook.result.current.commandIdFor("stop")).toBe("id_1");
    expect(hook.result.current.commandIdFor("stop")).toBe("id_1");
    hook.result.current.settleAction("stop", "id_1", false);
    expect(hook.result.current.commandIdFor("stop")).toBe("id_2");

    // Unmounting clears the platform's timers, so nothing resolves afterwards.
    act(() => {
      hook.result.current.issue(cancelRunCommand(RUN, "cmd_9"));
    });
    expect(clock.pending.size).toBe(1);
    hook.unmount();
    expect(clock.pending.size).toBe(0);
  });
});

describe("useCommandAction", () => {
  it("is busy while the command is out and says what failed", async () => {
    const hook = renderHook(() => useCommandAction("run_1"));
    let finish: (value: { kind: "not_sent" }) => void = () => {};
    let running: Promise<unknown> | undefined;
    act(() => {
      running = hook.result.current.run(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    });
    expect(hook.result.current.busy).toBe(true);
    await act(async () => {
      finish({ kind: "not_sent" });
      await running;
    });
    expect(hook.result.current.busy).toBe(false);
    expect(hook.result.current.problem).toBe(
      "Not sent: OnCue is reconnecting. Try again in a moment.",
    );
  });
});
