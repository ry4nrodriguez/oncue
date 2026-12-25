// Every branch of the object's connections module, against a host whose
// sockets are fakes and whose storage is a real session object's SQLite. The
// vendor is the Notion double, through the connections module's own world.

import { runInDurableObject } from "cloudflare:test";
import { CONNECTION_LIMITS, encodeConnectionRequest } from "@oncue/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { type ConnectionWorld, createConnectionWorld } from "../../test/connection-world";
import { SPEC_PAGE_ID } from "../../test/notion-double";
import { registerSessionWorlds, stubFor } from "../../test/session-world";
import type { SessionHost } from "./host";
import {
  type ConnectionCallDeps,
  ConnectionMemory,
  handleConnectionRequest,
  KEPT_CALL_ROWS,
  readConnectionChoices,
  writeConnectionChoices,
} from "./tool-connections";
import type { SessionRow } from "./types";

registerSessionWorlds();

const OPEN = 1;

class FakeSocket {
  readonly sent: Array<{ ref: string; text: string; isError: boolean }> = [];
  readyState = OPEN;
  constructor(
    readonly tags: string[],
    public attachment: unknown,
  ) {}
  deserializeAttachment(): unknown {
    return this.attachment;
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text) as { ref: string; text: string; isError: boolean });
  }
}

let world: ConnectionWorld;
let connectionId: string;

beforeEach(async () => {
  world = await createConnectionWorld();
  connectionId = (await world.connect()).connectionId;
});

interface Harness {
  readonly host: SessionHost;
  readonly sql: SqlStorage;
  readonly memory: ConnectionMemory;
  session: SessionRow | null;
  env: Record<string, unknown>;
  bridge(options?: { generation?: number | null; negotiated?: boolean }): FakeSocket;
  as(ws: FakeSocket): WebSocket;
}

async function withHarness(name: string, test: (h: Harness) => Promise<void>): Promise<void> {
  await runInDurableObject(stubFor(name), async (_instance, state) => {
    const memory = new ConnectionMemory();
    const harness: Harness = {
      host: null as unknown as SessionHost,
      sql: state.storage.sql,
      memory,
      session: {
        id: name,
        workspaceId: world.workspaceId,
        ownerUserId: "user_1",
        state: "active",
        title: null,
        currentRunId: "run_1",
        sandboxGeneration: 1,
        lastRuntimeSequence: null,
      },
      env: { ONCUE_CONNECTIONS: "notion" },
      bridge(options = {}) {
        const generation = options.generation === undefined ? 1 : options.generation;
        return new FakeSocket(generation === null ? ["bridge"] : ["bridge", `gen:${generation}`], {
          negotiated: options.negotiated ?? true,
        });
      },
      as: (ws) => ws as unknown as WebSocket,
    };
    Object.assign(harness, {
      host: {
        objectCtx: {
          storage: state.storage,
          getTags: (ws: FakeSocket) => ws.tags,
        },
        get objectEnv() {
          return harness.env;
        },
        connectionMemory: memory,
        readSession: () => harness.session,
      } as unknown as SessionHost,
    });
    await test(harness);
  });
}

const deps = (overrides: Partial<ConnectionCallDeps> = {}): ConnectionCallDeps => ({
  makeDeps: async () => world.deps(),
  nowMs: () => Date.now(),
  ...overrides,
});

const callFrame = (ref: string, args: unknown) =>
  encodeConnectionRequest({ ref, tool: "connection_call", arguments: args });

function choose(h: Harness): void {
  writeConnectionChoices(h.host, [{ connectionId, access: "read" }], "2026-12-03T00:00:00.000Z");
}

describe("the session's choice of connections", () => {
  it("is empty until chosen, replaced whole, and bounded", async () => {
    await withHarness("sess_conn_choice", async (h) => {
      expect(readConnectionChoices(h.host)).toEqual([]);
      choose(h);
      expect(readConnectionChoices(h.host)).toEqual([{ connectionId, access: "read" }]);
      const many = Array.from({ length: CONNECTION_LIMITS.maxChosen + 2 }, (_, i) => ({
        connectionId: `tc_${String(i).padStart(2, "0")}`,
        access: "read_write" as const,
      }));
      writeConnectionChoices(h.host, many, "2026-12-03T00:00:01.000Z");
      expect(readConnectionChoices(h.host)).toHaveLength(CONNECTION_LIMITS.maxChosen);
      writeConnectionChoices(h.host, [], "2026-12-03T00:00:02.000Z");
      expect(readConnectionChoices(h.host)).toEqual([]);
    });
  });
});

describe("a bridge's connection request", () => {
  it("reads a page for the session's run, answers on the same socket, and logs the call", async () => {
    await withHarness("sess_conn_read", async (h) => {
      choose(h);
      const ws = h.bridge();
      await handleConnectionRequest(
        h.host,
        h.as(ws),
        callFrame("r1", {
          connection: connectionId,
          tool: "read_page",
          arguments: { id: SPEC_PAGE_ID },
        }),
        deps(),
      );
      expect(ws.sent).toEqual([
        {
          type: "bridge.connection",
          ref: "r1",
          text: expect.stringContaining("<<<untrusted-notion"),
          isError: false,
        },
      ]);
      const rows = h.sql
        .exec("SELECT run_id, connection_id, provider, tool, outcome FROM tool_connection_call")
        .toArray();
      expect(rows).toEqual([
        {
          run_id: "run_1",
          connection_id: connectionId,
          provider: "notion",
          tool: "read_page",
          outcome: "ok",
        },
      ]);
      expect(
        h.sql.exec("SELECT admitted FROM run_connection_call_count WHERE run_id = 'run_1'").one(),
      ).toEqual({ admitted: 1 });
      expect(h.memory.inFlight).toBe(0);
    });
  });

  it("lists the session's tools, and logs nothing for a list", async () => {
    await withHarness("sess_conn_list", async (h) => {
      choose(h);
      const ws = h.bridge();
      await handleConnectionRequest(
        h.host,
        h.as(ws),
        encodeConnectionRequest({ ref: "r2", tool: "connection_tools", arguments: {} }),
        deps(),
      );
      expect(ws.sent[0]?.text).toContain(`${connectionId} (Notion, read only):`);
      expect(h.sql.exec("SELECT COUNT(*) AS n FROM tool_connection_call").one()).toEqual({ n: 0 });
    });
  });

  it("refuses a connection the session did not choose, in the Worker, without asking Notion", async () => {
    await withHarness("sess_conn_unchosen", async (h) => {
      const ws = h.bridge();
      const before = world.double.calls.length;
      await handleConnectionRequest(
        h.host,
        h.as(ws),
        callFrame("r3", { connection: connectionId, tool: "search", arguments: { query: "x" } }),
        deps(),
      );
      expect(ws.sent[0]).toMatchObject({
        isError: true,
        text: expect.stringContaining("no such connection"),
      });
      expect(world.double.calls.length).toBe(before);
    });
  });

  it("refuses a tool not on OnCue's list, and a write, without asking Notion", async () => {
    await withHarness("sess_conn_unlisted", async (h) => {
      choose(h);
      const ws = h.bridge();
      for (const tool of ["notion-delete-pages", "create_page"]) {
        await handleConnectionRequest(
          h.host,
          h.as(ws),
          callFrame("r4", { connection: connectionId, tool, arguments: {} }),
          deps(),
        );
      }
      expect(ws.sent.map((answer) => answer.isError)).toEqual([true, true]);
      expect(world.double.calls.some((call) => call.tool === "notion-delete-pages")).toBe(false);
      expect(world.double.calls.some((call) => call.tool === "notion-create-pages")).toBe(false);
    });
  });

  it("drops a frame that is malformed, from an unnegotiated or untagged bridge, or from an older generation", async () => {
    await withHarness("sess_conn_drop", async (h) => {
      choose(h);
      const frame = callFrame("r5", {
        connection: connectionId,
        tool: "search",
        arguments: { query: "x" },
      });
      const sockets = [
        h.bridge({ negotiated: false }),
        h.bridge({ generation: null }),
        h.bridge({ generation: 0 }),
      ];
      for (const ws of sockets) {
        await handleConnectionRequest(h.host, h.as(ws), frame, deps());
      }
      const good = h.bridge();
      await handleConnectionRequest(h.host, h.as(good), '{"type":"connection.request"', deps());
      h.session = null;
      await handleConnectionRequest(h.host, h.as(good), frame, deps());
      expect([...sockets, good].flatMap((ws) => ws.sent)).toEqual([]);
      const unattached = new FakeSocket(["bridge", "gen:1"], null);
      await handleConnectionRequest(h.host, h.as(unattached), frame, deps());
      expect(unattached.sent).toEqual([]);
    });
  });

  it("refuses when no run is under way or the session is not active", async () => {
    await withHarness("sess_conn_norun", async (h) => {
      choose(h);
      const ws = h.bridge();
      const frame = callFrame("r6", {
        connection: connectionId,
        tool: "search",
        arguments: { query: "x" },
      });
      h.session = { ...(h.session as SessionRow), currentRunId: null };
      await handleConnectionRequest(h.host, h.as(ws), frame, deps());
      h.session = { ...(h.session as SessionRow), currentRunId: "run_1", state: "archived" };
      await handleConnectionRequest(h.host, h.as(ws), frame, deps());
      expect(ws.sent.map((answer) => answer.text)).toEqual([
        expect.stringContaining("no run under way"),
        expect.stringContaining("no run under way"),
      ]);
    });
  });

  it("holds the session to its limits in flight, per minute, and per run", async () => {
    await withHarness("sess_conn_limits", async (h) => {
      choose(h);
      const ws = h.bridge();
      const frame = callFrame("r7", {
        connection: connectionId,
        tool: "search",
        arguments: { query: "x" },
      });
      h.memory.inFlight = CONNECTION_LIMITS.maxInFlight;
      await handleConnectionRequest(h.host, h.as(ws), frame, deps());
      expect(ws.sent.at(-1)?.text).toContain("open at once");
      h.memory.inFlight = 0;

      const now = 1_000_000;
      h.memory.admitted = Array.from({ length: CONNECTION_LIMITS.maxPerMinute }, () => now - 1_000);
      await handleConnectionRequest(h.host, h.as(ws), frame, deps({ nowMs: () => now }));
      expect(ws.sent.at(-1)?.text).toContain("a minute");
      // A minute later the old calls no longer count.
      await handleConnectionRequest(h.host, h.as(ws), frame, deps({ nowMs: () => now + 60_000 }));
      expect(ws.sent.at(-1)?.isError).toBe(false);

      h.sql.exec(
        "UPDATE run_connection_call_count SET admitted = ? WHERE run_id = 'run_1'",
        CONNECTION_LIMITS.maxPerRun,
      );
      await handleConnectionRequest(h.host, h.as(ws), frame, deps({ nowMs: () => now + 120_000 }));
      expect(ws.sent.at(-1)?.text).toContain("the most one run may");
    });
  });

  it("answers in OnCue's words when the keyring cannot open a grant, or the call throws", async () => {
    await withHarness("sess_conn_fail", async (h) => {
      choose(h);
      const ws = h.bridge();
      const frame = callFrame("r8", {
        connection: connectionId,
        tool: "search",
        arguments: { query: "x" },
      });
      await handleConnectionRequest(h.host, h.as(ws), frame, deps({ makeDeps: async () => null }));
      await handleConnectionRequest(
        h.host,
        h.as(ws),
        frame,
        deps({
          makeDeps: async () => {
            throw new Error("vendor detail that must not pass");
          },
        }),
      );
      expect(ws.sent.map((answer) => answer.text)).toEqual([
        expect.stringContaining("cannot reach connections"),
        "The call failed inside OnCue. Try once more.",
      ]);
      expect(h.memory.inFlight).toBe(0);
    });
  });

  it("treats arguments that are not an object as none", async () => {
    await withHarness("sess_conn_args", async (h) => {
      choose(h);
      const ws = h.bridge();
      await handleConnectionRequest(h.host, h.as(ws), callFrame("r9", ["x"]), deps());
      expect(ws.sent[0]).toMatchObject({
        isError: true,
        text: expect.stringContaining("no such connection"),
      });
    });
  });

  it("sends nothing on a socket that closed while the call ran", async () => {
    await withHarness("sess_conn_closed", async (h) => {
      choose(h);
      const ws = h.bridge();
      ws.readyState = 3;
      await handleConnectionRequest(
        h.host,
        h.as(ws),
        callFrame("r10", { connection: connectionId, tool: "search", arguments: { query: "x" } }),
        deps(),
      );
      expect(ws.sent).toEqual([]);
    });
  });

  it("keeps only the newest calls in the log", async () => {
    await withHarness("sess_conn_trim", async (h) => {
      choose(h);
      for (const id of [1, KEPT_CALL_ROWS]) {
        h.sql.exec(
          "INSERT INTO tool_connection_call (id, run_id, called_at, connection_id, provider, tool, outcome, result_chars, duration_ms) VALUES (?, 'run_0', 'x', 'tc_old', 'notion', 'search', 'ok', 0, 0)",
          id,
        );
      }
      const ws = h.bridge();
      await handleConnectionRequest(
        h.host,
        h.as(ws),
        callFrame("r11", { connection: connectionId, tool: "create_page", arguments: {} }),
        deps(),
      );
      // The new row is one past the newest; the oldest is now past the bound and gone.
      expect(h.sql.exec("SELECT id FROM tool_connection_call ORDER BY id").toArray()).toEqual([
        { id: KEPT_CALL_ROWS },
        { id: KEPT_CALL_ROWS + 1 },
      ]);
    });
  });
});
