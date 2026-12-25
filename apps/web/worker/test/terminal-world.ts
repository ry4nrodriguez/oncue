// The owner's terminal in a session world: a bridge that can open one, and the
// commands and reports that open it (records 02 and 13).

import {
  type ClientSocket,
  eventsOfType,
  openClient,
  readyBridge,
  type SessionWorld,
  sessionOnRealDriver,
  type TestBridge,
  WORLD_TIME,
  waitFor,
} from "./session-world";

export function terminalCommand(
  type: "terminal.open" | "terminal.close",
  commandId: string,
  payload: Record<string, unknown>,
) {
  return {
    type,
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload,
  };
}

/** A ready bridge that says it can open a terminal, as an image with the host does. */
export async function terminalWorld(
  sessionId: string,
  capabilities: readonly string[] = ["model_switch", "terminal"],
): Promise<{ world: SessionWorld; bridge: TestBridge; client: ClientSocket }> {
  const world = await sessionOnRealDriver(sessionId);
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
  const client = await openClient(world);
  return { world, bridge, client };
}

export function bridgeTerminal(
  bridge: TestBridge,
  action?: string,
): Array<Record<string, unknown>> {
  return bridge
    .frames("bridge.terminal")
    .filter((frame) => action === undefined || frame.action === action);
}

/** Opens a terminal through the command and the bridge's report; returns its id. */
export async function openedTerminal(
  world: SessionWorld,
  bridge: TestBridge,
  client: ClientSocket,
  commandId = "cmd_term_open",
): Promise<string> {
  await client.send(terminalCommand("terminal.open", commandId, { rows: 24, cols: 80 }));
  await waitFor(() => bridgeTerminal(bridge, "open").length >= 1, "the open at the bridge");
  const open = bridgeTerminal(bridge, "open").at(-1) as Record<string, unknown>;
  const terminalId = String(open.terminalId);
  bridge.send({ type: "terminal.started", terminalId });
  await waitFor(
    async () => (await eventsOfType(world.stub, "terminal.opened")).length >= 1,
    "terminal.opened",
  );
  return terminalId;
}
