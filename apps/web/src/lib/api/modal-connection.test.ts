import type { ModalConnectionRow } from "@oncue/client";
import { describe, expect, it, vi } from "vitest";
import {
  disconnectModalConnection,
  readModalConnection,
  saveModalConnection,
} from "./modal-connection";

const ROW: ModalConnectionRow = {
  connectionId: "mdl_1",
  workspaceName: "acme-workspace",
  environmentName: null,
  status: "active",
  lastValidatedAt: "2026-09-08T00:00:00.000Z",
  createdAt: "2026-09-01T00:00:00.000Z",
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("the fetch wrappers", () => {
  it("read, save, and disconnect all address the singular path", async () => {
    const calls: { url: string; method: string | undefined }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      return jsonResponse(200, { connection: ROW, disconnected: true });
    });

    await readModalConnection();
    await saveModalConnection({
      tokenId: "ak-fake0001",
      tokenSecret: "as-fake0001",
      environmentName: null,
    });
    await disconnectModalConnection();

    expect(calls).toEqual([
      { url: "/api/modal-connection", method: undefined },
      { url: "/api/modal-connection", method: "POST" },
      { url: "/api/modal-connection", method: "DELETE" },
    ]);
    vi.unstubAllGlobals();
  });

  it.each([
    ["readModalConnection", readModalConnection],
    ["disconnectModalConnection", disconnectModalConnection],
  ])("%s reports an unreachable server rather than throwing", async (_name, call) => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });

    await expect(call()).resolves.toEqual({ kind: "unreachable" });
    vi.unstubAllGlobals();
  });

  it("saveModalConnection reports an unreachable server rather than throwing", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });

    await expect(
      saveModalConnection({ tokenId: "a", tokenSecret: "b", environmentName: null }),
    ).resolves.toEqual({ kind: "unreachable" });
    vi.unstubAllGlobals();
  });

  it("treats a body that is not JSON as unreachable rather than throwing", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>", { status: 200 }));

    await expect(readModalConnection()).resolves.toEqual({ kind: "unreachable" });
    vi.unstubAllGlobals();
  });
});
