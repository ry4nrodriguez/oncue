// @vitest-environment node
// `public/_headers`, which Workers static assets apply to every page: OnCue's
// pages refuse to be framed by anything, the previewed app's code included.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(fileURLToPath(new URL("../public/_headers", import.meta.url)), "utf8");

/** The rules as Cloudflare reads them: a path line, then indented `Name: value` lines. */
function rules(text) {
  const parsed = new Map();
  let current = null;
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      continue;
    }
    if (!line.startsWith(" ")) {
      current = line.trim();
      parsed.set(current, new Map());
      continue;
    }
    const at = line.indexOf(":");
    parsed.get(current).set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return parsed;
}

describe("OnCue's page headers", () => {
  it("refuse every framing, for every path", () => {
    const all = rules(SOURCE).get("/*");
    expect(all?.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(all?.get("x-frame-options")).toBe("DENY");
  });
});
