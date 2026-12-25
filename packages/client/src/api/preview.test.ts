import { describe, expect, it } from "vitest";
import { parsePreviewTicketResponse, previewPath } from "./preview";

describe("parsePreviewTicketResponse", () => {
  it("reads an issued ticket, and nothing that is not a ticket URL", () => {
    expect(
      parsePreviewTicketResponse(200, {
        url: "https://ta.modal.host/__oncue/enter?ticket=abc",
        generation: 3,
      }),
    ).toEqual({
      kind: "issued",
      url: "https://ta.modal.host/__oncue/enter?ticket=abc",
      generation: 3,
    });
    expect(
      parsePreviewTicketResponse(200, { url: "https://evil.example/", generation: 3 }),
    ).toEqual({
      kind: "unreachable",
    });
    expect(parsePreviewTicketResponse(200, null)).toEqual({ kind: "unreachable" });
  });

  it("reads denials, refusals, and anything else as unreachable", () => {
    expect(parsePreviewTicketResponse(401, null)).toEqual({ kind: "denied" });
    expect(parsePreviewTicketResponse(403, {})).toEqual({ kind: "denied" });
    expect(parsePreviewTicketResponse(409, { error: "no_sandbox" })).toEqual({
      kind: "refused",
      reason: "no_sandbox",
    });
    expect(parsePreviewTicketResponse(429, { error: "rate_limited" })).toMatchObject({
      reason: "rate_limited",
    });
    expect(parsePreviewTicketResponse(409, { error: "other" })).toEqual({ kind: "unreachable" });
    expect(parsePreviewTicketResponse(500, "x")).toEqual({ kind: "unreachable" });
  });
});

describe("previewPath", () => {
  it("makes a path the relay takes", () => {
    expect(previewPath("about")).toBe("/about");
    expect(previewPath("  /a b ")).toBe("/a%20b");
    expect(previewPath("//evil.example/")).toBe("/evil.example/");
    expect(previewPath("/a\\b")).toBe("/a%5Cb");
    expect(previewPath("/é")).toBe("/%C3%A9");
  });
});
