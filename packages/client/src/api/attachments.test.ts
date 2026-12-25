import { describe, expect, it } from "vitest";
import { parseUploaded, uploadFailureText } from "./attachments";

const REF = {
  artifactId: "att_1",
  kind: "file",
  contentType: "image/png",
  byteSize: 12,
  label: "a.png",
};

describe("parseUploaded and uploadFailureText", () => {
  it("accepts only a well-formed record", () => {
    expect(parseUploaded({ attachment: REF })).toEqual(REF);
    expect(parseUploaded({ attachment: { ...REF, kind: "image" } })).toBeNull();
    expect(parseUploaded({})).toBeNull();
    expect(parseUploaded(null)).toBeNull();
  });

  it("names the Worker's refusals, and falls back to a plain sentence", () => {
    expect(uploadFailureText(429, { error: "too_many_pending" })).toMatch(/Too many files/);
    expect(uploadFailureText(401, { error: "unauthenticated" })).toMatch(/Sign in again/);
    expect(uploadFailureText(413, { error: "too_large" })).toBe(
      "Images can be up to 10 MB and other files up to 5 MB.",
    );
    expect(uploadFailureText(500, { error: "something_else" })).toBe(
      "The file could not be attached.",
    );
    expect(uploadFailureText(0, null)).toBe("The upload did not reach OnCue.");
  });
});
