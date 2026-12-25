import {
  DEFAULT_REPOSITORY_EGRESS,
  parseListRepositoriesResponse,
  parseSaveEgressResponse,
} from "@oncue/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listRepositories,
  removeRepository,
  requestGitHubInstallUrl,
  restoreRepository,
  saveRepositoryEgress,
} from "./repositories";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ROW = {
  repositoryConnectionId: "rc_1",
  fullName: "acme/oncue",
  defaultBranch: "main",
  status: "verified",
  createdAt: "2026-08-01T00:00:00.000Z",
};

describe("listRepositories", () => {
  it("GETs the collection and returns the parsed result", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ repositories: [{ ...ROW, removedAt: null }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(await listRepositories()).toEqual({
      kind: "listed",
      repositories: [{ ...ROW, removedAt: null, egress: DEFAULT_REPOSITORY_EGRESS }],
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/repositories");
  });

  it("treats a network failure as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await listRepositories()).toEqual({ kind: "unreachable" });
  });

  it("treats an unparseable body as unreachable rather than throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("not json", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    expect(await listRepositories()).toEqual({ kind: "unreachable" });
  });
});

describe("requestGitHubInstallUrl", () => {
  it("POSTs to the install-url endpoint and returns the minted URL", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ installUrl: "https://github.com/apps/oncue" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await requestGitHubInstallUrl();

    expect(result).toEqual({ kind: "minted", installUrl: "https://github.com/apps/oncue" });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/github/install-url");
    expect(init?.method).toBe("POST");
  });

  it("treats a network failure as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    expect(await requestGitHubInstallUrl()).toEqual({ kind: "unreachable" });
  });
});

describe("removeRepository and restoreRepository", () => {
  it("DELETEs the repository and POSTs its restore, returning the parsed row", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ repository: ROW }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    expect(await removeRepository("rc_1")).toEqual({
      kind: "updated",
      repository: { ...ROW, removedAt: null, egress: DEFAULT_REPOSITORY_EGRESS },
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/repositories/rc_1", { method: "DELETE" });
    expect(await restoreRepository("rc_1")).toMatchObject({ kind: "updated" });
    expect(fetchMock).toHaveBeenCalledWith("/api/repositories/rc_1/restore", { method: "POST" });
  });

  it("treats a network failure as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await removeRepository("rc_1")).toEqual({ kind: "unreachable" });
    expect(await restoreRepository("rc_1")).toEqual({ kind: "unreachable" });
  });
});

describe("the network preset", () => {
  const EGRESS = {
    preset: "package_managers",
    extraHosts: ["api.example.com"],
    updatedAt: "2026-11-21T00:00:00.000Z",
  };

  it("parses a row's preset, and refuses a preset or host it does not know", () => {
    expect(
      parseListRepositoriesResponse(200, { repositories: [{ ...ROW, egress: EGRESS }] }),
    ).toEqual({ kind: "listed", repositories: [{ ...ROW, removedAt: null, egress: EGRESS }] });
    expect(
      parseListRepositoriesResponse(200, {
        repositories: [{ ...ROW, egress: { preset: "none", extraHosts: [] } }],
      }),
    ).toMatchObject({ repositories: [{ egress: { preset: "none", updatedAt: null } }] });
    for (const egress of [
      null,
      { preset: "open", extraHosts: [] },
      { preset: "none" },
      { preset: "none", extraHosts: ["http://x.example.com"] },
    ]) {
      expect(parseListRepositoriesResponse(200, { repositories: [{ ...ROW, egress }] })).toEqual({
        kind: "unreachable",
      });
    }
  });

  it("reads the save's answers", () => {
    expect(parseSaveEgressResponse(200, { repository: { ...ROW, egress: EGRESS } })).toEqual({
      kind: "saved",
      repository: { ...ROW, removedAt: null, egress: EGRESS },
    });
    expect(
      parseSaveEgressResponse(400, {
        error: "invalid_host",
        host: "10.0.0.1",
        reason: "ip_address",
      }),
    ).toEqual({ kind: "invalid_host", host: "10.0.0.1", reason: "ip_address" });
    expect(parseSaveEgressResponse(400, { error: "too_many_hosts", limit: 50 })).toEqual({
      kind: "too_many_hosts",
      limit: 50,
    });
    expect(parseSaveEgressResponse(400, { error: "invalid_request" })).toEqual({
      kind: "unreachable",
    });
    expect(parseSaveEgressResponse(400, null)).toEqual({ kind: "unreachable" });
    expect(parseSaveEgressResponse(404, null)).toEqual({ kind: "not_found" });
    expect(parseSaveEgressResponse(403, null)).toEqual({ kind: "denied" });
  });

  it("PUTs the preset and hosts, and treats a network failure as unreachable", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ repository: { ...ROW, egress: EGRESS } }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await saveRepositoryEgress("rc_1", "package_managers", ["api.example.com"]),
    ).toMatchObject({ kind: "saved" });
    expect(fetchMock).toHaveBeenCalledWith("/api/repositories/rc_1/egress", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ preset: "package_managers", extraHosts: ["api.example.com"] }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await saveRepositoryEgress("rc_1", "none", [])).toEqual({ kind: "unreachable" });
  });
});
