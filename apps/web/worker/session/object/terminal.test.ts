// Every branch of the object's terminal module, against a host whose sockets
// are fakes and whose storage is a real session object's SQLite. The
// integration and read-cost tests drive the same code through real sockets.

import { runInDurableObject } from "cloudflare:test";
import { encodeTerminalFrame, type ProtocolCommand, TERMINAL_LIMITS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { registerSessionWorlds, stubFor } from "../../test/session-world";
import type { SessionHost } from "./host";
import {
  applyTerminalCommand,
  clientUserIdOf,
  closeTerminalForStop,
  detachClosedSocket,
  MAX_TERMINAL_REFUSALS,
  relayBridgeTerminalFrame,
  relayClientTerminalFrame,
  TERMINAL_START_TIMEOUT_MS,
  TerminalMemory,
  terminalInputAtMs,
  terminalRefusal,
} from "./terminal";
import type { SessionRow } from "./types";

registerSessionWorlds();

const OPEN = 1;
const CLOSED = 3;

class FakeSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  readyState = OPEN;
  closedWith: [number, string] | null = null;
  constructor(
    readonly tags: string[],
    public attachment: unknown,
  ) {}
  deserializeAttachment(): unknown {
    return this.attachment;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }
  close(code: number, reason: string): void {
    this.closedWith = [code, reason];
    this.readyState = CLOSED;
  }
  actions(): unknown[] {
    return this.sent.map((frame) => frame.action ?? frame.type);
  }
}

const SESSION: SessionRow = {
  id: "sess_terminal_unit",
  workspaceId: "ws_1",
  ownerUserId: "user_1",
  state: "active",
  title: null,
  currentRunId: null,
  sandboxGeneration: 1,
  lastRuntimeSequence: null,
};

interface Harness {
  readonly host: SessionHost;
  readonly sockets: FakeSocket[];
  readonly committed: Array<{ type: string; payload: Record<string, unknown> }>;
  readonly sql: SqlStorage;
  readonly env: Record<string, unknown>;
  bridge(options?: { generation?: number | string | null; negotiated?: boolean }): FakeSocket;
  client(attachment?: unknown): FakeSocket;
  row(
    terminalId: string,
    state: string,
    options?: { generation?: number; requestedAt?: string },
  ): void;
  as(ws: FakeSocket): WebSocket;
}

async function withHarness(name: string, test: (h: Harness) => void): Promise<void> {
  await runInDurableObject(stubFor(name), (_instance, state) => {
    const sockets: FakeSocket[] = [];
    const committed: Harness["committed"] = [];
    const env: Record<string, unknown> = {};
    const memory = new TerminalMemory();
    const host = {
      objectCtx: {
        storage: state.storage,
        getTags: (ws: FakeSocket) => ws.tags,
        getWebSockets: (tag: string) => sockets.filter((ws) => ws.tags.includes(tag)),
      },
      objectEnv: env,
      terminalMemory: memory,
      readSession: () => SESSION,
      commitControlEvents: (
        _session: SessionRow,
        events: Array<{ type: string; payload: Record<string, unknown> }>,
        _now: string,
        rows: () => void,
      ) => {
        committed.push(...events);
        rows();
        return [];
      },
    } as unknown as SessionHost;
    const sql = state.storage.sql;
    test({
      host,
      sockets,
      committed,
      sql,
      env,
      bridge(options = {}) {
        const generation = options.generation === undefined ? 1 : options.generation;
        const ws = new FakeSocket(
          generation === null ? ["bridge"] : ["bridge", `gen:${generation}`],
          { origin: "https://x", negotiated: options.negotiated ?? true },
        );
        sockets.push(ws);
        return ws;
      },
      client(attachment = { userId: "user_1", terminal: null }) {
        const ws = new FakeSocket(["client"], attachment);
        sockets.push(ws);
        return ws;
      },
      row(terminalId, rowState, options = {}) {
        sql.exec(
          "INSERT INTO terminal (terminal_id, generation, state, opened_by, rows, cols, requested_at) VALUES (?, ?, ?, 'user_1', 24, 80, ?)",
          terminalId,
          options.generation ?? 1,
          rowState,
          options.requestedAt ?? new Date().toISOString(),
        );
      },
      as: (ws) => ws as unknown as WebSocket,
    });
  });
}

const route = (terminalId: string, generation = 1, markAtMs = 0) => ({
  userId: "user_1",
  terminal: { terminalId, generation, viewerId: "v1", markAtMs },
});

const out = (terminalId: string, offset: number, data = "YWJj") =>
  encodeTerminalFrame({ type: "terminal.output", terminalId, offset, data });

describe("attachments", () => {
  it("reads the user from either shape, and nothing from anything else", async () => {
    await withHarness("terminal_unit_attach", (h) => {
      expect(clientUserIdOf(h.as(h.client("user_1")))).toBe("user_1");
      expect(clientUserIdOf(h.as(h.client({ userId: "user_2", terminal: null })))).toBe("user_2");
      expect(clientUserIdOf(h.as(h.client(null)))).toBeNull();
      expect(clientUserIdOf(h.as(h.client(7)))).toBeNull();
      expect(clientUserIdOf(h.as(h.client({ terminal: null })))).toBeNull();
    });
  });
});

describe("the bridge's output", () => {
  it("is ignored from a socket not negotiated or with no generation", async () => {
    await withHarness("terminal_unit_ignored", (h) => {
      const viewer = h.client(route("t1"));
      relayBridgeTerminalFrame(h.host, h.as(h.bridge({ negotiated: false })), out("t1", 0));
      relayBridgeTerminalFrame(h.host, h.as(h.bridge({ generation: null })), out("t1", 0));
      relayBridgeTerminalFrame(h.host, h.as(h.bridge({ generation: "x" })), out("t1", 0));
      expect(viewer.sent).toEqual([]);
    });
  });

  it("reaches the viewer of the bridge's generation, rebuilt, and not one that is closed", async () => {
    await withHarness("terminal_unit_relay", (h) => {
      const bridge = h.bridge();
      const elsewhere = h.client(route("t1", 2));
      const viewer = h.client(route("t1"));
      relayBridgeTerminalFrame(h.host, h.as(bridge), out("t1", 0, "YQ=="));
      relayBridgeTerminalFrame(h.host, h.as(bridge), out("t1", 1, "YWI="));
      relayBridgeTerminalFrame(
        h.host,
        h.as(bridge),
        encodeTerminalFrame({ type: "terminal.reset", terminalId: "t1", offset: 9 }),
      );
      expect(viewer.sent.map((frame) => frame.offset)).toEqual([0, 1, 9]);
      expect(elsewhere.sent).toEqual([]);
      expect(h.host.terminalMemory.flow.get("t1")).toEqual({ forwarded: 9, acked: 9 });
      viewer.readyState = CLOSED;
      relayBridgeTerminalFrame(h.host, h.as(bridge), out("t1", 9));
      expect(viewer.sent).toHaveLength(3);
    });
  });

  it("drops output past twice the window, and frames past the rate or bytes, without a strike below 64", async () => {
    await withHarness("terminal_unit_bounds", (h) => {
      const bridge = h.bridge();
      const viewer = h.client(route("t1"));
      relayBridgeTerminalFrame(
        h.host,
        h.as(bridge),
        out("t1", TERMINAL_LIMITS.objectInFlightBytes, "YWJj"),
      );
      expect(viewer.sent).toEqual([]);
      const meter = h.host.terminalMemory.bridgeMeters.get(h.as(bridge));
      expect(meter?.drops).toBe(1);
      if (meter !== undefined) {
        meter.frames = TERMINAL_LIMITS.objectFramesPerWindow;
      }
      relayBridgeTerminalFrame(h.host, h.as(bridge), out("t1", 0));
      expect(viewer.sent).toEqual([]);
      if (meter !== undefined) {
        meter.frames = 0;
        meter.bytes = TERMINAL_LIMITS.objectBytesPerWindow;
      }
      relayBridgeTerminalFrame(h.host, h.as(bridge), out("t1", 0));
      expect(viewer.sent).toEqual([]);
      expect(h.committed).toEqual([]);
    });
  });

  it("closes the terminal on the third strike, found by id or by generation, and closes nothing when none is open", async () => {
    await withHarness("terminal_unit_strikes", (h) => {
      h.row("t1", "open");
      const bridge = h.bridge();
      const strikeWindow = (raw: (i: number) => string) => {
        const meter = h.host.terminalMemory.bridgeMeters.get(h.as(bridge));
        if (meter !== undefined) {
          meter.windowStart -= TERMINAL_LIMITS.objectWindowMs;
        }
        for (let i = 0; i < 66; i += 1) {
          relayBridgeTerminalFrame(h.host, h.as(bridge), raw(i));
        }
      };
      strikeWindow((i) => out("t1", i));
      strikeWindow((i) => out("t1", i));
      expect(h.committed).toEqual([]);
      // Garbage counts too, and the third strike finds the open terminal by generation.
      strikeWindow(() => '{"type":"terminal.garbage"}');
      expect(h.committed.map((event) => event.payload)).toEqual([
        { terminalId: "t1", reason: "rate_exceeded", exitCode: null, signal: null },
      ]);
      expect(bridge.actions()).toEqual(["close"]);
      // Three more windows with nothing open: no commit.
      strikeWindow(() => "{");
      strikeWindow(() => "{");
      strikeWindow(() => "{");
      expect(h.committed).toHaveLength(1);
    });
  });
});

describe("the bridge's reports", () => {
  const report = (frame: Record<string, unknown>) => JSON.stringify(frame);

  it("refuses a report for no row or another generation's, and closes the socket past the bound", async () => {
    await withHarness("terminal_unit_refuse", (h) => {
      h.row("other_gen", "starting", { generation: 2 });
      const bridge = h.bridge();
      relayBridgeTerminalFrame(
        h.host,
        h.as(bridge),
        report({ type: "terminal.started", terminalId: "other_gen" }),
      );
      for (let i = 0; i < MAX_TERMINAL_REFUSALS; i += 1) {
        expect(bridge.closedWith).toBeNull();
        relayBridgeTerminalFrame(
          h.host,
          h.as(bridge),
          report({ type: "terminal.started", terminalId: `none_${i}` }),
        );
      }
      expect(bridge.closedWith).toEqual([4001, "terminal report refused"]);
    });
  });

  it("opens a starting terminal, ignores a repeat, and tells the bridge to close one already closed", async () => {
    await withHarness("terminal_unit_started", (h) => {
      h.row("t1", "starting");
      h.row("t2", "closed");
      const bridge = h.bridge();
      relayBridgeTerminalFrame(
        h.host,
        h.as(bridge),
        report({ type: "terminal.started", terminalId: "t1" }),
      );
      relayBridgeTerminalFrame(
        h.host,
        h.as(bridge),
        report({ type: "terminal.started", terminalId: "t1" }),
      );
      relayBridgeTerminalFrame(
        h.host,
        h.as(bridge),
        report({ type: "terminal.started", terminalId: "t2" }),
      );
      expect(h.committed.map((event) => event.type)).toEqual(["terminal.opened"]);
      expect(h.sql.exec("SELECT state FROM terminal WHERE terminal_id = 't1'").one().state).toBe(
        "open",
      );
      expect(bridge.sent).toEqual([{ type: "bridge.terminal", action: "close", terminalId: "t2" }]);
    });
  });

  it("records a failed start, and refuses a failure for a terminal not starting", async () => {
    await withHarness("terminal_unit_failed", (h) => {
      h.row("t1", "starting");
      h.row("t2", "open");
      const bridge = h.bridge();
      relayBridgeTerminalFrame(
        h.host,
        h.as(bridge),
        report({ type: "terminal.failed", terminalId: "t1", reason: "refused" }),
      );
      relayBridgeTerminalFrame(
        h.host,
        h.as(bridge),
        report({ type: "terminal.failed", terminalId: "t2", reason: "refused" }),
      );
      expect(h.committed.map((event) => event.payload.reason)).toEqual(["failed_to_start"]);
      expect(h.host.terminalMemory.refusals.get(h.as(bridge))).toBe(1);
      // A failed start tells the bridge nothing: it reported it.
      expect(bridge.sent).toEqual([]);
    });
  });

  it("records an exit once, letting the viewers go", async () => {
    await withHarness("terminal_unit_exited", (h) => {
      h.row("t1", "open");
      const bridge = h.bridge();
      const viewer = h.client(route("t1"));
      // A viewer whose attachment lost its user is let go without a write.
      const broken = h.client({ terminal: route("t1").terminal });
      const exited = report({
        type: "terminal.exited",
        terminalId: "t1",
        exitCode: 0,
        signal: null,
      });
      relayBridgeTerminalFrame(h.host, h.as(bridge), exited);
      relayBridgeTerminalFrame(h.host, h.as(bridge), exited);
      expect(h.committed.map((event) => event.payload.reason)).toEqual(["exited"]);
      expect(viewer.attachment).toEqual({ userId: "user_1", terminal: null });
      expect(broken.attachment).toEqual({ terminal: route("t1").terminal });
    });
  });
});

describe("the browser's frames", () => {
  const input = (terminalId: string, data = "x") =>
    encodeTerminalFrame({ type: "terminal.input", terminalId, data });

  it("are ignored from a socket with no user, or unparsed", async () => {
    await withHarness("terminal_unit_client_ignored", (h) => {
      const bridge = h.bridge();
      relayClientTerminalFrame(h.host, h.as(h.client(null)), input("t1"));
      relayClientTerminalFrame(h.host, h.as(h.client(route("t1"))), "{");
      expect(bridge.sent).toEqual([]);
    });
  });

  it("go to the bridge only from the socket attached to that terminal", async () => {
    await withHarness("terminal_unit_client_route", (h) => {
      const bridge = h.bridge();
      relayClientTerminalFrame(h.host, h.as(h.client()), input("t1"));
      relayClientTerminalFrame(h.host, h.as(h.client(route("t2"))), input("t1"));
      expect(bridge.sent).toEqual([]);
      const viewer = h.client(route("t1", 1, Date.now()));
      relayClientTerminalFrame(h.host, h.as(viewer), input("t1", "ls\r"));
      relayClientTerminalFrame(
        h.host,
        h.as(viewer),
        encodeTerminalFrame({ type: "terminal.resize", terminalId: "t1", rows: 5, cols: 6 }),
      );
      relayClientTerminalFrame(
        h.host,
        h.as(viewer),
        encodeTerminalFrame({ type: "terminal.ack", terminalId: "t1", offset: 3 }),
      );
      h.host.terminalMemory.flow.set("t1", { forwarded: 10, acked: 0 });
      relayClientTerminalFrame(
        h.host,
        h.as(viewer),
        encodeTerminalFrame({ type: "terminal.ack", terminalId: "t1", offset: 50 }),
      );
      expect(h.host.terminalMemory.flow.get("t1")).toEqual({ forwarded: 10, acked: 10 });
      relayClientTerminalFrame(
        h.host,
        h.as(viewer),
        encodeTerminalFrame({ type: "terminal.detach", terminalId: "t1", viewerId: "v0" }),
      );
      expect(viewer.attachment).toEqual(
        route("t1", 1, (viewer.attachment as ReturnType<typeof route>).terminal.markAtMs),
      );
      relayClientTerminalFrame(
        h.host,
        h.as(viewer),
        encodeTerminalFrame({ type: "terminal.detach", terminalId: "t1", viewerId: "v1" }),
      );
      expect(bridge.actions()).toEqual(["input", "resize", "ack", "ack", "detach"]);
      expect(viewer.attachment).toEqual({ userId: "user_1", terminal: null });
    });
  });

  it("tell the browser when its bridge is gone", async () => {
    await withHarness("terminal_unit_no_bridge", (h) => {
      const viewer = h.client(route("t1"));
      relayClientTerminalFrame(h.host, h.as(viewer), input("t1"));
      expect(viewer.sent).toEqual([
        { type: "terminal.detached", terminalId: "t1", reason: "bridge_disconnected" },
      ]);
      expect(viewer.attachment).toEqual({ userId: "user_1", terminal: null });
      // A socket already closing is sent nothing.
      const closing = h.client(route("t1"));
      closing.readyState = CLOSED;
      relayClientTerminalFrame(h.host, h.as(closing), input("t1"));
      expect(closing.sent).toEqual([]);
    });
  });

  it("write typing at most once an interval, and only for the generation in memory", async () => {
    await withHarness("terminal_unit_typing", (h) => {
      h.row("t1", "open");
      h.bridge();
      const viewer = h.client(route("t1"));
      relayClientTerminalFrame(h.host, h.as(viewer), input("t1"));
      const first = h.sql.exec("SELECT last_input_at FROM terminal").one().last_input_at;
      expect(first).not.toBeNull();
      relayClientTerminalFrame(h.host, h.as(viewer), input("t1"));
      expect(h.host.terminalMemory.inputAt?.generation).toBe(1);
      h.host.terminalMemory.inputAt = { generation: 2, atMs: 5 };
      relayClientTerminalFrame(h.host, h.as(viewer), input("t1"));
      expect(h.host.terminalMemory.inputAt).toEqual({ generation: 2, atMs: 5 });
    });
  });

  it("past the client bound, detach an attached socket on the third window and drop the rest", async () => {
    await withHarness("terminal_unit_client_flood", (h) => {
      const bridge = h.bridge();
      const viewer = h.client(route("t1", 1, Date.now()));
      const loose = h.client();
      for (const ws of [viewer, loose]) {
        for (let window = 0; window < 3; window += 1) {
          const meter = h.host.terminalMemory.clientMeters.get(h.as(ws));
          if (meter !== undefined) {
            meter.windowStart -= TERMINAL_LIMITS.objectWindowMs;
          }
          for (let i = 0; i <= TERMINAL_LIMITS.clientFramesPerWindow + 1; i += 1) {
            relayClientTerminalFrame(
              h.host,
              h.as(ws),
              encodeTerminalFrame({ type: "terminal.resize", terminalId: "t1", rows: 1, cols: 1 }),
            );
          }
        }
      }
      expect(viewer.sent.at(-1)).toEqual({
        type: "terminal.detached",
        terminalId: "t1",
        reason: "rate_exceeded",
      });
      expect(bridge.actions().at(-1)).toBe("detach");
      expect(loose.sent).toEqual([]);
    });
  });

  describe("an attach", () => {
    const attach = (terminalId: string, viewerId = "v2", resumeFrom: number | null = null) =>
      encodeTerminalFrame({
        type: "terminal.attach",
        terminalId,
        viewerId,
        rows: 9,
        cols: 9,
        resumeFrom,
      });

    it("is refused for a terminal not open, of another generation, or with no bridge", async () => {
      await withHarness("terminal_unit_attach_refused", (h) => {
        h.row("closed", "closed");
        h.row("old", "open", { generation: 0 });
        h.row("open", "open");
        const ws = h.client();
        relayClientTerminalFrame(h.host, h.as(ws), attach("none"));
        relayClientTerminalFrame(h.host, h.as(ws), attach("closed"));
        relayClientTerminalFrame(h.host, h.as(ws), attach("old"));
        relayClientTerminalFrame(h.host, h.as(ws), attach("open"));
        expect(ws.sent.map((frame) => frame.reason)).toEqual([
          "not_open",
          "not_open",
          "not_open",
          "bridge_disconnected",
        ]);
      });
    });

    it("takes the terminal from another socket, keeps its own mark, and tells the bridge", async () => {
      await withHarness("terminal_unit_attach_ok", (h) => {
        h.row("t1", "open");
        const bridge = h.bridge();
        const before = h.client(route("t1"));
        const ws = h.client(route("t1", 1, 1234));
        relayClientTerminalFrame(h.host, h.as(ws), attach("t1", "v2", 40));
        expect(before.sent).toEqual([
          { type: "terminal.detached", terminalId: "t1", reason: "attached_elsewhere" },
        ]);
        expect(ws.attachment).toEqual({
          userId: "user_1",
          terminal: { terminalId: "t1", generation: 1, viewerId: "v2", markAtMs: 1234 },
        });
        expect(h.host.terminalMemory.flow.get("t1")).toEqual({ forwarded: 40, acked: 40 });
        const fresh = h.client(route("t9"));
        relayClientTerminalFrame(h.host, h.as(fresh), attach("t1", "v3"));
        expect((fresh.attachment as ReturnType<typeof route>).terminal.markAtMs).toBe(0);
        expect(bridge.actions()).toEqual(["attach", "attach"]);
      });
    });
  });
});

describe("sockets closing", () => {
  it("a bridge's close lets its generation's viewers go; a viewer's close detaches it", async () => {
    await withHarness("terminal_unit_closing", (h) => {
      const bridge = h.bridge();
      const viewer = h.client(route("t1"));
      const other = h.client(route("t2", 2));
      const idle = h.client();
      detachClosedSocket(h.host, h.as(bridge));
      expect(viewer.sent.map((frame) => frame.reason)).toEqual(["bridge_disconnected"]);
      expect(other.sent).toEqual([]);
      expect(idle.sent).toEqual([]);
      bridge.readyState = CLOSED;
      const liveBridge = h.bridge();
      const leaving = h.client(route("t1"));
      detachClosedSocket(h.host, h.as(leaving));
      detachClosedSocket(h.host, h.as(idle));
      expect(liveBridge.actions()).toEqual(["detach"]);
      // A bridge socket that is not open, or another generation's, is not told.
      liveBridge.readyState = CLOSED;
      detachClosedSocket(h.host, h.as(h.client(route("t1"))));
      detachClosedSocket(h.host, h.as(h.client(route("t3", 5))));
      expect(liveBridge.actions()).toEqual(["detach"]);
    });
  });
});

describe("the commands", () => {
  const open: ProtocolCommand = {
    type: "terminal.open",
    commandId: "c1",
    sessionId: SESSION.id,
    runId: null,
    issuedAt: "2026-11-21T00:00:00.000Z",
    issuedByUserId: "user_1",
    expected: { scope: "session", state: "active" },
    payload: { rows: 24, cols: 80 },
  } as unknown as ProtocolCommand;
  const close = (terminalId: string) =>
    ({ ...open, type: "terminal.close", payload: { terminalId } }) as unknown as ProtocolCommand;

  function ready(h: Harness, capabilities: readonly string[] | null = ["terminal"]): void {
    h.sql.exec(
      "INSERT INTO sandbox_attachment (generation, provider, state, started_at) VALUES (1, 'fake', 'active', ?)",
      new Date().toISOString(),
    );
    if (capabilities !== null) {
      h.sql.exec(
        "INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json) VALUES (1, 'e1', 'runtime.connected', NULL, 1, 0, 'x', 'x', ?)",
        JSON.stringify({ payload: { capabilities } }),
      );
    }
    h.bridge();
  }

  it("refuses a close of a terminal not open, and has nothing to say of other commands", async () => {
    await withHarness("terminal_unit_close_refusal", (h) => {
      h.row("closed", "closed");
      h.row("open", "open");
      expect(terminalRefusal(h.host, SESSION, close("none"))).toBe("That terminal is not open.");
      expect(terminalRefusal(h.host, SESSION, close("closed"))).toBe("That terminal is not open.");
      expect(terminalRefusal(h.host, SESSION, close("open"))).toBeNull();
      expect(
        terminalRefusal(h.host, SESSION, { ...open, type: "run.pause" } as ProtocolCommand),
      ).toBeNull();
    });
  });

  it("refuses an open for each reason in turn", async () => {
    await withHarness("terminal_unit_open_refusals", (h) => {
      h.env.ONCUE_TERMINAL = "off";
      expect(terminalRefusal(h.host, SESSION, open)).toBe(
        "Terminals are turned off on this deployment.",
      );
      delete h.env.ONCUE_TERMINAL;
      expect(terminalRefusal(h.host, { ...SESSION, sandboxGeneration: 0 }, open)).toContain(
        "none is running",
      );
      expect(terminalRefusal(h.host, SESSION, open)).toContain("none is running");
      h.sql.exec(
        "INSERT INTO sandbox_attachment (generation, provider, state, started_at) VALUES (1, 'fake', 'provisioning', 'x')",
      );
      expect(terminalRefusal(h.host, SESSION, open)).toContain("none is running");
      h.sql.exec("UPDATE sandbox_attachment SET state = 'active'");
      h.sql.exec(
        "INSERT INTO sandbox_stop (generation, cause, step, started_at_ms) VALUES (1, 'idle', 'checkpoint', 0)",
      );
      expect(terminalRefusal(h.host, SESSION, open)).toBe("The sandbox is stopping.");
      h.sql.exec("DELETE FROM sandbox_stop");
      expect(terminalRefusal(h.host, SESSION, open)).toContain("not connected yet");
      h.bridge();
      expect(terminalRefusal(h.host, SESSION, open)).toContain("image with no terminal");
      h.sql.exec(
        "INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json) VALUES (1, 'e1', 'runtime.connected', NULL, 1, 0, 'x', 'x', ?)",
        JSON.stringify({ payload: { capabilities: ["model_switch"] } }),
      );
      expect(terminalRefusal(h.host, SESSION, open)).toContain("image with no terminal");
    });
  });

  it("refuses past the generation's opens, beside an open one, or a fresh start, and clears a stale start", async () => {
    await withHarness("terminal_unit_open_rows", (h) => {
      ready(h);
      expect(terminalRefusal(h.host, SESSION, open)).toBeNull();
      h.row("fresh", "starting");
      expect(terminalRefusal(h.host, SESSION, open)).toBe("A terminal is already starting.");
      h.sql.exec(
        "UPDATE terminal SET requested_at = ?",
        new Date(Date.now() - TERMINAL_START_TIMEOUT_MS - 1).toISOString(),
      );
      expect(terminalRefusal(h.host, SESSION, open)).toBeNull();
      expect(h.sql.exec("SELECT state, close_reason FROM terminal").one()).toEqual({
        state: "closed",
        close_reason: "failed_to_start",
      });
      h.row("live", "open");
      expect(terminalRefusal(h.host, SESSION, open)).toBe(
        "A terminal is already open in this sandbox.",
      );
      for (let i = 0; i < TERMINAL_LIMITS.opensPerGeneration; i += 1) {
        h.row(`old_${i}`, "closed");
      }
      expect(terminalRefusal(h.host, SESSION, open)).toContain("opened its 20 terminals");
    });
  });

  it("opens by inserting a starting row and telling the bridge, and closes as the owner's", async () => {
    await withHarness("terminal_unit_apply", (h) => {
      ready(h);
      const bridge = h.sockets.find((ws) => ws.tags.includes("bridge")) as FakeSocket;
      applyTerminalCommand(
        h.host,
        SESSION,
        open as Extract<ProtocolCommand, { type: "terminal.open" }>,
        "2026-11-21T00:00:00.000Z",
      );
      const row = h.sql
        .exec<{ terminal_id: string; state: string }>("SELECT terminal_id, state FROM terminal")
        .one();
      expect(row.state).toBe("starting");
      expect(bridge.sent[0]).toEqual({
        type: "bridge.terminal",
        action: "open",
        terminalId: row.terminal_id,
        rows: 24,
        cols: 80,
      });
      applyTerminalCommand(
        h.host,
        SESSION,
        close(row.terminal_id) as Extract<ProtocolCommand, { type: "terminal.close" }>,
        "x",
      );
      expect(h.committed.map((event) => event.payload.reason)).toEqual(["user"]);
      expect(bridge.actions()).toEqual(["open", "close"]);
      // Closing what is closed, or nothing, commits nothing more.
      applyTerminalCommand(
        h.host,
        SESSION,
        close(row.terminal_id) as Extract<ProtocolCommand, { type: "terminal.close" }>,
        "x",
      );
      applyTerminalCommand(
        h.host,
        SESSION,
        close("none") as Extract<ProtocolCommand, { type: "terminal.close" }>,
        "x",
      );
      expect(h.committed).toHaveLength(1);
    });
  });
});

describe("the stop and the idle deadline", () => {
  it("a stop closes the open terminal, and with none closes nothing", async () => {
    await withHarness("terminal_unit_stop", (h) => {
      closeTerminalForStop(h.host, 1);
      h.row("t1", "open");
      closeTerminalForStop(h.host, 1);
      expect(h.committed.map((event) => event.payload.reason)).toEqual(["sandbox_stopping"]);
    });
  });

  it("reads the newest typing once a generation, then from memory", async () => {
    await withHarness("terminal_unit_activity", (h) => {
      expect(terminalInputAtMs(h.host, 1)).toBeNull();
      h.row("t1", "open");
      h.sql.exec("UPDATE terminal SET last_input_at = '2026-11-21T00:00:00.000Z'");
      // Held in memory for generation 1, so the new write is not read.
      expect(terminalInputAtMs(h.host, 1)).toBeNull();
      expect(terminalInputAtMs(h.host, 2)).toBeNull();
      h.row("t2", "open", { generation: 3 });
      h.sql.exec(
        "UPDATE terminal SET last_input_at = '2026-11-21T00:00:00.000Z' WHERE terminal_id = 't2'",
      );
      expect(terminalInputAtMs(h.host, 3)).toBe(Date.parse("2026-11-21T00:00:00.000Z"));
    });
  });
});
