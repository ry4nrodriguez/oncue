import { describe, expect, it } from "vitest";
import { parseListBranchesResponse } from "./branches";

const LISTED = {
  defaultBranch: "main",
  branches: [
    { name: "main", protected: true, default: true },
    { name: "feature/login", protected: false, default: false },
  ],
  truncated: false,
};

describe("parseListBranchesResponse", () => {
  it("reads the listing", () => {
    expect(parseListBranchesResponse(200, LISTED)).toEqual({ kind: "listed", ...LISTED });
    expect(parseListBranchesResponse(200, { ...LISTED, truncated: true })).toMatchObject({
      truncated: true,
    });
    // An older body with no flag is not truncated.
    const { truncated: _dropped, ...withoutFlag } = LISTED;
    expect(parseListBranchesResponse(200, withoutFlag)).toMatchObject({ truncated: false });
  });

  it("reads a signed-out caller, a connection to reconnect, and anything else as unreachable", () => {
    expect(parseListBranchesResponse(401, null)).toEqual({ kind: "denied" });
    expect(parseListBranchesResponse(403, {})).toEqual({ kind: "denied" });
    expect(parseListBranchesResponse(409, { error: "github_reverification_required" })).toEqual({
      kind: "reconnect_github",
    });
    expect(parseListBranchesResponse(409, { error: "other" })).toEqual({ kind: "unreachable" });
    expect(parseListBranchesResponse(502, { error: "github_unreachable" })).toEqual({
      kind: "unreachable",
    });
    expect(parseListBranchesResponse(200, null)).toEqual({ kind: "unreachable" });
    expect(parseListBranchesResponse(200, { ...LISTED, defaultBranch: 7 })).toEqual({
      kind: "unreachable",
    });
    expect(parseListBranchesResponse(200, { ...LISTED, branches: "no" })).toEqual({
      kind: "unreachable",
    });
    expect(
      parseListBranchesResponse(200, { ...LISTED, branches: [{ name: "x", protected: "no" }] }),
    ).toEqual({ kind: "unreachable" });
    expect(parseListBranchesResponse(200, { ...LISTED, branches: [null] })).toEqual({
      kind: "unreachable",
    });
  });
});
