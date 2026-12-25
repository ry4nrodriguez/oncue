import { afterEach, describe, expect, it, vi } from "vitest";
import { requestPreviewTicket } from "./preview";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("requestPreviewTicket", () => {
  it("posts the mode and path and reads the answer, or says it is unreachable", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ url: "https://h/__oncue/enter?ticket=t", generation: 1 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await requestPreviewTicket("sess 1", "tab", "/x")).toMatchObject({ kind: "issued" });
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/sess%201/preview/ticket", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "tab", path: "/x" }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not json", { status: 502 })),
    );
    expect(await requestPreviewTicket("s", "frame", "/")).toEqual({ kind: "unreachable" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await requestPreviewTicket("s", "frame", "/")).toEqual({ kind: "unreachable" });
  });
});
