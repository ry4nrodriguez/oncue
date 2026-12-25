// The live preview in a session world: previews on, as every world has them, a
// controller that names the tunnel, and a bridge whose relay listens (record 09).

import {
  eventsOfType,
  readyBridge,
  type SessionWorld,
  sessionOnRealDriver,
  type TestBridge,
  waitFor,
} from "./session-world";

export const PREVIEW_TUNNEL_ORIGIN = "https://ta-preview.r5.modal.host";

export async function previewWorld(
  sessionId: string,
  capabilities: readonly string[] = ["model_switch", "terminal", "preview"],
): Promise<{ world: SessionWorld; bridge: TestBridge }> {
  const world = await sessionOnRealDriver(sessionId, {
    controller: (operation) =>
      operation === "previewTunnel"
        ? Response.json({ kind: "ok", value: { origin: PREVIEW_TUNNEL_ORIGIN } })
        : undefined,
  });
  const bridge = await readyBridge(world);
  bridge.send(
    bridge.event("runtime.connected", {
      runId: null,
      payload: { capabilities: [...capabilities] },
    }),
  );
  await waitFor(
    async () => (await eventsOfType(world.stub, "runtime.connected")).length >= 1,
    "runtime.connected",
  );
  return { world, bridge };
}

/** Asks the object for a ticket as the route does, and answers for the bridge with `outcome`. */
export async function ticketThrough(
  world: SessionWorld,
  bridge: TestBridge,
  outcome: "held" | "refused" | "silent" = "held",
): Promise<{ result: Record<string, unknown>; frame: Record<string, unknown> | null }> {
  const before = bridge.frames("bridge.preview").length;
  const pending = world.stub
    .fetch("https://session/internal/preview-ticket", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "frame", path: "/", appOrigin: "http://localhost:6873" }),
    })
    .then((response) => response.json() as Promise<Record<string, unknown>>);
  let frame: Record<string, unknown> | null = null;
  if (outcome !== "silent") {
    await waitFor(
      () => bridge.frames("bridge.preview").length > before,
      "the ticket at the bridge",
    );
    frame = bridge.frames("bridge.preview").at(-1) as Record<string, unknown>;
    bridge.send(
      outcome === "held"
        ? { type: "preview.ticket", ticketHash: frame.ticketHash, outcome: "held" }
        : {
            type: "preview.ticket",
            ticketHash: frame.ticketHash,
            outcome: "refused",
            reason: "wrong_generation",
          },
    );
  }
  return { result: await pending, frame };
}
