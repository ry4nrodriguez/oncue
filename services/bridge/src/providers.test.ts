import { FIVE_PROVIDERS_CAPABILITY } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  buildGrantFrame,
  type FrameIdentity,
  type ModelGrantSpec,
  parseSessionFrame,
} from "./frames";
import { opencodeConfig, RELAY_PLACEHOLDER_API_KEY } from "./opencode";
import { PI_PROVIDER_API, piBaseUrl, piConfig, piThinkingLevelMap } from "./pi";
import { BRIDGE_CAPABILITIES } from "./protocol";

const HYDROGEN: ModelGrantSpec = {
  name: "Gemini 4 Hydrogen",
  contextWindow: 1_048_576,
  maxOutput: 65_536,
  effortLevels: ["low", "medium", "high", "xhigh"],
  imageInput: true,
};

const FLASH_LITE: ModelGrantSpec = {
  name: "Gemini 3.5 Flash-Lite",
  contextWindow: 1_114_112,
  maxOutput: 65_536,
  effortLevels: ["minimal", "low", "medium", "high"],
  imageInput: true,
};

const GROK: ModelGrantSpec = {
  name: "Grok 4.7",
  contextWindow: 2_000_000,
  maxOutput: 128_000,
  effortLevels: ["low", "medium", "high"],
  imageInput: true,
};

const MUSE: ModelGrantSpec = {
  name: "Muse Spark 1.3",
  contextWindow: 1_000_000,
  maxOutput: 64_000,
  effortLevels: ["minimal", "low", "medium", "high"],
  imageInput: true,
};

function providerEntry(provider: string, modelId: string, spec: ModelGrantSpec) {
  const config = opencodeConfig({
    relayPort: 5001,
    toolPort: 5002,
    model: { provider, modelId },
    modelSpec: spec,
    secretsDir: "/s",
    attachmentsDir: "/a",
  });
  const providers = config.provider as Record<string, Record<string, unknown>>;
  const models = (providers[provider]?.models ?? {}) as Record<string, Record<string, unknown>>;
  return { model: config.model, provider: providers, variants: models[modelId]?.variants };
}

describe("OpenCode's config for the providers beyond the first two", () => {
  it("gives Google its own client on the versioned base and the thinking level as its variant", () => {
    const { model, provider, variants } = providerEntry("google", "gemini-4-hydrogen", HYDROGEN);
    expect(model).toBe("google/gemini-4-hydrogen");
    expect(Object.keys(provider)).toEqual(["google"]);
    expect(provider.google).toMatchObject({
      npm: "@ai-sdk/google",
      options: { baseURL: "http://127.0.0.1:5001/v1beta", apiKey: RELAY_PLACEHOLDER_API_KEY },
    });
    expect(variants).toEqual({
      low: { thinkingConfig: { thinkingLevel: "low" } },
      medium: { thinkingConfig: { thinkingLevel: "medium" } },
      high: { thinkingConfig: { thinkingLevel: "high" } },
      xhigh: { thinkingConfig: { thinkingLevel: "xhigh" } },
    });
  });

  it("carries Google's minimal level through as a variant", () => {
    const { variants } = providerEntry("google", "gemini-3.5-flash-lite", FLASH_LITE);
    expect(variants).toMatchObject({ minimal: { thinkingConfig: { thinkingLevel: "minimal" } } });
  });

  it.each([
    ["xai", "grok-4.7", GROK],
    ["meta", "muse-spark-1.3", MUSE],
  ] as const)("gives %s OpenAI's Responses client on the relay's /v1 base", (name, id, spec) => {
    const { model, provider, variants } = providerEntry(name, id, spec);
    expect(model).toBe(`${name}/${id}`);
    expect(Object.keys(provider)).toEqual([name]);
    expect(provider[name]).toMatchObject({
      npm: "@ai-sdk/openai",
      options: { baseURL: "http://127.0.0.1:5001/v1", apiKey: RELAY_PLACEHOLDER_API_KEY },
    });
    expect(variants).toEqual(
      Object.fromEntries(
        (spec.effortLevels ?? []).map((level) => [level, { reasoningEffort: level }]),
      ),
    );
  });

  it("names no client package for Anthropic or OpenAI, whose clients OpenCode bundles", () => {
    for (const [name, id] of [
      ["anthropic", "claude-opus-5-5"],
      ["openai", "gpt-6-sol"],
    ] as const) {
      const { provider } = providerEntry(name, id, GROK);
      expect(provider[name]).not.toHaveProperty("npm");
    }
  });
});

describe("Pi's config for the providers beyond the first two", () => {
  it.each([
    ["google", "google-generative-ai", "http://127.0.0.1:7"],
    ["xai", "openai-responses", "http://127.0.0.1:7/v1"],
    ["meta", "openai-responses", "http://127.0.0.1:7/v1"],
  ])("speaks %s's API through the relay", (provider, api, base) => {
    expect(PI_PROVIDER_API[provider]).toBe(api);
    // Pi's Google client adds its own version to a bare origin.
    expect(piBaseUrl(provider, 7)).toBe(base);
    const config = piConfig({
      relayPort: 7,
      toolPort: 8,
      model: { provider, modelId: "m" },
      modelSpec: GROK,
    });
    expect(config.provider).toMatchObject({ api, baseUrl: base });
    // Only Anthropic is told to think adaptively; the others take the level as named.
    expect(config.model).not.toHaveProperty("forceAdaptiveThinking");
  });

  it("maps minimal to minimal for a model that documents it", () => {
    expect(piThinkingLevelMap(FLASH_LITE.effortLevels ?? [])).toEqual({
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });
    const config = piConfig({
      relayPort: 7,
      toolPort: 8,
      model: { provider: "meta", modelId: "muse-spark-1.3" },
      modelSpec: MUSE,
    });
    expect(config.model.thinkingLevelMap).toMatchObject({ minimal: "minimal", xhigh: null });
  });

  it("closes minimal on a model that does not document it", () => {
    expect(piThinkingLevelMap(HYDROGEN.effortLevels ?? [])).toEqual({
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    });
  });
});

describe("BRIDGE_CAPABILITIES", () => {
  it("tells the Worker this bridge takes the five providers and the minimal level", () => {
    expect(BRIDGE_CAPABILITIES).toContain(FIVE_PROVIDERS_CAPABILITY);
    expect(FIVE_PROVIDERS_CAPABILITY).toBe("five_providers");
  });
});

describe("a model grant naming minimal", () => {
  const IDENTITY: FrameIdentity = { sessionId: "sess_1", generation: 3 };

  it("round-trips with minimal as the run's effort and among the model's levels", () => {
    const frame = buildGrantFrame(IDENTITY, {
      kind: "model",
      grantId: "grant_1",
      expiresAt: "2026-12-03T00:10:00.000Z",
      token: "ot1.token",
      brokerOrigin: "https://broker.example",
      model: { provider: "google", modelId: "gemini-3.5-flash-lite" },
      runtime: "opencode",
      effort: "minimal",
      modelSpec: FLASH_LITE,
      workspace: "none",
      catalog: [{ provider: "meta", modelId: "muse-spark-1.3", spec: MUSE }],
    });
    expect(parseSessionFrame(IDENTITY, frame)).toEqual({ kind: "grant", frame });
  });
});
