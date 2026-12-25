import { afterEach, describe, expect, it, vi } from "vitest";
import {
  disconnectToolConnection,
  finishToolConnection,
  listToolConnections,
  startToolConnection,
  testToolConnection,
} from "./tool-connections";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the connection calls", () => {
  it("say unreachable when the network fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    expect(await listToolConnections()).toEqual({ kind: "unreachable" });
    expect(await startToolConnection("notion", null)).toEqual({ kind: "unreachable" });
    expect(await finishToolConnection("f", "x")).toEqual({ kind: "unreachable" });
    expect(await testToolConnection("tc_1")).toEqual({ kind: "unreachable" });
    expect(await disconnectToolConnection("tc_1")).toEqual({ kind: "unreachable" });
  });

  it("encode ids into the path and read a body that is not JSON", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html>", { status: 502 }));
    vi.stubGlobal("fetch", fetchImpl);
    expect(await testToolConnection("a/b")).toEqual({ kind: "unreachable" });
    expect(await disconnectToolConnection("a/b")).toEqual({ kind: "unreachable" });
    expect(fetchImpl.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      "/api/connections/a%2Fb/test",
      "/api/connections/a%2Fb",
    ]);
  });
});
