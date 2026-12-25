/**
 * The live preview at the object through real sockets (record 09): the create
 * declares the tunnel unless previews are off, a ticket's hash reaches the
 * bridge and the ticket reaches only the answer, and the bridge's frames are
 * handled before anything reads the session. What they read is
 * `session-read-cost.test.ts`'s.
 */

import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { PREVIEW_TUNNEL_ORIGIN, previewWorld, ticketThrough } from "../test/preview-world";
import { eventsOfType, registerSessionWorlds, sessionOnRealDriver } from "../test/session-world";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("the live preview at the object", () => {
  it("declares the tunnel at create unless the deployment turned previews off", async () => {
    const off = await sessionOnRealDriver("sess_preview_off", {
      envOverrides: { ONCUE_PREVIEWS: "off" },
    });
    const offCreate = off.controllerCalls.find((call) => call.operation === "create");
    expect(offCreate?.body.preview).toBeUndefined();
    const { world } = await previewWorld("sess_preview_on");
    const onCreate = world.controllerCalls.find((call) => call.operation === "create");
    expect(onCreate?.body.preview).toBe(true);
  });

  it("issues a ticket the bridge holds, on the tunnel's host, and keeps only its hash anywhere", async () => {
    const { world, bridge } = await previewWorld("sess_preview_issue");
    const { result, frame } = await ticketThrough(world, bridge);
    expect(result.kind).toBe("issued");
    const url = String(result.url);
    const ticket = url.slice(url.indexOf("ticket=") + 7);
    expect(url).toBe(`${PREVIEW_TUNNEL_ORIGIN}/__oncue/enter?ticket=${ticket}`);
    expect(frame).toMatchObject({
      type: "bridge.preview",
      generation: 1,
      frameAncestor: "http://localhost:6873",
      ticketHash: await sha256Hex(ticket),
    });
    // The controller was asked for the origin once; a second ticket reads it from memory.
    await ticketThrough(world, bridge);
    expect(world.controllerCalls.filter((call) => call.operation === "previewTunnel")).toHaveLength(
      1,
    );
    // Nothing the object stored holds the ticket.
    const stored = await runInDurableObject(world.stub, (_instance, state) => {
      const dump: unknown[] = [];
      for (const table of ["event", "preview", "outbox", "bridge_dispatch"]) {
        try {
          dump.push(state.storage.sql.exec(`SELECT * FROM ${table}`).toArray());
        } catch {
          // A table this schema does not have.
        }
      }
      return JSON.stringify(dump);
    });
    expect(stored).not.toContain(ticket);
    expect(JSON.stringify(await eventsOfType(world.stub, "environment.preview"))).not.toContain(
      ticket,
    );
  });

  it("refuses a bridge that names no preview, and answers bridge_unavailable for one that refuses", async () => {
    const without = await previewWorld("sess_preview_nocap", ["model_switch", "terminal"]);
    expect((await ticketThrough(without.world, without.bridge, "silent")).result).toEqual({
      kind: "refused",
      reason: "preview_unsupported",
    });
    const refusing = await previewWorld("sess_preview_refusing");
    expect((await ticketThrough(refusing.world, refusing.bridge, "refused")).result).toEqual({
      kind: "refused",
      reason: "bridge_unavailable",
    });
  });

  it("writes the bridge's preview use as activity once an interval, and commits no event for it", async () => {
    const { world, bridge } = await previewWorld("sess_preview_activity");
    await ticketThrough(world, bridge);
    const before = (await eventsOfType(world.stub, "runtime.connected")).length;
    for (let i = 0; i < 5; i += 1) {
      bridge.send({ type: "preview.activity" });
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    const at = await runInDurableObject(
      world.stub,
      (_instance, state) =>
        state.storage.sql
          .exec("SELECT last_traffic_at AS at FROM preview WHERE generation = 1")
          .one().at,
    );
    expect(at).not.toBeNull();
    expect((await eventsOfType(world.stub, "runtime.connected")).length).toBe(before);
  });
});
