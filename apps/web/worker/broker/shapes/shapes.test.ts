import { describe, expect, it } from "vitest";
import { parseWireShapeId, type RunRule, WIRE_SHAPE_IDS, WIRE_SHAPES } from ".";
import { anthropicHostedTools } from "./anthropic-messages";
import { responsesHostedTools } from "./openai-responses";
import { PROVIDER_RUN_TOOLS } from "./shape";

const anthropic = WIRE_SHAPES["anthropic-messages"];
const openai = WIRE_SHAPES["openai-responses"];
const LOW: RunRule = { effort: "low" };
const NONE: RunRule = { effort: null };

describe("parseWireShapeId", () => {
  it("names each shape and nothing else", () => {
    for (const id of WIRE_SHAPE_IDS) {
      expect(parseWireShapeId(id)).toBe(id);
      expect(WIRE_SHAPES[id].id).toBe(id);
    }
    expect(parseWireShapeId("google-interactions")).toBeNull();
    expect(parseWireShapeId("")).toBeNull();
  });
});

describe.each([
  ["anthropic-messages", "/v1/messages"],
  ["openai-responses", "/v1/responses"],
] as const)("the %s shape's route", (id, path) => {
  const shape = WIRE_SHAPES[id];

  it("takes the model from the body and serves no further path or query", () => {
    expect(shape.modelInRoute({ rest: "", query: "" })).toBeNull();
    expect(shape.modelInRoute({ rest: "/models/x", query: "" })).toBe(false);
    expect(shape.modelInRoute({ rest: "", query: "alt=sse" })).toBe(false);
    expect(shape.upstreamPath("any", { rest: "", query: "" })).toBe(path);
  });
});

describe("the anthropic-messages shape", () => {
  it("writes the run's effort into a body that names none, and changes nothing else", () => {
    const body = { model: "m", messages: [], output_config: { format: "x" } };
    expect(anthropic.enforce(body, LOW)).toEqual({
      kind: "forward",
      body: { model: "m", messages: [], output_config: { format: "x", effort: "low" } },
      changed: true,
    });
    expect(anthropic.enforce({ model: "m" }, LOW)).toMatchObject({
      body: { output_config: { effort: "low" } },
    });
  });

  it("forwards unchanged a body that already names the run's effort, or a run with none", () => {
    const named = { model: "m", output_config: { effort: "low" } };
    expect(anthropic.enforce(named, LOW)).toEqual({ kind: "forward", body: named, changed: false });
    const plain = { model: "m", messages: [{ role: "user", content: "hi" }] };
    expect(anthropic.enforce(plain, NONE)).toEqual({
      kind: "forward",
      body: plain,
      changed: false,
    });
  });

  it("refuses another effort at the top level or in a system message's own setting", () => {
    const refused = { kind: "refused", reason: "effort" };
    expect(anthropic.enforce({ output_config: { effort: "max" } }, LOW)).toEqual(refused);
    expect(anthropic.enforce({ output_config: { effort: "low" } }, NONE)).toEqual(refused);
    const midway = {
      output_config: { effort: "low" },
      messages: [
        { role: "user", content: "a" },
        "not a message",
        { role: "system", content: [], output_config: { effort: "high" } },
      ],
    };
    expect(anthropic.enforce(midway, LOW)).toEqual(refused);
    // The run's own level, set again mid-conversation, is allowed.
    const same = {
      messages: [{ role: "system", content: [], output_config: { effort: "low" } }],
    };
    expect(anthropic.enforce(same, LOW)).toMatchObject({ kind: "forward" });
  });

  it.each([
    ["fast mode", { speed: "fast" }],
    ["US-only inference", { inference_geo: "us" }],
    ["a priority tier", { service_tier: "priority" }],
    ["a tier that is not a string", { service_tier: 1 }],
  ])("refuses %s, which the ledger would price wrong", (_name, extra) => {
    expect(anthropic.enforce({ model: "m", ...extra }, NONE)).toEqual({
      kind: "refused",
      reason: "price_tier",
    });
  });

  it("forwards the standard settings named outright", () => {
    const body = { speed: "standard", inference_geo: "global", service_tier: "standard_only" };
    expect(anthropic.enforce(body, NONE)).toMatchObject({ kind: "forward", changed: false });
    expect(anthropic.enforce({ service_tier: "auto" }, NONE)).toMatchObject({ kind: "forward" });
  });

  it("drops the tools Anthropic runs and charges for, and keeps the ones that run in the sandbox", () => {
    const tools = [
      { name: "read", input_schema: {} },
      { type: "web_search_20260209", name: "web_search" },
      { type: "web_fetch_20260209", name: "web_fetch" },
      { type: "code_execution_20250825" },
      { type: "bash_20250124", name: "bash" },
      "odd",
    ];
    // Passed as they are by default (`PROVIDER_RUN_TOOLS`), as Claude Code's web search needs.
    expect(PROVIDER_RUN_TOOLS).toBe("pass");
    expect(anthropic.enforce({ tools }, NONE)).toEqual({
      kind: "forward",
      body: { tools },
      changed: false,
    });
    expect(anthropicHostedTools({ tools }, false, true)).toEqual({
      kind: "forward",
      body: {
        tools: [{ name: "read", input_schema: {} }, { type: "bash_20250124", name: "bash" }, "odd"],
      },
      changed: true,
    });
    // Stripping a list with nothing to strip leaves the body as it was.
    expect(anthropicHostedTools({ tools: [{ name: "read" }] }, false, true)).toEqual({
      kind: "forward",
      body: { tools: [{ name: "read" }] },
      changed: false,
    });
  });

  it("refuses a request that forces a dropped tool, or reaches a remote MCP server", () => {
    const forced = {
      tools: [{ type: "web_search_20260209", name: "web_search" }],
      tool_choice: { type: "tool", name: "web_search" },
    };
    expect(anthropicHostedTools(forced, false, true)).toEqual({
      kind: "refused",
      reason: "hosted_tool",
    });
    // Passed, a forced provider-run tool is the provider's to run, as before.
    expect(anthropic.enforce(forced, NONE)).toMatchObject({ kind: "forward", changed: false });
    expect(anthropic.enforce({ mcp_servers: [{ url: "https://x" }] }, NONE)).toEqual({
      kind: "refused",
      reason: "hosted_tool",
    });
    expect(anthropic.enforce({ mcp_servers: {} }, NONE)).toEqual({
      kind: "refused",
      reason: "hosted_tool",
    });
    // An empty list asks for nothing; a choice of a kept tool stands.
    const kept = {
      mcp_servers: [],
      tools: [{ name: "read" }],
      tool_choice: { type: "tool", name: "read" },
    };
    expect(anthropic.enforce(kept, NONE)).toMatchObject({ kind: "forward", changed: false });
    expect(anthropic.enforce({ tools: [], tool_choice: { type: "auto" } }, NONE)).toMatchObject({
      kind: "forward",
    });
  });
});

describe("the openai-responses shape", () => {
  it("writes the run's effort in, keeping the rest of the reasoning settings", () => {
    expect(openai.enforce({ model: "m", reasoning: { summary: "auto" } }, LOW)).toEqual({
      kind: "forward",
      body: { model: "m", reasoning: { summary: "auto", effort: "low" } },
      changed: true,
    });
  });

  it("refuses another effort at the top level, in the older field, or in a configuration update", () => {
    const refused = { kind: "refused", reason: "effort" };
    expect(openai.enforce({ reasoning: { effort: "high" } }, LOW)).toEqual(refused);
    expect(openai.enforce({ reasoning_effort: "high" }, LOW)).toEqual(refused);
    const update = {
      input: [
        { role: "user", content: "a" },
        { type: "configuration_update", reasoning: { effort: "xhigh" } },
      ],
    };
    expect(openai.enforce(update, LOW)).toEqual(refused);
    const same = {
      reasoning_effort: "low",
      input: [{ type: "configuration_update", reasoning: { effort: "low" } }, "text"],
    };
    expect(openai.enforce(same, LOW)).toMatchObject({ kind: "forward" });
    // A text-only update leaves the effort alone.
    const textOnly = { input: [{ type: "configuration_update", text: { verbosity: "low" } }] };
    expect(openai.enforce(textOnly, NONE)).toMatchObject({ kind: "forward", changed: false });
    expect(openai.enforce({ input: "a plain prompt" }, NONE)).toMatchObject({ kind: "forward" });
  });

  it.each([["fast"], ["priority"], ["ultrafast"], ["flex"], ["scale"]])(
    "refuses the %s service tier",
    (tier) => {
      expect(openai.enforce({ service_tier: tier }, NONE)).toEqual({
        kind: "refused",
        reason: "price_tier",
      });
    },
  );

  it("forwards the standard tier named outright", () => {
    for (const tier of ["auto", "default"]) {
      expect(openai.enforce({ service_tier: tier }, NONE)).toMatchObject({ kind: "forward" });
    }
  });

  it("refuses a conversation the provider stores, and a background response", () => {
    expect(openai.enforce({ previous_response_id: "resp_1" }, NONE)).toEqual({
      kind: "refused",
      reason: "stored_state",
    });
    expect(openai.enforce({ conversation: "conv_1" }, NONE)).toEqual({
      kind: "refused",
      reason: "stored_state",
    });
    expect(openai.enforce({ background: true }, NONE)).toEqual({
      kind: "refused",
      reason: "background",
    });
    // Named as nothing, they ask for nothing.
    const off = { previous_response_id: null, conversation: null, background: false };
    expect(openai.enforce(off, NONE)).toMatchObject({ kind: "forward", changed: false });
  });

  it("drops the tools OpenAI runs and charges for, and refuses a choice that forces one", () => {
    const tools = [
      { type: "function", name: "exec_command" },
      { type: "custom", name: "apply_patch" },
      { type: "web_search", external_web_access: false },
      { type: "web_search_preview" },
      { type: "file_search" },
      { type: "code_interpreter" },
      { type: "image_generation" },
      { type: "mcp", server_url: "https://x" },
      { type: "x_search" },
      { type: "collections_search" },
      { type: "attachment_search" },
      { type: "code_execution" },
      { name: "no type" },
    ];
    // Passed as they are by default (`PROVIDER_RUN_TOOLS`), as Codex's web search needs.
    expect(openai.enforce({ tools }, NONE)).toEqual({
      kind: "forward",
      body: { tools },
      changed: false,
    });
    expect(openai.enforce({ tools, tool_choice: { type: "web_search" } }, NONE)).toMatchObject({
      kind: "forward",
    });
    expect(responsesHostedTools({ tools }, false, true)).toEqual({
      kind: "forward",
      body: {
        tools: [
          { type: "function", name: "exec_command" },
          { type: "custom", name: "apply_patch" },
          { name: "no type" },
        ],
      },
      changed: true,
    });
    expect(
      responsesHostedTools({ tools, tool_choice: { type: "web_search" } }, false, true),
    ).toEqual({ kind: "refused", reason: "hosted_tool" });
    expect(
      responsesHostedTools({ tools, tool_choice: { type: "function", name: "x" } }, false, true),
    ).toMatchObject({ kind: "forward" });
    expect(responsesHostedTools({ tools, tool_choice: "auto" }, false, true)).toMatchObject({
      kind: "forward",
    });
    expect(
      openai.enforce({ tools, tool_choice: { type: "function", name: "exec_command" } }, NONE),
    ).toMatchObject({ kind: "forward" });
    expect(openai.enforce({ tool_choice: "auto" }, NONE)).toMatchObject({ kind: "forward" });
  });
});
