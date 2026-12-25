// A session's outside connections through the real object: chosen at create,
// changed by the route's internal call, and answered over a real bridge socket.

import { describe, expect, it } from "vitest";
import {
  readyBridge,
  registerSessionWorlds,
  sessionOnRealDriver,
  waitFor,
} from "../test/session-world";

registerSessionWorlds();

const CHOSEN = [{ connectionId: "tc_session_world", access: "read" as const }];

async function choices(stub: DurableObjectStub, body?: unknown): Promise<unknown> {
  const response = await stub.fetch(
    "https://session/internal/connections",
    body === undefined
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  return { status: response.status, body: await response.json() };
}

describe("a session's choice of connections", () => {
  it("is stored at create, replaced by its owner, and refused when malformed", async () => {
    const world = await sessionOnRealDriver("sess_conn_world", { body: { connections: CHOSEN } });
    expect(await choices(world.stub)).toEqual({ status: 200, body: { connections: CHOSEN } });
    expect(await choices(world.stub, [])).toEqual({ status: 200, body: { connections: [] } });
    expect(await choices(world.stub, [{ connectionId: "nope", access: "read" }])).toEqual({
      status: 400,
      body: { error: "invalid_request" },
    });
  });

  it("is empty for a session created without one", async () => {
    const world = await sessionOnRealDriver("sess_conn_world_none");
    expect(await choices(world.stub)).toEqual({ status: 200, body: { connections: [] } });
  });

  it("answers a bridge's request on its own socket, and lists none when none are chosen", async () => {
    const world = await sessionOnRealDriver("sess_conn_world_bridge");
    const bridge = await readyBridge(world);
    bridge.send({ type: "connection.request", ref: "r1", tool: "connection_tools", arguments: {} });
    await waitFor(() => bridge.frames("bridge.connection").length === 1, "the answer");
    expect(bridge.frames("bridge.connection")[0]).toMatchObject({
      ref: "r1",
      text: expect.stringContaining("no connections"),
      isError: false,
    });
  });
});
