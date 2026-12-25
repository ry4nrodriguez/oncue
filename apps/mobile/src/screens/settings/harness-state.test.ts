import { describe, expect, it } from "@jest/globals";
import { harnessOptions, keysLine } from "./harness-state";

describe("keysLine", () => {
  it("names one provider with its article, and lists several as a sentence does", () => {
    expect(keysLine([])).toBe("Works with no provider OnCue connects");
    expect(keysLine(["openai"])).toBe("Works with an OpenAI key");
    expect(keysLine(["xai"])).toBe("Works with an xAI key");
    expect(keysLine(["google"])).toBe("Works with a Google key");
    expect(keysLine(["anthropic", "openai"])).toBe("Works with Anthropic or OpenAI keys");
    expect(keysLine(["anthropic", "openai", "google", "xai", "meta"])).toBe(
      "Works with Anthropic, OpenAI, Google, xAI or Meta keys",
    );
  });
});

describe("harnessOptions", () => {
  it("counts a Google, xAI or Meta key as one a harness can run on", () => {
    const options = harnessOptions([{ id: "opencode" }], new Set(["meta"]));
    expect(options.find((option) => option.id === "opencode")?.state).toBe("ready");
  });
});
