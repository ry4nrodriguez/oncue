import { describe, expect, it } from "vitest";
import { parseApprovalSettingsResponse } from "./approval-settings";

describe("parseApprovalSettingsResponse", () => {
  it("reads the default mode and the saved rules", () => {
    expect(
      parseApprovalSettingsResponse(200, {
        defaultMode: "always",
        rules: [{ category: "secret_file", createdAt: "2026-10-04T00:00:00.000Z" }],
      }),
    ).toEqual({
      kind: "read",
      settings: {
        defaultMode: "always",
        rules: [{ category: "secret_file", createdAt: "2026-10-04T00:00:00.000Z" }],
      },
    });
  });

  it("drops a rule it cannot read and keeps the rest", () => {
    const result = parseApprovalSettingsResponse(200, {
      defaultMode: "ask",
      rules: [
        { category: "not_a_category", createdAt: "2026-10-04T00:00:00.000Z" },
        { category: "secret_file" },
        null,
        { category: "secret_file", createdAt: "2026-10-05T00:00:00.000Z" },
      ],
    });
    expect(result).toEqual({
      kind: "read",
      settings: {
        defaultMode: "ask",
        rules: [{ category: "secret_file", createdAt: "2026-10-05T00:00:00.000Z" }],
      },
    });
  });

  it("is denied on 401 and 403, and unreachable on anything it cannot read", () => {
    expect(parseApprovalSettingsResponse(401, null)).toEqual({ kind: "denied" });
    expect(parseApprovalSettingsResponse(403, null)).toEqual({ kind: "denied" });
    expect(parseApprovalSettingsResponse(500, { defaultMode: "ask", rules: [] })).toEqual({
      kind: "unreachable",
    });
    expect(parseApprovalSettingsResponse(200, null)).toEqual({ kind: "unreachable" });
    expect(parseApprovalSettingsResponse(200, { defaultMode: "ask" })).toEqual({
      kind: "unreachable",
    });
    expect(parseApprovalSettingsResponse(200, { defaultMode: "sometimes", rules: [] })).toEqual({
      kind: "unreachable",
    });
  });
});
