import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readRepositoryConnectionDefaults,
  readSessionConnections,
  setRepositoryConnectionDefaults,
  setSessionConnections,
} from "./session-connections";

afterEach(() => {
  vi.unstubAllGlobals();
});

const CHOICES = [{ connectionId: "tc_1", access: "read" as const }];

describe("the connection choice calls", () => {
  it("reads and sets a session's choice at its own path", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ connections: CHOICES }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    expect(await readSessionConnections("s/1")).toEqual({ kind: "read", connections: CHOICES });
    expect(await setSessionConnections("s/1", CHOICES)).toEqual({
      kind: "read",
      connections: CHOICES,
    });
    expect(fetchImpl.mock.calls).toEqual([
      ["/api/sessions/s%2F1/connections", {}],
      [
        "/api/sessions/s%2F1/connections",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ connections: CHOICES }),
        },
      ],
    ]);
  });

  it("reads and sets a repository's defaults at its own path", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ error: "invalid_request" }, { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    expect(await readRepositoryConnectionDefaults("rc_1")).toEqual({ kind: "refused" });
    expect(await setRepositoryConnectionDefaults("rc_1", [])).toEqual({ kind: "refused" });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([
      "/api/repositories/rc_1/connection-defaults",
      "/api/repositories/rc_1/connection-defaults",
    ]);
  });

  it("reads a network failure or an unreadable body as unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    expect(await readSessionConnections("s1")).toEqual({ kind: "unreachable" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json")),
    );
    expect(await readSessionConnections("s1")).toEqual({ kind: "unreachable" });
  });
});
