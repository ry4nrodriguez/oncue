import { describe, expect, it } from "vitest";
import { parseSessionFileRefusal, sessionFileKind, sessionFilePath } from "./session-files";

describe("sessionFilePath", () => {
  it("encodes the session and the path, and asks for a download only when told", () => {
    expect(sessionFilePath("s 1", "src/a b.ts")).toBe(
      "/api/sessions/s%201/files?path=src%2Fa%20b.ts",
    );
    expect(sessionFilePath("s", "x/y", true)).toBe("/api/sessions/s/files?path=x%2Fy&download=1");
  });
});

describe("sessionFileKind", () => {
  it("reads text and image, and treats anything else as binary", () => {
    expect(sessionFileKind("text")).toBe("text");
    expect(sessionFileKind("image")).toBe("image");
    expect(sessionFileKind("binary")).toBe("binary");
    expect(sessionFileKind("html")).toBe("binary");
    expect(sessionFileKind(null)).toBe("binary");
  });
});

describe("parseSessionFileRefusal", () => {
  it("names each refusal the Worker sends", () => {
    expect(parseSessionFileRefusal(401, { error: "unauthenticated" })).toEqual({ kind: "denied" });
    expect(parseSessionFileRefusal(403, null)).toEqual({ kind: "denied" });
    expect(parseSessionFileRefusal(413, { error: "too_large", size: 9 })).toEqual({
      kind: "too_large",
      size: 9,
    });
    expect(parseSessionFileRefusal(413, { error: "too_large_to_download" })).toEqual({
      kind: "too_large",
      size: null,
    });
    expect(parseSessionFileRefusal(404, { error: "not_found" })).toEqual({ kind: "not_found" });
    expect(parseSessionFileRefusal(422, { error: "not_a_file", type: "dir" })).toEqual({
      kind: "not_a_file",
    });
    expect(parseSessionFileRefusal(409, { error: "github_reverification_required" })).toEqual({
      kind: "reconnect_github",
    });
  });

  it("treats a missing repository, a GitHub failure, and a strange body as unavailable", () => {
    expect(parseSessionFileRefusal(404, { error: "no_repository" })).toEqual({
      kind: "unavailable",
    });
    expect(parseSessionFileRefusal(502, { error: "github_failed" })).toEqual({
      kind: "unavailable",
    });
    expect(parseSessionFileRefusal(500, [])).toEqual({ kind: "unavailable" });
  });
});
