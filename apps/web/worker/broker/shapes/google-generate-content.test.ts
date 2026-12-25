import { describe, expect, it } from "vitest";
import { type RunRule, WIRE_SHAPES } from ".";
import { googleHostedTools } from "./google-generate-content";

const google = WIRE_SHAPES["google-generate-content"];
const HIGH: RunRule = { effort: "high" };
const NONE: RunRule = { effort: null };
const EFFORT = { kind: "refused", reason: "effort" };

describe("the google-generate-content shape's route", () => {
  it("takes the model from the path, for either version and either method", () => {
    expect(
      google.modelInRoute({ rest: "/v1beta/models/gemini-4-neon:generateContent", query: "" }),
    ).toBe("gemini-4-neon");
    expect(
      google.modelInRoute({
        rest: "/v1/models/gemini-3.8-flash:streamGenerateContent",
        query: "alt=sse",
      }),
    ).toBe("gemini-3.8-flash");
  });

  it("serves only the stream's one query, and no other method, version or path", () => {
    for (const [rest, query] of [
      ["/v1beta/models/m:streamGenerateContent", ""],
      ["/v1beta/models/m:streamGenerateContent", "alt=sse&key=k"],
      ["/v1beta/models/m:generateContent", "alt=sse"],
      ["/v1beta/models/m:generateContent", "key=k"],
      ["/v1beta/models/m:countTokens", ""],
      ["/v2/models/m:generateContent", ""],
      ["/v1beta/models/../m:generateContent", ""],
      [`/v1beta/models/${"m".repeat(129)}:generateContent`, ""],
      ["/v1beta/models/m", ""],
      ["", ""],
    ] as const) {
      expect(google.modelInRoute({ rest, query })).toBe(false);
    }
  });

  it("sends the request upstream on the route's version and method, under the granted model", () => {
    expect(
      google.upstreamPath("gemini-4-hydrogen", {
        rest: "/v1/models/gemini-4-hydrogen:streamGenerateContent",
        query: "alt=sse",
      }),
    ).toBe("/v1/models/gemini-4-hydrogen:streamGenerateContent?alt=sse");
    expect(
      google.upstreamPath("gemini-4-hydrogen", {
        rest: "/v1beta/models/gemini-4-hydrogen:generateContent",
        query: "",
      }),
    ).toBe("/v1beta/models/gemini-4-hydrogen:generateContent");
    // A call the broker makes itself, such as the title, has no route of its own.
    expect(google.upstreamPath("gemini-4-neon", { rest: "", query: "" })).toBe(
      "/v1beta/models/gemini-4-neon:generateContent",
    );
  });
});

describe("the google-generate-content shape's effort", () => {
  it("writes the run's level into a body that names none, in the spelling the body uses", () => {
    expect(google.enforce({ contents: [] }, HIGH)).toEqual({
      kind: "forward",
      body: { contents: [], generationConfig: { thinkingConfig: { thinkingLevel: "high" } } },
      changed: true,
    });
    expect(
      google.enforce(
        { generation_config: { temperature: 1, thinking_config: { include_thoughts: true } } },
        HIGH,
      ),
    ).toEqual({
      kind: "forward",
      body: {
        generation_config: {
          temperature: 1,
          thinking_config: { include_thoughts: true, thinking_level: "high" },
        },
      },
      changed: true,
    });
    expect(google.enforce({ generationConfig: { maxOutputTokens: 9 } }, HIGH)).toMatchObject({
      body: { generationConfig: { maxOutputTokens: 9, thinkingConfig: { thinkingLevel: "high" } } },
    });
  });

  it("forwards unchanged the run's own level in either case, and any body when the run has none", () => {
    for (const level of ["high", "HIGH"]) {
      const named = { generationConfig: { thinkingConfig: { thinkingLevel: level } } };
      expect(google.enforce(named, HIGH)).toEqual({ kind: "forward", body: named, changed: false });
    }
    const plain = { contents: [{ role: "user", parts: [{ text: "hi" }] }] };
    expect(google.enforce(plain, NONE)).toEqual({ kind: "forward", body: plain, changed: false });
  });

  it("refuses another level, a token budget, a level when the run has none, and a malformed config", () => {
    for (const body of [
      { generationConfig: { thinkingConfig: { thinkingLevel: "low" } } },
      { generation_config: { thinking_config: { thinking_level: "minimal" } } },
      { generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } },
      { generationConfig: { thinkingConfig: { thinking_budget: -1 } } },
      { generationConfig: { thinkingConfig: { thinkingLevel: 3 } } },
      { generationConfig: "high" },
      { generationConfig: { thinkingConfig: [] } },
    ]) {
      expect(google.enforce(body, HIGH)).toEqual(EFFORT);
    }
    expect(
      google.enforce({ generationConfig: { thinkingConfig: { thinkingLevel: "high" } } }, NONE),
    ).toEqual(EFFORT);
  });

  it("refuses a field sent under both spellings with two values", () => {
    expect(
      google.enforce(
        { generationConfig: { thinkingConfig: { thinkingLevel: "high", thinking_level: "low" } } },
        HIGH,
      ),
    ).toEqual(EFFORT);
    expect(
      google.enforce(
        { generationConfig: { temperature: 1 }, generation_config: { temperature: 2 } },
        HIGH,
      ),
    ).toEqual(EFFORT);
  });
});

describe("the google-generate-content shape's priced extras", () => {
  it("forwards the standard tier named outright, and refuses flex and priority", () => {
    expect(google.enforce({ serviceTier: "STANDARD" }, NONE)).toMatchObject({ kind: "forward" });
    expect(google.enforce({ service_tier: "standard" }, NONE)).toMatchObject({ kind: "forward" });
    for (const body of [
      { serviceTier: "flex" },
      { service_tier: "priority" },
      { serviceTier: 1 },
    ]) {
      expect(google.enforce(body, NONE)).toEqual({ kind: "refused", reason: "price_tier" });
    }
  });

  it("refuses an explicit cache, which Google stores and bills by the hour", () => {
    for (const body of [
      { cachedContent: "cachedContents/abc" },
      { cached_content: "cachedContents/abc" },
    ]) {
      expect(google.enforce(body, NONE)).toEqual({ kind: "refused", reason: "stored_state" });
    }
  });

  it("keeps function declarations and drops the tools Google runs", () => {
    const local = { functionDeclarations: [{ name: "read_file" }] };
    const snake = { function_declarations: [{ name: "write_file" }] };
    expect(google.enforce({ tools: [local, snake] }, NONE)).toEqual({
      kind: "forward",
      body: { tools: [local, snake] },
      changed: false,
    });
    const hosted = [
      { googleSearch: {} },
      local,
      { codeExecution: {} },
      { urlContext: {} },
      {},
      null,
    ];
    // Passed as they are by default (`PROVIDER_RUN_TOOLS`).
    expect(google.enforce({ tools: hosted }, NONE)).toEqual({
      kind: "forward",
      body: { tools: hosted },
      changed: false,
    });
    // Removed only where the switch says strip.
    const effort = google.enforce({ tools: hosted }, HIGH);
    if (effort.kind !== "forward") throw new Error("expected a forward");
    expect(googleHostedTools(effort, true)).toEqual({
      kind: "forward",
      body: {
        tools: [local],
        generationConfig: { thinkingConfig: { thinkingLevel: "high" } },
      },
      changed: true,
    });
    // A tool that mixes a declaration with a hosted tool is dropped whole.
    expect(
      googleHostedTools(
        { kind: "forward", body: { tools: [{ ...local, googleSearch: {} }] }, changed: false },
        true,
      ),
    ).toMatchObject({ body: { tools: [] } });
    expect(
      googleHostedTools({ kind: "forward", body: { tools: [local] }, changed: false }, true),
    ).toEqual({ kind: "forward", body: { tools: [local] }, changed: false });
    expect(google.enforce({ tools: "x" }, NONE)).toEqual({
      kind: "forward",
      body: { tools: "x" },
      changed: false,
    });
  });
});
