import type { ModelConnectionRow, ModelSpecSummary } from "@oncue/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AddConnectionForm } from "@/features/model-connections/AddConnectionForm";
import { PROVIDER_MARK } from "@/features/model-connections/connection-status";
import { runnableCatalog } from "@/features/session/AgentChip";
import { unconnectedRowsOf } from "@/features/session/ModelPicker";
import { ModelProvidersSection } from "./ModelProvidersSection";

// Google, xAI and Meta beside the first two providers, and a Worker from
// before them, which lists only Anthropic and OpenAI.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function spec(modelId: string, name: string, effort: ModelSpecSummary["effort"]): ModelSpecSummary {
  return {
    modelId,
    name,
    contextWindow: 1_048_576,
    effort,
    defaultEffort: effort?.[0] ?? null,
    price: { inputPerMTok: 1.5, outputPerMTok: 7.5 },
    status: "current",
    recommended: true,
  };
}

const OPUS = spec("claude-opus-5-5", "Claude Opus 5.5", ["low", "high"]);
const SOL = spec("gpt-6.2-sol", "GPT-6.2 Sol", ["low", "medium"]);
const LITE = spec("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", [
  "minimal",
  "low",
  "medium",
  "high",
]);
const GROK = spec("grok-4.7", "Grok 4.7", ["low", "high"]);
const SPARK = spec("muse-spark-1.3", "Muse Spark 1.3", ["minimal", "max"]);

const FULL = { anthropic: [OPUS], openai: [SOL], google: [LITE], xai: [GROK], meta: [SPARK] };
const OLDER = { anthropic: [OPUS], openai: [SOL] };

const XAI_KEY: ModelConnectionRow = {
  connectionId: "c_x",
  provider: "xai",
  status: "active",
  providerAccountHint: "...wxyz",
  lastValidatedAt: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  activeSessions: 0,
};

function listWith(catalog: unknown, connections: readonly ModelConnectionRow[] = []) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => jsonResponse(200, { connections, catalog, pricesAsOf: "2026-12-03" })),
  );
}

describe("Settings, Model providers, with the later providers", () => {
  it("draws a card for Google, xAI and Meta with their models and the minimal level", async () => {
    listWith(FULL, [XAI_KEY]);
    render(<ModelProvidersSection />);
    await screen.findByTestId("provider-card-anthropic");
    for (const provider of ["openai", "google", "xai", "meta"]) {
      expect(screen.getByTestId(`provider-card-${provider}`)).not.toBeNull();
    }
    const google = screen.getByTestId("provider-card-google");
    expect(within(google).getByRole("button", { name: "Connect Google" })).not.toBeNull();
    expect(within(google).getByTestId("model-row-gemini-3.5-flash-lite").textContent).toContain(
      "minimal · low · medium · high",
    );
    const xai = screen.getByTestId("provider-card-xai");
    expect(within(xai).getByRole("button", { name: "Replace the xAI key" })).not.toBeNull();
    expect(
      within(screen.getByTestId("provider-card-meta")).getByText(/Muse Spark 1.3/),
    ).not.toBeNull();
  });

  it("draws only Anthropic and OpenAI for a Worker that lists no other provider", async () => {
    listWith(OLDER);
    render(<ModelProvidersSection />);
    await screen.findByTestId("provider-card-anthropic");
    expect(screen.getByTestId("provider-card-openai")).not.toBeNull();
    expect(screen.queryByTestId("provider-card-google")).toBeNull();
    expect(screen.queryByTestId("provider-card-meta")).toBeNull();
  });
});

describe("the key form with the later providers", () => {
  it("offers all five providers and posts the one chosen", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(201, { connection: { ...XAI_KEY, provider: "meta", connectionId: "c_m" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const onSaved = vi.fn();
    render(<AddConnectionForm primaryLabel="Connect" onSaved={onSaved} />);
    for (const name of ["Anthropic", "OpenAI", "Google", "xAI", "Meta"]) {
      expect(screen.getByRole("radio", { name })).not.toBeNull();
    }
    fireEvent.click(screen.getByRole("radio", { name: "Meta" }));
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "meta-test-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      provider: "meta",
      credential: "meta-test-key",
    });
  });

  it("draws a mark for every provider", () => {
    for (const provider of ["google", "xai", "meta"] as const) {
      const Mark = PROVIDER_MARK[provider];
      const { container } = render(<Mark className="h-4" />);
      expect(container.querySelector("svg path")).not.toBeNull();
      cleanup();
    }
  });
});

describe("the composer with the later providers", () => {
  it("lists a later provider's models with a Connect, in Settings' order", () => {
    const anthropicKey = { id: "mc_a", label: "Anthropic key", provider: "anthropic" as const };
    expect(unconnectedRowsOf([anthropicKey], FULL).map((row) => row.provider)).toEqual([
      "openai",
      "google",
      "xai",
      "meta",
    ]);
    expect(unconnectedRowsOf([anthropicKey], OLDER).map((row) => row.provider)).toEqual(["openai"]);
  });

  it("keeps a later provider's models only for a harness that runs it", () => {
    const harness = {
      id: "opencode" as const,
      name: "OpenCode",
      providers: ["anthropic", "openai", "google"] as const,
      state: "ready" as const,
    };
    expect(runnableCatalog(FULL, harness)).toEqual({
      anthropic: [OPUS],
      openai: [SOL],
      google: [LITE],
      xai: [],
      meta: [],
    });
    expect(runnableCatalog(OLDER, harness)).toEqual({ anthropic: [OPUS], openai: [SOL] });
  });
});
