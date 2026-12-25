import { afterEach, describe, expect, it, vi } from "vitest";
import { listBranches } from "./branches";

afterEach(() => {
  vi.unstubAllGlobals();
});

const LISTED = {
  defaultBranch: "main",
  branches: [
    { name: "main", protected: true, default: true },
    { name: "feature/login", protected: false, default: false },
  ],
  truncated: false,
};

describe("listBranches", () => {
  it("asks for the repository's branches, with a trimmed search only when there is one", async () => {
    const fetchMock = vi.fn(async (_url: string) => Response.json(LISTED));
    vi.stubGlobal("fetch", fetchMock);
    expect(await listBranches("rc 1", "  ")).toEqual({ kind: "listed", ...LISTED });
    await listBranches("rc_1", " feature/lo ");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/repositories/rc%201/branches",
      "/api/repositories/rc_1/branches?q=feature%2Flo",
    ]);
  });

  it("reads a failed fetch or a body that is not JSON as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      }),
    );
    expect(await listBranches("rc_1", "")).toEqual({ kind: "unreachable" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 200 })),
    );
    expect(await listBranches("rc_1", "")).toEqual({ kind: "unreachable" });
  });
});
