import { describe, expect, it } from "vitest";
import { createProviderDouble, type DoubleMode } from "../../test/provider-double";
import {
  PROVIDER_ADAPTERS,
  PROVIDER_IDS,
  type ProviderCategory,
  type ProviderId,
  parseProviderId,
  resolveProviderOrigin,
} from "./adapter";
import { OPENAI_TEXT_FLOOR_TOKENS } from "./openai";

describe("parseProviderId", () => {
  it("parses every id in the closed union", () => {
    for (const id of PROVIDER_IDS) {
      expect(parseProviderId(id)).toBe(id);
    }
  });

  // Reachable if a migration widens the CHECK before this parser is updated.
  it("rejects a value outside the closed union", () => {
    expect(parseProviderId("cohere")).toBeNull();
  });
});

describe("PROVIDER_ADAPTERS", () => {
  it("indexes an adapter for every provider id, keyed by its own id", () => {
    for (const id of PROVIDER_IDS) {
      expect(PROVIDER_ADAPTERS[id].id).toBe(id);
    }
  });
});

describe("applyCredential", () => {
  it("anthropic sets x-api-key and the pinned anthropic-version", () => {
    const headers = new Headers();
    PROVIDER_ADAPTERS.anthropic.applyCredential(headers, "sk-ant-secret");
    expect(headers.get("x-api-key")).toBe("sk-ant-secret");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
  });

  it("openai sets a bearer authorization header", () => {
    const headers = new Headers();
    PROVIDER_ADAPTERS.openai.applyCredential(headers, "sk-openai-secret");
    expect(headers.get("authorization")).toBe("Bearer sk-openai-secret");
  });
});

describe("textRequest", () => {
  const input = {
    model: "the-model",
    system: "Name the task.",
    user: "Fix the login redirect",
    maxOutputTokens: 40,
  };

  it("anthropic sends a Messages body with the system text apart and the allowance as given", () => {
    expect(PROVIDER_ADAPTERS.anthropic.textRequest({ ...input, model: "claude-sonnet-5" })).toEqual(
      {
        model: "claude-sonnet-5",
        max_tokens: 40,
        system: "Name the task.",
        messages: [{ role: "user", content: "Fix the login redirect" }],
      },
    );
  });

  it("anthropic passes any allowance through, small or large", () => {
    for (const maxOutputTokens of [1, OPENAI_TEXT_FLOOR_TOKENS - 1, 4_096]) {
      expect(
        PROVIDER_ADAPTERS.anthropic.textRequest({ ...input, maxOutputTokens }).max_tokens,
      ).toBe(maxOutputTokens);
    }
  });

  it("openai sends a Responses body that is not stored, its allowance raised to the floor", () => {
    expect(PROVIDER_ADAPTERS.openai.textRequest({ ...input, model: "gpt-6-sol" })).toEqual({
      model: "gpt-6-sol",
      instructions: "Name the task.",
      input: "Fix the login redirect",
      max_output_tokens: OPENAI_TEXT_FLOOR_TOKENS,
      store: false,
    });
  });

  it.each([
    [1, OPENAI_TEXT_FLOOR_TOKENS],
    [OPENAI_TEXT_FLOOR_TOKENS - 1, OPENAI_TEXT_FLOOR_TOKENS],
    [OPENAI_TEXT_FLOOR_TOKENS, OPENAI_TEXT_FLOOR_TOKENS],
    [OPENAI_TEXT_FLOOR_TOKENS + 1, OPENAI_TEXT_FLOOR_TOKENS + 1],
    [4_096, 4_096],
  ])("openai sends an allowance of %i as %i", (maxOutputTokens, sent) => {
    expect(
      PROVIDER_ADAPTERS.openai.textRequest({ ...input, maxOutputTokens }).max_output_tokens,
    ).toBe(sent);
  });

  it.each(PROVIDER_IDS)("%s asks for no tools and no stream", (id) => {
    const body = PROVIDER_ADAPTERS[id].textRequest(input);
    for (const field of ["tools", "tool_choice", "stream"]) {
      expect(field in body).toBe(false);
    }
  });
});

describe("anthropic textOf", () => {
  const textOf = PROVIDER_ADAPTERS.anthropic.textOf;

  it("reads the text block of a whole message", () => {
    expect(
      textOf({
        id: "msg_01",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Fix the login redirect" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 40, output_tokens: 6 },
      }),
    ).toBe("Fix the login redirect");
  });

  it("reads the first text block, past a block of another kind", () => {
    expect(
      textOf({
        content: [
          { type: "thinking", thinking: "A short name." },
          { type: "text", text: "First" },
          { type: "text", text: "Second" },
        ],
      }),
    ).toBe("First");
  });

  it("returns an empty text as it is", () => {
    expect(textOf({ content: [{ type: "text", text: "" }] })).toBe("");
  });

  it.each([
    ["a string", "Fix the login redirect"],
    ["a number", 42],
    ["null", null],
    ["undefined", undefined],
    ["an array", [{ type: "text", text: "Fix it" }]],
    ["an empty object", {}],
    ["content that is a string", { content: "Fix it" }],
    ["content that is an object", { content: { type: "text", text: "Fix it" } }],
    ["content that is null", { content: null }],
    ["no blocks", { content: [] }],
    ["no text block", { content: [{ type: "tool_use", id: "tu_1", name: "bash", input: {} }] }],
    ["blocks that are not objects", { content: ["Fix it", 7, null, ["x"]] }],
    ["a text block with no text", { content: [{ type: "text" }] }],
    ["a text block whose text is not a string", { content: [{ type: "text", text: 7 }] }],
    ["a block with text and no type", { content: [{ text: "Fix it" }] }],
    ["an error envelope", { type: "error", error: { type: "overloaded_error" } }],
    ["the other provider's shape", { output_text: "Fix it", output: [] }],
  ])("returns null for %s", (_what, body) => {
    expect(textOf(body)).toBeNull();
  });

  // The first text block is the answer; a malformed one is not skipped for a later one.
  it("returns null when the first text block is malformed, whatever follows", () => {
    expect(
      textOf({
        content: [
          { type: "text", text: null },
          { type: "text", text: "Later" },
        ],
      }),
    ).toBeNull();
  });
});

describe("openai textOf", () => {
  const textOf = PROVIDER_ADAPTERS.openai.textOf;
  const message = (content: unknown) => ({
    id: "msg_01",
    type: "message",
    role: "assistant",
    status: "completed",
    content,
  });

  it("reads the message's output text, past the reasoning item listed first", () => {
    expect(
      textOf({
        id: "resp_01",
        object: "response",
        status: "completed",
        output: [
          { id: "rs_01", type: "reasoning", summary: [] },
          message([{ type: "output_text", text: "Fix the login redirect", annotations: [] }]),
        ],
      }),
    ).toBe("Fix the login redirect");
  });

  it("reads a message that is the only item", () => {
    expect(textOf({ output: [message([{ type: "output_text", text: "Fix it" }])] })).toBe("Fix it");
  });

  it("reads the first output text, past a part of another kind and a message with none", () => {
    expect(
      textOf({
        output: [
          message([{ type: "refusal", refusal: "No." }]),
          message([
            { type: "refusal", refusal: "No." },
            { type: "output_text", text: "First" },
            { type: "output_text", text: "Second" },
          ]),
          message([{ type: "output_text", text: "Third" }]),
        ],
      }),
    ).toBe("First");
  });

  it("returns an empty text as it is", () => {
    expect(textOf({ output: [message([{ type: "output_text", text: "" }])] })).toBe("");
  });

  it.each([
    ["a string", "Fix the login redirect"],
    ["a number", 42],
    ["null", null],
    ["undefined", undefined],
    ["an array", [message([{ type: "output_text", text: "Fix it" }])]],
    ["an empty object", {}],
    ["output that is a string", { output: "Fix it" }],
    ["output that is an object", { output: message([{ type: "output_text", text: "Fix it" }]) }],
    ["output that is null", { output: null }],
    ["no items", { output: [] }],
    ["reasoning alone", { status: "incomplete", output: [{ type: "reasoning", summary: [] }] }],
    ["items that are not objects", { output: ["Fix it", 7, null, ["x"]] }],
    ["a message with no content", { output: [{ type: "message", role: "assistant" }] }],
    ["a message whose content is a string", { output: [message("Fix it")] }],
    ["a message with no parts", { output: [message([])] }],
    ["a message with no output_text", { output: [message([{ type: "refusal", refusal: "No." }])] }],
    ["parts that are not objects", { output: [message(["Fix it", 7, null])] }],
    ["an output_text with no text", { output: [message([{ type: "output_text" }])] }],
    [
      "an output_text whose text is not a string",
      { output: [message([{ type: "output_text", text: { value: "Fix it" } }])] },
    ],
    [
      "content on an item that is not a message",
      { output: [{ type: "reasoning", content: [{ type: "output_text", text: "Fix it" }] }] },
    ],
    ["only the SDK's output_text convenience field", { output_text: "Fix it" }],
    ["an error envelope", { error: { code: "rate_limit_exceeded", type: "rate_limit_error" } }],
    ["the other provider's shape", { content: [{ type: "text", text: "Fix it" }] }],
  ])("returns null for %s", (_what, body) => {
    expect(textOf(body)).toBeNull();
  });

  // The first output text is the answer; a malformed one is not skipped for a later one.
  it("returns null when the first output text is malformed, whatever follows", () => {
    expect(
      textOf({
        output: [
          message([
            { type: "output_text", text: 7 },
            { type: "output_text", text: "Later" },
          ]),
        ],
      }),
    ).toBeNull();
  });
});

describe("anthropic classify", () => {
  const cases: ReadonlyArray<[number, string | null, ProviderCategory]> = [
    [401, null, "authentication_failed"],
    [403, null, "authentication_failed"],
    [404, null, "model_unavailable"],
    [429, null, "rate_limited"],
    [413, null, "request_rejected"],
    [400, "invalid_request_error", "request_rejected"],
    [529, "overloaded_error", "temporary_service_failure"],
    [500, null, "temporary_service_failure"],
    // No signal in the records maps this status; the fallback path.
    [418, null, "request_rejected"],
  ];

  it.each(cases)("status %i (code %s) -> %s", (status, errorCode, expected) => {
    expect(PROVIDER_ADAPTERS.anthropic.classify(status, errorCode)).toBe(expected);
  });
});

describe("openai classify", () => {
  const cases: ReadonlyArray<[number, string | null, ProviderCategory]> = [
    [401, null, "authentication_failed"],
    [403, null, "authentication_failed"],
    [404, null, "model_unavailable"],
    [429, "rate_limit_error", "rate_limited"],
    [429, "insufficient_quota", "usage_limit_reached"],
    [400, "invalid_request_error", "request_rejected"],
    [503, null, "temporary_service_failure"],
    [418, null, "request_rejected"],
  ];

  it.each(cases)("status %i (code %s) -> %s", (status, errorCode, expected) => {
    expect(PROVIDER_ADAPTERS.openai.classify(status, errorCode)).toBe(expected);
  });
});

describe("anthropic errorCodeOf", () => {
  it("reads error.type from a well-formed envelope", () => {
    const body = { type: "error", error: { type: "rate_limit_error", message: "slow down" } };
    expect(PROVIDER_ADAPTERS.anthropic.errorCodeOf(body)).toBe("rate_limit_error");
  });

  it("returns null for a non-object body", () => {
    expect(PROVIDER_ADAPTERS.anthropic.errorCodeOf("not json")).toBeNull();
  });

  it("returns null for a null body", () => {
    expect(PROVIDER_ADAPTERS.anthropic.errorCodeOf(null)).toBeNull();
  });

  it("returns null for an array body", () => {
    expect(PROVIDER_ADAPTERS.anthropic.errorCodeOf([])).toBeNull();
  });

  it("returns null when error is missing", () => {
    expect(PROVIDER_ADAPTERS.anthropic.errorCodeOf({})).toBeNull();
  });

  it("returns null when error is not an object", () => {
    expect(PROVIDER_ADAPTERS.anthropic.errorCodeOf({ error: "oops" })).toBeNull();
  });

  it("returns null when error.type is not a string", () => {
    expect(PROVIDER_ADAPTERS.anthropic.errorCodeOf({ error: { type: 42 } })).toBeNull();
  });
});

describe("openai errorCodeOf", () => {
  it("prefers error.code over error.type", () => {
    const body = { error: { code: "insufficient_quota", type: "insufficient_quota" } };
    expect(PROVIDER_ADAPTERS.openai.errorCodeOf(body)).toBe("insufficient_quota");
  });

  it("falls back to error.type when code is absent", () => {
    const body = { error: { type: "rate_limit_error", code: null } };
    expect(PROVIDER_ADAPTERS.openai.errorCodeOf(body)).toBe("rate_limit_error");
  });

  it("returns null when neither code nor type is a string", () => {
    expect(PROVIDER_ADAPTERS.openai.errorCodeOf({ error: {} })).toBeNull();
  });

  it("returns null for a non-object body", () => {
    expect(PROVIDER_ADAPTERS.openai.errorCodeOf(42)).toBeNull();
  });

  it("returns null when error is not an object", () => {
    expect(PROVIDER_ADAPTERS.openai.errorCodeOf({ error: null })).toBeNull();
  });
});

describe("anthropic validate", () => {
  it("returns ok with a credential hint on success", async () => {
    const double = createProviderDouble("anthropic", "ok");
    const result = await PROVIDER_ADAPTERS.anthropic.validate({
      origin: "https://double.example",
      credential: "sk-ant-abcd1234wxyz",
      fetchImpl: double.fetchImpl,
    });
    expect(result).toEqual({ kind: "ok", accountHint: "...wxyz" });
    expect(double.calls).toHaveLength(1);
    expect(double.calls[0]?.url).toBe("https://double.example/v1/models");
    expect(double.calls[0]?.headers["x-api-key"]).toBe("sk-ant-abcd1234wxyz");
  });

  it("classifies a provider-shaped failure body", async () => {
    const double = createProviderDouble("anthropic", "auth_failed");
    const result = await PROVIDER_ADAPTERS.anthropic.validate({
      origin: "https://double.example",
      credential: "sk-ant-bad",
      fetchImpl: double.fetchImpl,
    });
    expect(result).toEqual({ kind: "failed", category: "authentication_failed" });
  });

  it("treats a rejected fetch as a temporary service failure", async () => {
    const throwingFetch: typeof fetch = async () => {
      throw new Error("network down");
    };
    const result = await PROVIDER_ADAPTERS.anthropic.validate({
      origin: "https://unreachable.example",
      credential: "sk-ant-x",
      fetchImpl: throwingFetch,
    });
    expect(result).toEqual({ kind: "failed", category: "temporary_service_failure" });
  });

  it("classifies a failure whose body is not valid JSON", async () => {
    const brokenBodyFetch: typeof fetch = async () => new Response("not json", { status: 500 });
    const result = await PROVIDER_ADAPTERS.anthropic.validate({
      origin: "https://double.example",
      credential: "sk-ant-x",
      fetchImpl: brokenBodyFetch,
    });
    expect(result).toEqual({ kind: "failed", category: "temporary_service_failure" });
  });
});

describe("openai validate", () => {
  it("returns ok with a credential hint on success", async () => {
    const double = createProviderDouble("openai", "ok");
    const result = await PROVIDER_ADAPTERS.openai.validate({
      origin: "https://double.example",
      credential: "sk-openai-abcd1234wxyz",
      fetchImpl: double.fetchImpl,
    });
    expect(result).toEqual({ kind: "ok", accountHint: "...wxyz" });
    expect(double.calls[0]?.url).toBe("https://double.example/v1/models");
    expect(double.calls[0]?.headers.authorization).toBe("Bearer sk-openai-abcd1234wxyz");
  });

  it("classifies a provider-shaped failure body", async () => {
    const double = createProviderDouble("openai", "usage_limit");
    const result = await PROVIDER_ADAPTERS.openai.validate({
      origin: "https://double.example",
      credential: "sk-openai-bad",
      fetchImpl: double.fetchImpl,
    });
    expect(result).toEqual({ kind: "failed", category: "usage_limit_reached" });
  });

  it("treats a rejected fetch as a temporary service failure", async () => {
    const throwingFetch: typeof fetch = async () => {
      throw new Error("network down");
    };
    const result = await PROVIDER_ADAPTERS.openai.validate({
      origin: "https://unreachable.example",
      credential: "sk-openai-x",
      fetchImpl: throwingFetch,
    });
    expect(result).toEqual({ kind: "failed", category: "temporary_service_failure" });
  });

  it("classifies a failure whose body is not valid JSON", async () => {
    const brokenBodyFetch: typeof fetch = async () => new Response("not json", { status: 500 });
    const result = await PROVIDER_ADAPTERS.openai.validate({
      origin: "https://double.example",
      credential: "sk-openai-x",
      fetchImpl: brokenBodyFetch,
    });
    expect(result).toEqual({ kind: "failed", category: "temporary_service_failure" });
  });
});

// Every `ProviderCategory` is reachable through a real fetch, a
// provider-shaped error body, `errorCodeOf`, and `classify`, not only by
// calling `classify` directly.
describe("every ProviderCategory is reachable through a real adapter+double round trip", () => {
  const table: ReadonlyArray<[ProviderId, DoubleMode, ProviderCategory]> = [
    ["anthropic", "rate_limited", "rate_limited"],
    ["anthropic", "auth_failed", "authentication_failed"],
    ["anthropic", "model_unavailable", "model_unavailable"],
    ["anthropic", "rejected", "request_rejected"],
    ["anthropic", "overloaded", "temporary_service_failure"],
    ["openai", "usage_limit", "usage_limit_reached"],
  ];

  it.each(table)("%s / %s -> %s", async (provider, mode, expected) => {
    const double = createProviderDouble(provider, mode);
    const result = await PROVIDER_ADAPTERS[provider].validate({
      origin: "https://double.example",
      credential: "secret",
      fetchImpl: double.fetchImpl,
    });
    expect(result).toEqual({ kind: "failed", category: expected });
  });
});

const ALL_FAILURE_MODES: readonly DoubleMode[] = [
  "rate_limited",
  "usage_limit",
  "auth_failed",
  "model_unavailable",
  "rejected",
  "overloaded",
];

describe("createProviderDouble covers every failure mode for both providers", () => {
  it.each(ALL_FAILURE_MODES)("anthropic mode %s fails validate", async (mode) => {
    const double = createProviderDouble("anthropic", mode);
    const result = await PROVIDER_ADAPTERS.anthropic.validate({
      origin: "https://double.example",
      credential: "sk-ant-x",
      fetchImpl: double.fetchImpl,
    });
    expect(result.kind).toBe("failed");
  });

  it.each(ALL_FAILURE_MODES)("openai mode %s fails validate", async (mode) => {
    const double = createProviderDouble("openai", mode);
    const result = await PROVIDER_ADAPTERS.openai.validate({
      origin: "https://double.example",
      credential: "sk-openai-x",
      fetchImpl: double.fetchImpl,
    });
    expect(result.kind).toBe("failed");
  });
});

describe("createProviderDouble streaming", () => {
  it("streams anthropic SSE frames ending in message_stop", async () => {
    const double = createProviderDouble("anthropic", "ok");
    double.setStreamPacing(2, 0);
    const response = await double.fetchImpl("https://double.example/v1/messages", {
      headers: new Headers({ "x-api-key": "k" }),
    });
    const text = await response.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("event: content_block_delta");
    expect(text.trim().endsWith('data: {"type":"message_stop"}')).toBe(true);
  });

  it("streams openai Responses API events, from created to completed", async () => {
    const double = createProviderDouble("openai", "ok");
    double.setStreamPacing(2, 0);
    const response = await double.fetchImpl("https://double.example/v1/responses", {
      headers: new Headers({ authorization: "Bearer k" }),
    });
    const text = await response.text();
    expect(text).toContain("event: response.created\n");
    expect(text).toContain('"type":"response.output_text.delta"');
    // Two chunks: two delta events, each named on its event line and in its JSON.
    expect((text.match(/event: response\.output_text\.delta\n/g) ?? []).length).toBe(2);
    expect(text.trim().split("\n\n").at(-1)).toMatch(/^event: response\.completed\ndata: /);
    expect(text).not.toContain("[DONE]");
  });

  it("records the effort a request body names, in either provider's field", async () => {
    const double = createProviderDouble("openai", "ok");
    await double.fetchImpl("https://double.example/v1/responses", {
      method: "POST",
      headers: new Headers({ authorization: "Bearer k" }),
      body: JSON.stringify({ model: "gpt-6-sol", reasoning: { effort: "low" }, input: [] }),
    });
    await double.fetchImpl("https://double.example/v1/responses", {
      method: "POST",
      headers: new Headers({ authorization: "Bearer k" }),
      body: JSON.stringify({ model: "gpt-6-sol", input: [] }),
    });
    expect(double.calls.map((call) => call.effort)).toEqual(["low", null]);
  });

  it("returns a plain JSON body for a non-messages path", async () => {
    const double = createProviderDouble("anthropic", "ok");
    const response = await double.fetchImpl("https://double.example/v1/models", {
      headers: new Headers(),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: [] });
  });

  it("setMode switches a later call from ok to a failure shape", async () => {
    const double = createProviderDouble("anthropic", "ok");
    double.setMode("rejected");
    const response = await double.fetchImpl("https://double.example/v1/messages", {
      headers: new Headers(),
    });
    expect(response.status).toBe(400);
  });

  it("resolves a URL instance and a Request instance the same as a string", async () => {
    const double = createProviderDouble("openai");
    await double.fetchImpl(new URL("https://double.example/v1/models"));
    await double.fetchImpl(new Request("https://double.example/v1/models2"));
    expect(double.calls[0]?.url).toBe("https://double.example/v1/models");
    expect(double.calls[1]?.url).toBe("https://double.example/v1/models2");
  });

  it("records an empty header set when init is omitted", async () => {
    const double = createProviderDouble("openai");
    await double.fetchImpl("https://double.example/v1/models");
    expect(double.calls[0]?.headers).toEqual({});
  });
});

describe("resolveProviderOrigin", () => {
  const adapter = PROVIDER_ADAPTERS.anthropic;

  // An override honoured outside local would let a hosted deploy's provider
  // traffic be redirected.
  it("honours the override only when the environment is local", () => {
    expect(resolveProviderOrigin(adapter, "local", "https://provider.double")).toBe(
      "https://provider.double",
    );
    expect(resolveProviderOrigin(adapter, "local", undefined)).toBe(adapter.origin);
    expect(resolveProviderOrigin(adapter, "local", "")).toBe(adapter.origin);
    expect(resolveProviderOrigin(adapter, "hosted", "https://provider.double")).toBe(
      adapter.origin,
    );
    expect(resolveProviderOrigin(adapter, "preview", "https://provider.double")).toBe(
      adapter.origin,
    );
  });
});

const anthropicAdapter = PROVIDER_ADAPTERS.anthropic;
const openaiAdapter = PROVIDER_ADAPTERS.openai;

describe("chatRequest", () => {
  const turns = [
    { role: "user" as const, text: "first", cacheMark: true },
    { role: "assistant" as const, text: "answer" },
    { role: "user" as const, text: "second" },
  ];

  it("anthropic streams a Messages body, marks the cache where asked, and names the effort", () => {
    expect(
      anthropicAdapter.chatRequest({
        model: "claude-sonnet-4-6",
        system: "beside",
        turns,
        maxOutputTokens: 8_192,
        effort: "low",
      }),
    ).toEqual({
      model: "claude-sonnet-4-6",
      max_tokens: 8_192,
      stream: true,
      system: "beside",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "first", cache_control: { type: "ephemeral" } }],
        },
        { role: "assistant", content: [{ type: "text", text: "answer" }] },
        { role: "user", content: [{ type: "text", text: "second" }] },
      ],
      output_config: { effort: "low" },
    });
  });

  it("anthropic names no effort for a model that has none", () => {
    const body = anthropicAdapter.chatRequest({
      model: "claude-sonnet-4-5",
      system: "beside",
      turns,
      maxOutputTokens: 8_192,
      effort: null,
    });
    expect(body).not.toHaveProperty("output_config");
  });

  it("openai streams a Responses body that is not stored, with the effort as reasoning", () => {
    expect(
      openaiAdapter.chatRequest({
        model: "gpt-6",
        system: "beside",
        turns,
        maxOutputTokens: 8_192,
        effort: "minimal",
      }),
    ).toEqual({
      model: "gpt-6",
      instructions: "beside",
      input: [
        { role: "user", content: "first" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "second" },
      ],
      max_output_tokens: 8_192,
      stream: true,
      store: false,
      reasoning: { effort: "minimal" },
    });
  });

  it("openai raises a small allowance to its floor and names no effort for a model with none", () => {
    const body = openaiAdapter.chatRequest({
      model: "gpt-6",
      system: "beside",
      turns,
      maxOutputTokens: 1,
      effort: null,
    });
    expect(body).not.toHaveProperty("reasoning");
    expect((body as { max_output_tokens: number }).max_output_tokens).toBeGreaterThan(1);
  });
});

describe("streamTextOf", () => {
  it("anthropic reads a text delta and nothing else", () => {
    expect(
      anthropicAdapter.streamTextOf({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "hi" },
      }),
    ).toBe("hi");
    expect(anthropicAdapter.streamTextOf(null)).toBeNull();
    expect(anthropicAdapter.streamTextOf({ type: "message_stop" })).toBeNull();
    expect(anthropicAdapter.streamTextOf({ type: "content_block_delta", delta: "hi" })).toBeNull();
    expect(
      anthropicAdapter.streamTextOf({
        type: "content_block_delta",
        delta: { type: "thinking_delta", thinking: "hmm" },
      }),
    ).toBeNull();
    expect(
      anthropicAdapter.streamTextOf({
        type: "content_block_delta",
        delta: { type: "text_delta", text: 5 },
      }),
    ).toBeNull();
  });

  it("openai reads an output text delta and nothing else", () => {
    expect(openaiAdapter.streamTextOf({ type: "response.output_text.delta", delta: "hi" })).toBe(
      "hi",
    );
    expect(openaiAdapter.streamTextOf([])).toBeNull();
    expect(openaiAdapter.streamTextOf({ type: "response.completed" })).toBeNull();
    expect(openaiAdapter.streamTextOf({ type: "response.output_text.delta", delta: 5 })).toBeNull();
  });
});
