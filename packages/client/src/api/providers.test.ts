import { describe, expect, it } from "vitest";
import { catalogWithRetired } from "../context-meter";
import { PROVIDER_LABEL } from "../model-name";
import { parseListConnectionsResponse } from "./model-connections";
import { modelRefusalCopy, parseCreateSessionResponse } from "./sessions";
import {
  catalogModels,
  catalogProviders,
  isModelProvider,
  MODEL_PROVIDERS,
  type ModelSpecSummary,
  parseCatalog,
  parseInactiveModelConnection,
  parseModelSpec,
  parseRetiredModels,
  parseSetupState,
} from "./setup";

const hydrogen = {
  modelId: "gemini-4-hydrogen",
  name: "Gemini 4 Hydrogen",
  contextWindow: 1_048_576,
  effort: ["low", "medium", "high", "xhigh"],
  defaultEffort: "high",
  price: { inputPerMTok: 1.5, outputPerMTok: 7.5 },
  status: "current",
  recommended: true,
};

const lite = {
  ...hydrogen,
  modelId: "gemini-3.5-flash-lite",
  name: "Gemini 3.5 Flash-Lite",
  effort: ["minimal", "low", "medium", "high"],
  defaultEffort: "minimal",
  recommended: false,
};

const sol = {
  modelId: "gpt-6.2-sol",
  name: "GPT-6.2 Sol",
  contextWindow: 1_050_000,
  effort: ["low", "medium"],
  defaultEffort: "medium",
  price: { inputPerMTok: 2, outputPerMTok: 10 },
  status: "current",
  recommended: true,
};

describe("the five providers", () => {
  it("lists them in order, each with its name", () => {
    expect(MODEL_PROVIDERS).toEqual(["anthropic", "openai", "google", "xai", "meta"]);
    expect(MODEL_PROVIDERS.map((provider) => PROVIDER_LABEL[provider])).toEqual([
      "Anthropic",
      "OpenAI",
      "Google",
      "xAI",
      "Meta",
    ]);
  });

  it("knows only the ids the broker uses", () => {
    for (const provider of MODEL_PROVIDERS) {
      expect(isModelProvider(provider)).toBe(true);
    }
    for (const other of ["Google", "gemini", "mistral", "", 3, null, undefined]) {
      expect(isModelProvider(other)).toBe(false);
    }
  });
});

describe("a catalog with the later providers", () => {
  it("reads every provider's list a newer Worker sends", () => {
    const catalog = parseCatalog({
      anthropic: [],
      openai: [sol],
      google: [hydrogen, lite],
      xai: [],
      meta: [],
    });
    expect(catalog).toEqual({
      anthropic: [],
      openai: [sol],
      google: [hydrogen, lite],
      xai: [],
      meta: [],
    });
    if (catalog === null) {
      throw new Error("no catalog");
    }
    expect(catalogProviders(catalog)).toEqual(["anthropic", "openai", "google", "xai", "meta"]);
    expect(catalogModels(catalog, "google")).toEqual([hydrogen, lite]);
  });

  it("reads an older Worker's catalog as offering only Anthropic and OpenAI", () => {
    const catalog = parseCatalog({ anthropic: [], openai: [sol] });
    expect(catalog).toEqual({ anthropic: [], openai: [sol] });
    if (catalog === null) {
      throw new Error("no catalog");
    }
    expect(catalogProviders(catalog)).toEqual(["anthropic", "openai"]);
    expect(catalogModels(catalog, "meta")).toEqual([]);
  });

  it("leaves out a later provider's unreadable list, keeping the rest", () => {
    expect(
      parseCatalog({ anthropic: [], openai: [sol], google: [{}], xai: "no", meta: [hydrogen] }),
    ).toEqual({ anthropic: [], openai: [sol], meta: [hydrogen] });
    // Anthropic's and OpenAI's lists are still required whole.
    expect(parseCatalog({ anthropic: [], google: [hydrogen] })).toBeNull();
  });

  it("drops a later provider's retired rows from what a picker reads", () => {
    expect(
      parseCatalog({ anthropic: [], openai: [], xai: [{ ...sol, status: "history_only" }] }),
    ).toEqual({ anthropic: [], openai: [], xai: [] });
  });

  it("reads the minimal effort level", () => {
    expect(parseModelSpec(lite)).toMatchObject({ effort: lite.effort, defaultEffort: "minimal" });
  });

  it("reads a later provider's retired models, and adds them to its list for the meter", () => {
    const retired = parseRetiredModels({ google: [{ ...lite, status: "history_only" }] });
    expect(retired).toEqual({ google: [{ ...lite, status: "history_only" }] });
    const merged = catalogWithRetired(
      { anthropic: [], openai: [], google: [hydrogen as ModelSpecSummary] },
      retired ?? undefined,
    );
    expect(merged).toEqual({
      anthropic: [],
      openai: [],
      google: [hydrogen, { ...lite, status: "history_only" }],
    });
    // A provider the catalog left out and nothing retired for stays out.
    expect(catalogWithRetired({ anthropic: [], openai: [] }, { anthropic: [] })).toEqual({
      anthropic: [],
      openai: [],
    });
  });
});

describe("a later provider's keys", () => {
  it("carries a connection on Google, xAI or Meta with its model", () => {
    expect(
      parseSetupState({
        kind: "connect_modal",
        modelConnections: [
          { modelConnectionId: "m1", label: "Grok", provider: "xai", modelId: "grok-4.7" },
        ],
      }),
    ).toEqual({
      kind: "connect_modal",
      modelConnections: [
        { modelConnectionId: "m1", label: "Grok", provider: "xai", modelId: "grok-4.7" },
      ],
    });
  });

  it("names a later provider's key that stopped working", () => {
    expect(
      parseInactiveModelConnection({
        modelConnectionId: "mc_1",
        provider: "meta",
        status: "invalid",
        activeSessions: 1,
      }),
    ).toEqual({
      modelConnectionId: "mc_1",
      provider: "meta",
      status: "invalid",
      activeSessions: 1,
    });
  });

  it("lists a later provider's connection row in Settings", () => {
    const result = parseListConnectionsResponse(200, {
      connections: [
        {
          connectionId: "mc_g",
          provider: "google",
          status: "active",
          providerAccountHint: "...abcd",
          lastValidatedAt: null,
          createdAt: "2026-12-03T00:00:00Z",
        },
      ],
      catalog: { anthropic: [], openai: [], google: [hydrogen] },
      pricesAsOf: "2026-12-03",
    });
    expect(result).toMatchObject({
      kind: "listed",
      connections: [{ connectionId: "mc_g", provider: "google" }],
    });
  });

  it("names the provider that rejected a key", () => {
    const result = parseCreateSessionResponse(409, {
      error: "model_key_rejected",
      provider: "google",
    });
    expect(result).toEqual({ kind: "model_refused", reason: "key_rejected", provider: "google" });
    expect(modelRefusalCopy("key_rejected", "xai")).toMatch(/^xAI rejected this key/);
  });
});
