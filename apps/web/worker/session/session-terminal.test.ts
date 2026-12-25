/**
 * The owner's terminal at the object (records 01, 02, and 13): the open and
 * close commands, the bridge's reports, and the relay between the bridge and
 * the one attached browser, with its bounds. What the relay reads and writes
 * per frame is `session-read-cost.test.ts`'s.
 */

import { runInDurableObject } from "cloudflare:test";
import { encodeTerminalFrame, TERMINAL_LIMITS } from "@oncue/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  type ClientSocket,
  eventsOfType,
  OWNER_USER_ID,
  openClient,
  registerSessionWorlds,
  type SessionWorld,
  sessionOnRealDriver,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import {
  bridgeTerminal,
  openedTerminal,
  terminalCommand,
  terminalWorld,
} from "../test/terminal-world";
import { MAX_TERMINAL_REFUSALS, TERMINAL_START_TIMEOUT_MS } from "./object/terminal";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

async function attach(
  client: ClientSocket,
  terminalId: string,
  viewerId = "v1",
  resumeFrom: number | null = null,
) {
  await client.raw(
    encodeTerminalFrame({
      type: "terminal.attach",
      terminalId,
      viewerId,
      rows: 30,
      cols: 100,
      resumeFrom,
    }),
  );
}

function output(terminalId: string, offset: number, text: string) {
  return {
    type: "terminal.output",
    terminalId,
    offset,
    data: btoa(text),
  };
}

async function rejections(world: SessionWorld): Promise<Array<Record<string, unknown>>> {
  return (await eventsOfType(world.stub, "command.rejected")).map(
    (event) => event.payload as Record<string, unknown>,
  );
}

describe("opening a terminal", () => {
  it("records the open once the bridge says it started, with the size asked", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_open");
    const terminalId = await openedTerminal(world, bridge, client);
    expect(bridgeTerminal(bridge, "open")[0]).toMatchObject({ rows: 24, cols: 80 });
    const opened = await eventsOfType(world.stub, "terminal.opened");
    expect(opened.map((event) => event.payload)).toEqual([{ terminalId, rows: 24, cols: 80 }]);
    // The command was acknowledged by the object itself.
    const acks = await eventsOfType(world.stub, "command.acknowledged");
    expect(
      acks.some((event) => (event.payload as { commandId: string }).commandId === "cmd_term_open"),
    ).toBe(true);
  });

  it("answers a replayed open with its first answer and sends the bridge nothing more", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_replay");
    await openedTerminal(world, bridge, client);
    await client.send(terminalCommand("terminal.open", "cmd_term_open", { rows: 24, cols: 80 }));
    expect(bridgeTerminal(bridge, "open")).toHaveLength(1);
    expect(await rejections(world)).toEqual([]);
  });

  it("gives another user no socket, so nothing of theirs reaches the terminal", async () => {
    const { world, bridge } = await terminalWorld("sess_term_owner");
    const response = await world.stub.fetch(
      new Request(`https://do/ws/sessions/${world.sessionId}/client?after=0`, {
        headers: { Upgrade: "websocket", "x-oncue-user-id": "user_intruder" },
      }),
    );
    const socket = response.webSocket as WebSocket;
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    socket.accept();
    socket.send(
      JSON.stringify(terminalCommand("terminal.open", "cmd_term_x", { rows: 1, cols: 1 })),
    );
    expect(await closed).toBe(4403);
    expect(bridgeTerminal(bridge)).toEqual([]);
  });

  it("refuses a second open while one is open, and an open past a sandbox's twenty", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_two");
    await openedTerminal(world, bridge, client);
    await client.send(terminalCommand("terminal.open", "cmd_term_second", { rows: 24, cols: 80 }));
    expect(await rejections(world)).toEqual([
      expect.objectContaining({
        commandId: "cmd_term_second",
        reason: "unsupported",
        detail: "A terminal is already open in this sandbox.",
      }),
    ]);
    await runInDurableObject(world.stub, (_instance, state) => {
      for (let i = 0; i < TERMINAL_LIMITS.opensPerGeneration; i += 1) {
        state.storage.sql.exec(
          "INSERT INTO terminal (terminal_id, generation, state, opened_by, rows, cols, requested_at) VALUES (?, 1, 'closed', 'user_1', 24, 80, ?)",
          `old_${i}`,
          WORLD_TIME,
        );
      }
      state.storage.sql.exec("UPDATE terminal SET state = 'closed' WHERE state != 'closed'");
    });
    await client.send(terminalCommand("terminal.open", "cmd_term_21", { rows: 24, cols: 80 }));
    expect((await rejections(world)).at(-1)).toMatchObject({
      commandId: "cmd_term_21",
      detail: expect.stringContaining("terminals"),
    });
  });

  it("refuses an open on a bridge whose image has no terminal", async () => {
    const { world, client } = await terminalWorld("sess_term_old_image", ["model_switch"]);
    await client.send(terminalCommand("terminal.open", "cmd_term_old", { rows: 24, cols: 80 }));
    expect((await rejections(world))[0]).toMatchObject({
      reason: "unsupported",
      detail: expect.stringContaining("image with no terminal"),
    });
  });

  it("refuses an open with no sandbox running", async () => {
    const world = await sessionOnRealDriver("sess_term_no_sandbox");
    const client = await openClient(world);
    await client.send(terminalCommand("terminal.open", "cmd_term_none", { rows: 24, cols: 80 }));
    expect((await rejections(world))[0]).toMatchObject({
      reason: "unsupported",
      detail: "The terminal opens in a running sandbox, and none is running now.",
    });
  });

  it("refuses every open when the operator turned terminals off", async () => {
    const { world, client } = await terminalWorld("sess_term_off");
    await runInDurableObject(world.stub, (instance) => {
      (instance as unknown as { env: Record<string, unknown> }).env = {
        ...(instance as unknown as { env: Record<string, unknown> }).env,
        ONCUE_TERMINAL: "off",
      };
    });
    await client.send(terminalCommand("terminal.open", "cmd_term_off", { rows: 24, cols: 80 }));
    expect((await rejections(world))[0]).toMatchObject({
      detail: "Terminals are turned off on this deployment.",
    });
  });

  it("closes the terminal as failed when the bridge could not start it", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_failed");
    await client.send(terminalCommand("terminal.open", "cmd_term_fail", { rows: 24, cols: 80 }));
    await waitFor(() => bridgeTerminal(bridge, "open").length === 1, "the open");
    const terminalId = String(bridgeTerminal(bridge, "open")[0]?.terminalId);
    bridge.send({ type: "terminal.failed", terminalId, reason: "refused" });
    await waitFor(
      async () => (await eventsOfType(world.stub, "terminal.closed")).length === 1,
      "terminal.closed",
    );
    expect((await eventsOfType(world.stub, "terminal.closed"))[0]?.payload).toEqual({
      terminalId,
      reason: "failed_to_start",
      exitCode: null,
      signal: null,
    });
    expect(await eventsOfType(world.stub, "terminal.opened")).toEqual([]);
  });

  it("takes a start the bridge never answered as failed, so a new open may go", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_stale");
    await client.send(terminalCommand("terminal.open", "cmd_term_stale", { rows: 24, cols: 80 }));
    await waitFor(() => bridgeTerminal(bridge, "open").length === 1, "the open");
    await client.send(terminalCommand("terminal.open", "cmd_term_soon", { rows: 24, cols: 80 }));
    expect((await rejections(world))[0]).toMatchObject({
      detail: "A terminal is already starting.",
    });
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE terminal SET requested_at = ?",
        new Date(Date.now() - TERMINAL_START_TIMEOUT_MS - 1000).toISOString(),
      );
    });
    await client.send(terminalCommand("terminal.open", "cmd_term_later", { rows: 24, cols: 80 }));
    await waitFor(() => bridgeTerminal(bridge, "open").length === 2, "the second open");
  });
});

describe("the bridge's reports", () => {
  it("refuses a report for a terminal the object never opened, and closes a bridge that keeps sending them", async () => {
    const { bridge } = await terminalWorld("sess_term_forged");
    for (let i = 0; i <= MAX_TERMINAL_REFUSALS; i += 1) {
      bridge.send({ type: "terminal.started", terminalId: `forged_${i}` });
    }
    await waitFor(() => bridge.client.readyState !== WebSocket.OPEN, "the bridge socket's close");
  });

  it("records the shell's own exit, and ignores one after the owner's close", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_exit");
    const terminalId = await openedTerminal(world, bridge, client);
    bridge.send({ type: "terminal.exited", terminalId, exitCode: 3, signal: null });
    await waitFor(
      async () => (await eventsOfType(world.stub, "terminal.closed")).length === 1,
      "terminal.closed",
    );
    bridge.send({ type: "terminal.exited", terminalId, exitCode: 0, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const closed = await eventsOfType(world.stub, "terminal.closed");
    expect(closed.map((event) => event.payload)).toEqual([
      { terminalId, reason: "exited", exitCode: 3, signal: null },
    ]);
  });
});

describe("relaying", () => {
  it("relays output to the attached browser and its input, resizes, and acks to the bridge", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_relay");
    const terminalId = await openedTerminal(world, bridge, client);
    await attach(client, terminalId);
    await waitFor(() => bridgeTerminal(bridge, "attach").length === 1, "the attach");
    expect(bridgeTerminal(bridge, "attach")[0]).toMatchObject({
      terminalId,
      viewerId: "v1",
      rows: 30,
      cols: 100,
      resumeFrom: null,
    });
    bridge.send({ type: "terminal.reset", terminalId, offset: 0 });
    bridge.send(output(terminalId, 0, "$ "));
    await waitFor(
      () => client.received.some((frame) => frame.type === "terminal.output"),
      "output at the browser",
    );
    // The committed `terminal.opened` reached the browser as any event does; the frames follow it.
    const frames = client.received.filter(
      (frame) => String(frame.type).startsWith("terminal.") && frame.sessionSequence === undefined,
    );
    expect(frames).toEqual([
      { type: "terminal.reset", terminalId, offset: 0 },
      output(terminalId, 0, "$ "),
    ]);
    await client.raw(encodeTerminalFrame({ type: "terminal.input", terminalId, data: "ls\r" }));
    await client.raw(
      encodeTerminalFrame({ type: "terminal.resize", terminalId, rows: 40, cols: 120 }),
    );
    await client.raw(encodeTerminalFrame({ type: "terminal.ack", terminalId, offset: 2 }));
    await waitFor(() => bridgeTerminal(bridge, "ack").length === 1, "the ack");
    expect(bridgeTerminal(bridge, "input")[0]).toMatchObject({ terminalId, data: "ls\r" });
    expect(bridgeTerminal(bridge, "resize")[0]).toMatchObject({ rows: 40, cols: 120 });
    expect(bridgeTerminal(bridge, "ack")[0]).toMatchObject({ offset: 2 });
  });

  it("sends nothing for a terminal a socket is not attached to, or one that is closed", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_unattached");
    const terminalId = await openedTerminal(world, bridge, client);
    await client.raw(encodeTerminalFrame({ type: "terminal.input", terminalId, data: "whoami\r" }));
    await attach(client, terminalId);
    await client.raw(
      encodeTerminalFrame({ type: "terminal.input", terminalId: "other", data: "x" }),
    );
    await client.send(terminalCommand("terminal.close", "cmd_term_close", { terminalId }));
    await client.raw(encodeTerminalFrame({ type: "terminal.input", terminalId, data: "after\r" }));
    expect(bridgeTerminal(bridge, "input")).toEqual([]);
    expect(bridgeTerminal(bridge, "close")).toHaveLength(1);
    // An attach to the closed terminal is refused in words.
    await attach(client, terminalId, "v2");
    expect(client.received.at(-1)).toEqual({
      type: "terminal.detached",
      terminalId,
      reason: "not_open",
    });
  });

  it("gives the terminal to the newest attach, and tells the one it took it from", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_takeover");
    const terminalId = await openedTerminal(world, bridge, client);
    await attach(client, terminalId, "v1");
    const second = await openClient(world);
    await attach(second, terminalId, "v2");
    expect(client.received.at(-1)).toEqual({
      type: "terminal.detached",
      terminalId,
      reason: "attached_elsewhere",
    });
    bridge.send(output(terminalId, 0, "only v2"));
    await waitFor(
      () => second.received.some((frame) => frame.type === "terminal.output"),
      "output at the second browser",
    );
    expect(client.received.some((frame) => frame.type === "terminal.output")).toBe(false);
  });

  it("does not relay what a bridge sends past twice its window", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_window");
    const terminalId = await openedTerminal(world, bridge, client);
    await attach(client, terminalId);
    const chunk = "a".repeat(30_000);
    let offset = 0;
    for (let i = 0; i < 12; i += 1) {
      bridge.send(output(terminalId, offset, chunk));
      offset += chunk.length;
    }
    await waitFor(
      () => client.received.filter((frame) => frame.type === "terminal.output").length >= 8,
      "the frames within the bound",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const relayed = client.received.filter((frame) => frame.type === "terminal.output").length;
    expect(relayed * chunk.length).toBeLessThanOrEqual(TERMINAL_LIMITS.objectInFlightBytes);
  });

  it("closes the terminal of a bridge that floods past the bounds three windows running", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_flood");
    const terminalId = await openedTerminal(world, bridge, client);
    // Nobody is attached: every output frame is one the object drops, and
    // a window of more than 64 drops is a strike.
    const flood = async (): Promise<void> => {
      for (let i = 0; i < 70; i += 1) {
        bridge.send(output(terminalId, i, "x"));
      }
      // Every frame of this window handled before the next one starts.
      await waitFor(
        () =>
          runInDurableObject(world.stub, (instance, state) =>
            state
              .getWebSockets("bridge")
              .some((ws) => (instance.terminalMemory.bridgeMeters.get(ws)?.drops ?? 0) >= 70),
          ),
        "the window's frames",
      );
    };
    await flood();
    expect(await eventsOfType(world.stub, "terminal.closed")).toEqual([]);
    // Two more windows, as ten seconds each would bring them.
    for (let window = 0; window < 2; window += 1) {
      await runInDurableObject(world.stub, (instance, state) => {
        const meters = instance.terminalMemory.bridgeMeters;
        for (const ws of state.getWebSockets("bridge")) {
          const meter = meters.get(ws);
          if (meter !== undefined) {
            meter.windowStart -= TERMINAL_LIMITS.objectWindowMs;
            // So the wait below sees the next window's drops, not this one's.
            meter.drops = 0;
          }
        }
      });
      await flood();
    }
    await waitFor(
      async () => (await eventsOfType(world.stub, "terminal.closed")).length === 1,
      "terminal.closed",
    );
    expect((await eventsOfType(world.stub, "terminal.closed"))[0]?.payload).toMatchObject({
      terminalId,
      reason: "rate_exceeded",
    });
    expect(bridgeTerminal(bridge, "close")).toHaveLength(1);
    expect(client.received.some((frame) => frame.type === "terminal.output")).toBe(false);
  });
});

describe("the sandbox stopping", () => {
  it("closes the terminal as the stop begins", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_stop");
    const terminalId = await openedTerminal(world, bridge, client);
    await runInDurableObject(world.stub, (instance) =>
      instance.stopSandbox({ requestedByUserId: OWNER_USER_ID, modalCredential: null }),
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "terminal.closed")).length === 1,
      "terminal.closed",
    );
    expect((await eventsOfType(world.stub, "terminal.closed"))[0]?.payload).toMatchObject({
      terminalId,
      reason: "sandbox_stopping",
    });
    expect(bridgeTerminal(bridge, "close")).toHaveLength(1);
  });
});

describe("sockets closing", () => {
  it("lets the bridge's terminal run detached when the browser's socket closes", async () => {
    const { world, bridge, client } = await terminalWorld("sess_term_socket_close");
    const terminalId = await openedTerminal(world, bridge, client);
    await attach(client, terminalId, "v9");
    await runInDurableObject(world.stub, (instance) => instance.webSocketClose(client.server()));
    expect(bridgeTerminal(bridge, "detach")).toEqual([
      expect.objectContaining({ terminalId, viewerId: "v9" }),
    ]);
  });
});
