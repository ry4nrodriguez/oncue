import type { ModelConnectionRow, RuntimeSummary } from "@oncue/client";
import { withHarnessNotInstalled } from "@oncue/protocol/testing";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listModelConnections = vi.fn();
vi.mock("@/lib/api/model-connections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/model-connections")>()),
  listModelConnections: () => listModelConnections(),
}));

const { HarnessesSection } = await import("./HarnessesSection");

function summary(id: string): RuntimeSummary {
  return { id, name: id, providers: [], images: true, holdsToolCalls: true };
}

function key(
  provider: "anthropic" | "openai",
  status: ModelConnectionRow["status"],
): ModelConnectionRow {
  return {
    connectionId: `mc_${provider}_${status}`,
    provider,
    status,
    providerAccountHint: null,
    lastValidatedAt: null,
    createdAt: "2026-09-27T00:00:00.000Z",
    activeSessions: 0,
  };
}

function listed(connections: readonly ModelConnectionRow[]) {
  return {
    kind: "listed",
    connections,
    catalog: { anthropic: [], openai: [] },
    pricesAsOf: "2026-09-25",
  };
}

beforeEach(() => {
  listModelConnections.mockReset();
});
afterEach(cleanup);

function renderSection(
  enabled: readonly RuntimeSummary[] | undefined,
  connected: ReadonlySet<"anthropic" | "openai"> = new Set(),
) {
  render(
    <MemoryRouter>
      <HarnessesSection enabled={enabled} connected={connected} />
    </MemoryRouter>,
  );
}

describe("Settings, Harnesses", () => {
  it("lists every harness the image installs, each in one of its states", async () => {
    // An Anthropic key only (and a revoked OpenAI one, which counts for nothing);
    // OpenCode and Codex enabled.
    listModelConnections.mockResolvedValue(
      listed([key("anthropic", "active"), key("openai", "revoked")]),
    );
    renderSection([summary("opencode"), summary("codex")]);
    const list = await screen.findByRole("list", { name: "Harnesses" });
    // Pi, Claude Code and Antigravity are installed and not enabled here.
    expect(within(list).getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getByTestId("harness-antigravity")).toBeTruthy();

    const opencode = screen.getByTestId("harness-opencode");
    expect(within(opencode).getByText("OpenCode")).toBeTruthy();
    expect(
      within(opencode).getByText("Works with Anthropic, OpenAI, Google, xAI and Meta keys"),
    ).toBeTruthy();
    expect(within(opencode).getByText("Ready")).toBeTruthy();
    expect(within(opencode).queryByRole("link")).toBeNull();

    const codex = screen.getByTestId("harness-codex");
    expect(within(codex).getByText("Works with an OpenAI key")).toBeTruthy();
    expect(within(codex).queryByText("Connect an OpenAI key")).toBeNull();
    const connect = within(codex).getByRole("link", { name: "Connect an OpenAI key for Codex" });
    expect(connect.getAttribute("href")).toBe("/settings/model-providers");
    expect(connect.textContent).toBe("Connect");
  });

  it("shows nothing of a harness the image does not install, even when the Worker names it", () =>
    withHarnessNotInstalled("pi", () =>
      withHarnessNotInstalled("claude", async () => {
        listModelConnections.mockResolvedValue(listed([key("anthropic", "active")]));
        renderSection([summary("opencode"), summary("pi"), summary("claude")]);
        const list = await screen.findByRole("list", { name: "Harnesses" });
        // Codex and Antigravity are installed, so they stay listed.
        expect(within(list).getAllByRole("listitem")).toHaveLength(3);
        expect(screen.queryByTestId("harness-pi")).toBeNull();
        expect(screen.queryByTestId("harness-claude")).toBeNull();
        expect(screen.queryByText("Claude Code")).toBeNull();
        expect(screen.queryByText("Pi")).toBeNull();
      }),
    ));

  it("asks for any of the keys a harness takes", async () => {
    listModelConnections.mockResolvedValue(listed([]));
    renderSection([summary("opencode")]);
    expect(
      within(await screen.findByTestId("harness-opencode")).getByRole("link", {
        name: "Connect an Anthropic, OpenAI, Google, xAI or Meta key for OpenCode",
      }).textContent,
    ).toBe("Connect");
  });

  it("enables OpenCode alone when the Worker sent no list", async () => {
    listModelConnections.mockResolvedValue(listed([key("openai", "active")]));
    renderSection(undefined);
    expect(within(await screen.findByTestId("harness-opencode")).getByText("Ready")).toBeTruthy();
    expect(within(screen.getByTestId("harness-codex")).getByText("Not available yet")).toBeTruthy();
  });

  it("draws from the identity's keys at once, and keeps them when the fresh read fails", async () => {
    let resolve: (value: unknown) => void = () => {};
    listModelConnections.mockReturnValue(new Promise((done) => (resolve = done)));
    renderSection([summary("opencode"), summary("codex")], new Set(["openai"]));
    expect(within(screen.getByTestId("harness-codex")).getByText("Ready")).toBeTruthy();
    resolve({ kind: "unreachable" });
    await Promise.resolve();
    expect(within(screen.getByTestId("harness-codex")).getByText("Ready")).toBeTruthy();
  });

  it("lets the fresh read correct a stale identity", async () => {
    listModelConnections.mockResolvedValue(listed([key("openai", "active")]));
    renderSection([summary("opencode"), summary("codex")], new Set());
    expect(within(screen.getByTestId("harness-codex")).getByText("Connect")).toBeTruthy();
    expect(await within(screen.getByTestId("harness-codex")).findByText("Ready")).toBeTruthy();
  });
});
