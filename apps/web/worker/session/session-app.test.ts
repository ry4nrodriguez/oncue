/**
 * Record 08's app: `app.start` and `app.stop` from a client reach the
 * bridge once its runtime is ready, and the bridge's `environment.app` and
 * `environment.services` reports are committed like any other sandbox event.
 */

import { describe, expect, it } from "vitest";
import {
  eventsOfType,
  openClient,
  readyBridge,
  registerSessionWorlds,
  sessionOnRealDriver,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";

registerSessionWorlds();

function appCommand(type: "app.start" | "app.stop", commandId: string) {
  return {
    type,
    commandId,
    runId: null,
    issuedAt: WORLD_TIME,
    expected: { scope: "session", state: "active" },
    payload: {},
  };
}

describe("the repository's app", () => {
  it("app.start and app.stop reach the bridge, and its reports are committed", async () => {
    const world = await sessionOnRealDriver("sess_app_start");
    const bridge = await readyBridge(world);
    const client = await openClient(world);

    await client.send(appCommand("app.start", "cmd_app_start"));
    await waitFor(() => bridge.commands("app.start").length === 1, "app.start at the bridge");
    expect(bridge.commands("app.start")[0]).toMatchObject({
      command: { type: "app.start", payload: {} },
    });
    bridge.ack({ commandId: "cmd_app_start" });
    bridge.send(
      bridge.event("environment.app", {
        runId: null,
        payload: {
          appRunId: "app_1",
          state: "ready",
          port: 3000,
          durationMs: 1200,
          exitCode: null,
          reason: null,
          outputTail: null,
        },
      }),
    );
    bridge.send(
      bridge.event("environment.services", {
        runId: null,
        payload: { services: [{ name: "redis", outcome: "started", durationMs: 300 }] },
      }),
    );
    await waitFor(
      async () => (await eventsOfType(world.stub, "environment.app")).length === 1,
      "the app's report",
    );
    expect((await eventsOfType(world.stub, "environment.services"))[0]?.payload).toEqual({
      services: [{ name: "redis", outcome: "started", durationMs: 300 }],
    });

    await client.send(appCommand("app.stop", "cmd_app_stop"));
    await waitFor(() => bridge.commands("app.stop").length === 1, "app.stop at the bridge");
  });
});
