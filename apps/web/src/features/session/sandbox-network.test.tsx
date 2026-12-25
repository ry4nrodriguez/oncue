import { DEFAULT_REPOSITORY_EGRESS, type RepositoryRow } from "@oncue/client";
import { emptyView, foldEvents, PACKAGE_REGISTRY_HOSTS } from "@oncue/protocol";
import { makeCommittedEvent } from "@oncue/protocol/testing";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedHosts, SandboxNetwork } from "./SandboxNetwork";
import { type PanelTab, SessionPanel } from "./SessionPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ROW: RepositoryRow = {
  repositoryConnectionId: "rc_1",
  fullName: "acme/widgets",
  defaultBranch: "main",
  status: "verified",
  removedAt: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  egress: DEFAULT_REPOSITORY_EGRESS,
};

function listing(rows: readonly RepositoryRow[]) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const sent = JSON.parse(String(init.body)) as RepositoryRow["egress"];
      return new Response(
        JSON.stringify({ repository: { ...rows[0], egress: { ...sent, updatedAt: null } } }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ repositories: rows }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("allowedHosts", () => {
  it("names what each preset reaches", () => {
    expect(allowedHosts({ preset: "all_public_https", extraHosts: [] })).toBe(
      "Any public host over HTTPS on port 443.",
    );
    expect(allowedHosts({ preset: "none", extraHosts: [] })).toBe("OnCue and GitHub only.");
    const listed = allowedHosts({ preset: "package_managers", extraHosts: ["api.example.com"] });
    expect(listed.startsWith(`OnCue, GitHub, ${PACKAGE_REGISTRY_HOSTS[0]}`)).toBe(true);
    expect(listed.endsWith("api.example.com.")).toBe(true);
  });
});

describe("SandboxNetwork", () => {
  it("shows the sandbox's preset and no waiting line while the repository agrees", async () => {
    listing([
      { ...ROW, egress: { preset: "none", extraHosts: ["a.example.com"], updatedAt: null } },
    ]);
    render(
      <SandboxNetwork network={{ preset: "none", extraHosts: [] }} repository="acme/widgets" />,
    );
    expect(screen.getByTestId("panel-modal-network-preset").textContent).toBe("None");
    await waitFor(() => expect(screen.getByTestId("panel-modal-network-change")).not.toBeNull());
    expect(screen.queryByTestId("panel-modal-network-waiting")).toBeNull();
    expect(screen.getByTestId("panel-modal-network").textContent).toContain(
      "OnCue and GitHub stay reachable under every preset",
    );
  });

  it("says a changed preset waits for the next sandbox, and changes it for the repository", async () => {
    const fetchMock = listing([
      {
        ...ROW,
        egress: { preset: "package_managers", extraHosts: ["b.example.com"], updatedAt: null },
      },
    ]);
    render(
      <SandboxNetwork
        network={{ preset: "package_managers", extraHosts: ["a.example.com"] }}
        repository="acme/widgets"
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("panel-modal-network-waiting").textContent).toContain(
        "now uses Package managers and listed domains. It applies when the sandbox next starts",
      ),
    );

    fireEvent.click(screen.getByTestId("panel-modal-network-change"));
    const picker = screen.getByTestId("repository-network");
    expect(picker.textContent).toContain("Network access for every session of acme/widgets");
    fireEvent.change(within(picker).getByTestId("network-hosts"), {
      target: { value: "a.example.com" },
    });
    fireEvent.click(within(picker).getByTestId("network-save"));
    await waitFor(() => expect(screen.queryByTestId("panel-modal-network-waiting")).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/repositories/rc_1/egress",
      expect.objectContaining({ method: "PUT" }),
    );
    fireEvent.click(screen.getByTestId("panel-modal-network-change"));
    expect(screen.queryByTestId("repository-network")).toBeNull();
  });

  it("reads a preset other than package managers with its stored hosts as the same policy", async () => {
    listing([
      { ...ROW, egress: { preset: "none", extraHosts: ["a.example.com"], updatedAt: null } },
    ]);
    render(
      <SandboxNetwork
        network={{ preset: "all_public_https", extraHosts: [] }}
        repository="acme/widgets"
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("panel-modal-network-waiting").textContent).toContain(
        "now uses None",
      ),
    );
  });

  it("shows nothing before an attachment for a session with no repository, and asks nothing", () => {
    const fetchMock = listing([ROW]);
    const { container } = render(<SandboxNetwork network={null} repository="No repository" />);
    expect(container.textContent).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the preset alone when the repository is not listed or the list cannot be read", async () => {
    listing([{ ...ROW, fullName: "acme/other" }]);
    render(
      <SandboxNetwork network={{ preset: "none", extraHosts: [] }} repository="acme/widgets" />,
    );
    expect(screen.getByTestId("panel-modal-network-preset").textContent).toBe("None");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId("panel-modal-network-change")).toBeNull();
    cleanup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 500 })),
    );
    render(<SandboxNetwork network={null} repository="acme/widgets" />);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId("panel-modal-network")).toBeNull();
  });

  it("is on the Modal tab, from the sandbox's attachment", async () => {
    listing([ROW]);
    const view = foldEvents([
      makeCommittedEvent(
        "sandbox.provisioning",
        { payload: { provider: "modal" } },
        { sessionSequence: 1 },
      ),
      makeCommittedEvent(
        "sandbox.attached",
        {
          payload: {
            provider: "modal",
            network: { preset: "package_managers", extraHosts: ["api.example.com"] },
          },
        },
        { sessionSequence: 2 },
      ),
    ]);
    render(
      <SessionPanel
        view={view}
        sessionId="sess_1"
        open={["modal"] as readonly PanelTab[]}
        active="modal"
        reviewTarget={{ tab: "review", scope: "session", runId: null }}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onClose={() => {}}
        onReviewTargetChange={() => {}}
        branch={{ named: null, repository: "acme/widgets" }}
        sandbox={undefined}
      />,
    );
    expect(screen.getByTestId("panel-modal-network-preset").textContent).toBe(
      "Package managers and listed domains, 1 listed host",
    );
    await waitFor(() => expect(screen.getByTestId("panel-modal-network-waiting")).not.toBeNull());
    expect(emptyView().sandbox.network).toBeNull();
  });
});
