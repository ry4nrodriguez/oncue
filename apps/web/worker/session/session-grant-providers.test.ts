// The model grant's catalog and facts as each bridge can read them: a bridge
// that names the newer providers in its hello is sent every model, and one
// that names nothing is sent only the rows an older bridge parses.

import { runInDurableObject } from "cloudflare:test";
import { FIVE_PROVIDERS_CAPABILITY } from "@oncue/protocol";
import { testModelRecord } from "@oncue/protocol/testing";
import { describe, expect, it, vi } from "vitest";
import {
  connectBridge,
  registerSessionWorlds,
  sessionOnRealDriver,
  waitFor,
} from "../test/session-world";
import { parseBridgeControlFrame } from "./object/wire";

vi.setConfig({ testTimeout: 30_000 });

registerSessionWorlds();

type CatalogRow = {
  provider: string;
  modelId: string;
  spec: { effortLevels: string[] | null };
};

async function firstModelGrant(
  sessionId: string,
  model: { provider: string; modelId: string; effort: "high" | "minimal" | null },
  helloCapabilities?: readonly string[],
): Promise<Record<string, unknown>> {
  const world = await sessionOnRealDriver(sessionId, {
    body: { model: { ...testModelRecord(), ...model } },
  });
  const bridge = await connectBridge(world);
  await bridge.hello(helloCapabilities);
  await waitFor(() => bridge.grants("model").length >= 1, "the model grant");
  return bridge.grants("model")[0] as Record<string, unknown>;
}

function providersOf(grant: Record<string, unknown>): string[] {
  return [...new Set((grant.catalog as CatalogRow[]).map((row) => row.provider))];
}

describe("the model grant's connections", () => {
  it("offers the connection tools only on a deployment with a provider on", async () => {
    const off = await firstModelGrant("sess_grant_connections_off", {
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      effort: "high",
    });
    // The test deployment turns no provider on.
    expect(off.connections).toBe(false);

    const world = await sessionOnRealDriver("sess_grant_connections_on", {
      body: { model: { ...testModelRecord(), provider: "anthropic", modelId: "claude-opus-5-5" } },
    });
    await runInDurableObject(world.stub, (instance) => {
      (instance as unknown as { env: Record<string, unknown> }).env.ONCUE_CONNECTIONS = "notion";
    });
    const bridge = await connectBridge(world);
    await bridge.hello();
    await waitFor(() => bridge.grants("model").length >= 1, "the model grant");
    expect((bridge.grants("model")[0] as Record<string, unknown>).connections).toBe(true);
    // The binding may be shared with later tests, so it goes back as it was.
    await runInDurableObject(world.stub, (instance) => {
      (instance as unknown as { env: Record<string, unknown> }).env.ONCUE_CONNECTIONS = "";
    });
  });
});

describe("the model grant for each bridge", () => {
  it("sends a bridge that names the newer providers every model, with the run's facts", async () => {
    const grant = await firstModelGrant(
      "sess_grant_five",
      { provider: "google", modelId: "gemini-4-hydrogen", effort: "high" },
      [FIVE_PROVIDERS_CAPABILITY, "model_switch"],
    );
    expect(providersOf(grant)).toEqual(["anthropic", "openai", "google", "xai", "meta"]);
    expect(grant).toMatchObject({
      model: { provider: "google", modelId: "gemini-4-hydrogen" },
      effort: "high",
      modelSpec: { name: "Gemini 4 Hydrogen", contextWindow: 1_048_576 },
    });
    const levels = (grant.catalog as CatalogRow[]).flatMap((row) => row.spec.effortLevels ?? []);
    expect(levels).toContain("minimal");
  });

  it("sends a bridge that names nothing in its hello only the first providers' rows, none with minimal", async () => {
    const grant = await firstModelGrant("sess_grant_first", {
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      effort: "high",
    });
    expect(providersOf(grant)).toEqual(["anthropic", "openai"]);
    for (const row of grant.catalog as CatalogRow[]) {
      expect(row.spec.effortLevels ?? []).not.toContain("minimal");
    }
    // Its own model is one it knows, so its facts still ride along.
    expect(grant).toMatchObject({ modelSpec: { name: "Claude Opus 5.5" } });
  });

  it("grants a newer provider's model to an older bridge without its facts, which that bridge refuses", async () => {
    const grant = await firstModelGrant("sess_grant_first_google", {
      provider: "google",
      modelId: "gemini-4-hydrogen",
      effort: "high",
    });
    expect(grant).toMatchObject({ model: { provider: "google" }, modelSpec: null });
    expect(providersOf(grant)).toEqual(["anthropic", "openai"]);
  });
});

describe("parseBridgeControlFrame", () => {
  const hello = (extra: Record<string, unknown>) =>
    parseBridgeControlFrame(JSON.stringify({ type: "bridge.hello", ...extra }));

  it("reads a hello's capabilities, and none from an older bridge's hello", () => {
    expect(hello({ capabilities: ["five_providers", "terminal"] })).toEqual({
      kind: "hello",
      capabilities: ["five_providers", "terminal"],
    });
    expect(hello({})).toEqual({ kind: "hello", capabilities: null });
    expect(hello({ capabilities: [] })).toEqual({ kind: "hello", capabilities: [] });
  });

  it("reads anything but a short list of short names as none", () => {
    for (const capabilities of [
      "five_providers",
      [1],
      [""],
      ["x".repeat(65)],
      Array.from({ length: 33 }, (_, index) => `c${index}`),
      null,
    ]) {
      expect(hello({ capabilities })).toEqual({ kind: "hello", capabilities: null });
    }
    expect(hello({ capabilities: ["x".repeat(64)] })).toMatchObject({
      capabilities: ["x".repeat(64)],
    });
  });

  it("reads a heartbeat, and nothing from a frame that is not an object", () => {
    expect(parseBridgeControlFrame('{"type":"bridge.heartbeat"}')).toEqual({ kind: "heartbeat" });
    for (const raw of ["null", "3", '"bridge.hello"', "not json", '{"type":"run.paused"}']) {
      expect(parseBridgeControlFrame(raw)).toBeNull();
    }
  });
});
