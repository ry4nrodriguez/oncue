// Every branch of the object's preview module, against a host whose sockets
// are fakes and whose storage is a real session object's SQLite. The
// read-cost test drives the same frames through real sockets.

import { runInDurableObject } from "cloudflare:test";
import { encodePreviewFrame, PREVIEW_LIMITS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import type { SandboxDriver } from "../../sandbox/driver";
import { registerSessionWorlds, stubFor } from "../../test/session-world";
import type { SessionHost } from "./host";
import {
  isPreviewTicketRequest,
  issuePreviewTicket,
  PreviewMemory,
  type PreviewTicketBody,
  previewsEnabled,
  previewTrafficAtMs,
  relayBridgePreviewFrame,
} from "./preview";
import type { SessionRow } from "./types";

registerSessionWorlds();

const OPEN = 1;

class FakeSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  readyState = OPEN;
  throwOnSend = false;
  constructor(
    readonly tags: string[],
    public attachment: unknown,
  ) {}
  deserializeAttachment(): unknown {
    return this.attachment;
  }
  send(text: string): void {
    if (this.throwOnSend) {
      throw new Error("closed");
    }
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }
}

const SESSION: SessionRow = {
  id: "sess_preview_unit",
  workspaceId: "ws_1",
  ownerUserId: "user_1",
  state: "active",
  title: null,
  currentRunId: null,
  sandboxGeneration: 1,
  lastRuntimeSequence: null,
};

const BODY: PreviewTicketBody = { mode: "frame", path: "/", appOrigin: "https://oncue.example" };

interface Harness {
  readonly host: SessionHost;
  readonly sql: SqlStorage;
  readonly memory: PreviewMemory;
  session: SessionRow | null;
  driver: SandboxDriver | null;
  readonly tunnelCalls: number[];
  bridge(options?: { generation?: number | string | null; negotiated?: boolean }): FakeSocket;
  attachment(state: string): void;
  capabilities(list: readonly string[]): void;
  as(ws: FakeSocket): WebSocket;
}

function tunnelDriver(h: { tunnelCalls: number[] }, answer: "ok" | "fail" = "ok"): SandboxDriver {
  return {
    previewTunnel: async (reference: { generation: number }) => {
      h.tunnelCalls.push(reference.generation);
      return answer === "ok"
        ? { kind: "ok", value: { origin: "https://ta-1.r5.modal.host" } }
        : { kind: "error", category: "not_found", message: "none", retryable: false };
    },
  } as unknown as SandboxDriver;
}

async function withHarness(name: string, test: (h: Harness) => Promise<void>): Promise<void> {
  await runInDurableObject(stubFor(name), async (_instance, state) => {
    const sockets: FakeSocket[] = [];
    const memory = new PreviewMemory();
    const sql = state.storage.sql;
    const harness: Harness = {
      host: null as unknown as SessionHost,
      sql,
      memory,
      session: SESSION,
      driver: null,
      tunnelCalls: [],
      bridge(options = {}) {
        const generation = options.generation === undefined ? 1 : options.generation;
        const ws = new FakeSocket(
          generation === null ? ["bridge"] : ["bridge", `gen:${generation}`],
          { origin: "https://x", negotiated: options.negotiated ?? true },
        );
        sockets.push(ws);
        return ws;
      },
      attachment(attachmentState) {
        sql.exec(
          "INSERT INTO sandbox_attachment (generation, provider, state, started_at) VALUES (1, 'modal', ?, 'x') ON CONFLICT (generation) DO UPDATE SET state = excluded.state",
          attachmentState,
        );
      },
      capabilities(list) {
        sql.exec(
          "INSERT INTO event (session_sequence, event_id, event_type, run_id, sandbox_generation, runtime_sequence, occurred_at, committed_at, envelope_json) VALUES (1, 'e1', 'runtime.connected', NULL, 1, 0, 'x', 'x', ?)",
          JSON.stringify({ payload: { capabilities: list } }),
        );
      },
      as: (ws) => ws as unknown as WebSocket,
    };
    Object.assign(harness, {
      host: {
        objectCtx: {
          storage: state.storage,
          getTags: (ws: FakeSocket) => ws.tags,
          getWebSockets: (tag: string) => sockets.filter((ws) => ws.tags.includes(tag)),
        },
        previewMemory: memory,
        readSession: () => harness.session,
        openCredential: async () => null,
        driverForGeneration: () => harness.driver,
      } as unknown as SessionHost,
    });
    harness.driver = tunnelDriver(harness);
    await test(harness);
  });
}

/** A live sandbox whose bridge names the preview. */
function ready(h: Harness): FakeSocket {
  h.attachment("active");
  h.capabilities(["model_switch", "terminal", "preview"]);
  return h.bridge();
}

async function sentTicket(bridge: FakeSocket): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100 && bridge.sent.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const frame = bridge.sent.at(-1);
  if (frame === undefined) {
    throw new Error("no ticket reached the bridge");
  }
  return frame;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("the deployment's switch and the route's body", () => {
  it("is on unless it is `off`", () => {
    expect(previewsEnabled({} as Env)).toBe(true);
    expect(previewsEnabled({ ONCUE_PREVIEWS: "on" } as unknown as Env)).toBe(true);
    expect(previewsEnabled({ ONCUE_PREVIEWS: "yes" } as unknown as Env)).toBe(true);
    expect(previewsEnabled({ ONCUE_PREVIEWS: "off" } as unknown as Env)).toBe(false);
  });

  it("accepts a mode and a path the relay will take, and nothing else", () => {
    expect(isPreviewTicketRequest({ mode: "frame", path: "/" })).toBe(true);
    expect(isPreviewTicketRequest({ mode: "tab", path: "/a?b" })).toBe(true);
    expect(isPreviewTicketRequest({ mode: "window", path: "/" })).toBe(false);
    expect(isPreviewTicketRequest({ mode: "frame", path: "//evil" })).toBe(false);
    expect(isPreviewTicketRequest(null)).toBe(false);
    expect(isPreviewTicketRequest("x")).toBe(false);
  });
});

describe("issuing a ticket", () => {
  it("sends only the hash to the generation's bridge and answers the URL once it holds it", async () => {
    await withHarness("preview_unit_issue", async (h) => {
      const bridge = ready(h);
      const pending = issuePreviewTicket(h.host, { ...BODY, mode: "tab", path: "/about" });
      const frame = await sentTicket(bridge);
      expect(frame).toMatchObject({
        type: "bridge.preview",
        action: "ticket",
        generation: 1,
        mode: "tab",
        path: "/about",
        ttlMs: PREVIEW_LIMITS.ticketTtlMs,
        frameAncestor: "https://oncue.example",
      });
      relayBridgePreviewFrame(
        h.host,
        h.as(bridge),
        encodePreviewFrame({
          type: "preview.ticket",
          ticketHash: String(frame.ticketHash),
          outcome: "held",
        }),
      );
      const result = await pending;
      if (result.kind !== "issued") {
        throw new Error(`refused: ${JSON.stringify(result)}`);
      }
      const ticket = result.url.slice(result.url.indexOf("ticket=") + 7);
      expect(result.url).toBe(`https://ta-1.r5.modal.host/__oncue/enter?ticket=${ticket}`);
      expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(frame.ticketHash).toBe(await sha256Hex(ticket));
      expect(JSON.stringify(bridge.sent)).not.toContain(ticket);
      expect(result).toMatchObject({ generation: 1, expiresInMs: PREVIEW_LIMITS.ticketTtlMs });
      // The origin was asked once, written once, and is read from memory after.
      expect(h.tunnelCalls).toEqual([1]);
      expect(h.sql.exec("SELECT origin FROM preview").toArray()).toEqual([
        { origin: "https://ta-1.r5.modal.host" },
      ]);
      expect(h.memory.waiters.size).toBe(0);
    });
  });

  it("reads a stored origin, and keeps it in memory", async () => {
    await withHarness("preview_unit_origin_row", async (h) => {
      const bridge = ready(h);
      h.sql.exec(
        "INSERT INTO preview (generation, origin, fetched_at) VALUES (1, 'https://stored.modal.host', 'x')",
      );
      const first = issuePreviewTicket(h.host, BODY);
      const frame = await sentTicket(bridge);
      relayBridgePreviewFrame(
        h.host,
        h.as(bridge),
        encodePreviewFrame({
          type: "preview.ticket",
          ticketHash: String(frame.ticketHash),
          outcome: "held",
        }),
      );
      expect((await first).kind).toBe("issued");
      expect(h.memory.origin).toEqual({ generation: 1, origin: "https://stored.modal.host" });
      expect(h.tunnelCalls).toEqual([]);
    });
  });

  it.each([
    [
      "no session",
      (h: Harness) => {
        h.session = null;
      },
    ],
    [
      "no generation yet",
      (h: Harness) => {
        h.session = { ...SESSION, sandboxGeneration: 0 };
      },
    ],
    [
      "an archived session",
      (h: Harness) => {
        h.session = { ...SESSION, state: "archived" as SessionRow["state"] };
      },
    ],
  ])("refuses with no_sandbox for %s", async (_label, arrange) => {
    await withHarness(`preview_unit_none_${_label.replace(/ /g, "_")}`, async (h) => {
      ready(h);
      arrange(h);
      expect(await issuePreviewTicket(h.host, BODY)).toEqual({
        kind: "refused",
        reason: "no_sandbox",
      });
    });
  });

  it("refuses with no_sandbox when there is no attachment, a stop, or an ended one", async () => {
    await withHarness("preview_unit_ended", async (h) => {
      h.bridge();
      expect((await issuePreviewTicket(h.host, BODY)).kind).toBe("refused");
      h.attachment("active");
      h.sql.exec(
        "INSERT INTO sandbox_stop (generation, cause, step, started_at_ms) VALUES (1, 'idle', 'checkpoint', 0)",
      );
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({ reason: "no_sandbox" });
      h.sql.exec("DELETE FROM sandbox_stop");
      for (const ended of ["stopped", "failed", "replaced", "checkpointing"]) {
        h.attachment(ended);
        expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({ reason: "no_sandbox" });
      }
    });
  });

  it("refuses with sandbox_starting before the runtime is up or the bridge connected", async () => {
    await withHarness("preview_unit_starting", async (h) => {
      h.attachment("attached");
      h.bridge();
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({ reason: "sandbox_starting" });
    });
    await withHarness("preview_unit_no_bridge", async (h) => {
      h.attachment("active");
      // Another generation's socket, one not negotiated, and one closed do not count.
      h.bridge({ generation: 2 });
      h.bridge({ negotiated: false });
      h.bridge({ generation: null });
      h.bridge({ generation: "x" });
      const closed = h.bridge();
      closed.readyState = 3;
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({ reason: "sandbox_starting" });
    });
  });

  it("refuses with preview_unsupported for a bridge that names no preview, and when no tunnel answers", async () => {
    await withHarness("preview_unit_no_capability", async (h) => {
      h.attachment("active");
      h.bridge();
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({
        reason: "preview_unsupported",
      });
      h.capabilities(["terminal"]);
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({
        reason: "preview_unsupported",
      });
    });
    await withHarness("preview_unit_no_driver", async (h) => {
      ready(h);
      h.driver = null;
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({
        reason: "preview_unsupported",
      });
      h.driver = tunnelDriver(h, "fail");
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({
        reason: "preview_unsupported",
      });
      expect(h.sql.exec("SELECT * FROM preview").toArray()).toEqual([]);
    });
  });

  it("refuses past the minute's tickets", async () => {
    await withHarness("preview_unit_rate", async (h) => {
      ready(h);
      const now = Date.now();
      h.memory.minted = [
        now - 61_000,
        ...Array.from({ length: PREVIEW_LIMITS.ticketsPerMinute }, () => now),
      ];
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({ reason: "rate_limited" });
      expect(h.memory.minted).toHaveLength(PREVIEW_LIMITS.ticketsPerMinute);
    });
  });

  it("answers bridge_unavailable when the bridge refuses, cannot be sent to, or never answers", async () => {
    await withHarness("preview_unit_refused", async (h) => {
      const bridge = ready(h);
      const pending = issuePreviewTicket(h.host, BODY);
      const frame = await sentTicket(bridge);
      relayBridgePreviewFrame(
        h.host,
        h.as(bridge),
        encodePreviewFrame({
          type: "preview.ticket",
          ticketHash: String(frame.ticketHash),
          outcome: "refused",
          reason: "wrong_generation",
        }),
      );
      expect(await pending).toMatchObject({ reason: "bridge_unavailable" });

      bridge.throwOnSend = true;
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({
        reason: "bridge_unavailable",
      });
      bridge.throwOnSend = false;

      const started = Date.now();
      expect(await issuePreviewTicket(h.host, BODY)).toMatchObject({
        reason: "bridge_unavailable",
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(PREVIEW_LIMITS.ticketAckTimeoutMs - 50);
      expect(h.memory.waiters.size).toBe(0);
    });
  }, 20_000);
});

describe("the bridge's preview frames", () => {
  it("are ignored from a socket not negotiated or with no generation, and when malformed", async () => {
    await withHarness("preview_unit_ignored", async (h) => {
      const settled: string[] = [];
      const hash = "a".repeat(64);
      h.memory.waiters.set(hash, { generation: 1, settle: (answer) => settled.push(answer) });
      const held = encodePreviewFrame({
        type: "preview.ticket",
        ticketHash: hash,
        outcome: "held",
      });
      relayBridgePreviewFrame(h.host, h.as(h.bridge({ negotiated: false })), held);
      relayBridgePreviewFrame(h.host, h.as(h.bridge({ generation: null })), held);
      relayBridgePreviewFrame(h.host, h.as(h.bridge()), '{"type":"preview.nonsense"}');
      // Another generation's bridge cannot answer this generation's ticket.
      relayBridgePreviewFrame(h.host, h.as(h.bridge({ generation: 2 })), held);
      // A hash nobody waits on changes nothing.
      relayBridgePreviewFrame(
        h.host,
        h.as(h.bridge()),
        encodePreviewFrame({ type: "preview.ticket", ticketHash: "b".repeat(64), outcome: "held" }),
      );
      expect(settled).toEqual([]);
      expect(h.memory.traffic).toBeNull();
    });
  });

  it("writes preview use at most once an interval, and starts over on a new generation", async () => {
    await withHarness("preview_unit_activity", async (h) => {
      h.sql.exec(
        "INSERT INTO preview (generation, origin, fetched_at) VALUES (1, 'https://a', 'x'), (2, 'https://b', 'x')",
      );
      const activity = encodePreviewFrame({ type: "preview.activity" });
      relayBridgePreviewFrame(h.host, h.as(h.bridge()), activity);
      const first = h.sql
        .exec("SELECT last_traffic_at AS at FROM preview WHERE generation = 1")
        .one().at as string;
      expect(first).not.toBeNull();
      expect(previewTrafficAtMs(h.host, 1)).toBe(Date.parse(first));
      relayBridgePreviewFrame(h.host, h.as(h.bridge()), activity);
      expect(
        h.sql.exec("SELECT last_traffic_at AS at FROM preview WHERE generation = 1").one().at,
      ).toBe(first);
      expect(h.memory.traffic?.atMs).toBeGreaterThanOrEqual(Date.parse(first));
      // Past the interval it is written again.
      if (h.memory.traffic !== null) {
        h.memory.traffic.writtenAtMs = Date.now() - PREVIEW_LIMITS.activityIntervalMs;
      }
      relayBridgePreviewFrame(h.host, h.as(h.bridge()), activity);
      expect(h.memory.traffic?.writtenAtMs).toBeGreaterThan(Date.now() - 1000);
      relayBridgePreviewFrame(h.host, h.as(h.bridge({ generation: 2 })), activity);
      expect(h.memory.traffic?.generation).toBe(2);
      expect(
        h.sql.exec("SELECT last_traffic_at AS at FROM preview WHERE generation = 2").one().at,
      ).not.toBeNull();
    });
  });

  it("reads a generation's use once a wake: none, a row with none, and a row with one", async () => {
    await withHarness("preview_unit_traffic_read", async (h) => {
      expect(previewTrafficAtMs(h.host, 1)).toBeNull();
      expect(h.memory.traffic).toEqual({ generation: 1, atMs: null, writtenAtMs: null });
      h.sql.exec(
        "INSERT INTO preview (generation, origin, fetched_at, last_traffic_at) VALUES (2, 'https://a', 'x', NULL), (3, 'https://b', 'x', '2026-11-21T10:00:00.000Z')",
      );
      expect(previewTrafficAtMs(h.host, 2)).toBeNull();
      expect(previewTrafficAtMs(h.host, 3)).toBe(Date.parse("2026-11-21T10:00:00.000Z"));
      // Held in memory now: a change to the row is not read again this wake.
      h.sql.exec("UPDATE preview SET last_traffic_at = NULL WHERE generation = 3");
      expect(previewTrafficAtMs(h.host, 3)).toBe(Date.parse("2026-11-21T10:00:00.000Z"));
    });
  });
});
