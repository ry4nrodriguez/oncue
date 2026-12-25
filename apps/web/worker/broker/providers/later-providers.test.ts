import { describe, expect, it } from "vitest";
import { createProviderDouble, type DoubleMode, effortIn } from "../../test/provider-double";
import { WIRE_SHAPES } from "../shapes";
import { usageOfBody } from "../stream-usage";
import { PROVIDER_ADAPTERS, type ProviderCategory, type ProviderId } from "./adapter";
import { GOOGLE_TEXT_FLOOR_TOKENS } from "./google";
import {
  classifyResponsesError,
  RESPONSES_TEXT_FLOOR_TOKENS,
  responsesErrorCodeOf,
} from "./responses-provider";

const google = PROVIDER_ADAPTERS.google;
const RESPONSES_PROVIDERS = ["xai", "meta"] as const;

describe("the later providers' adapters", () => {
  it("send each key in the header its provider reads", () => {
    const headers = new Headers();
    google.applyCredential(headers, "g-secret");
    expect(headers.get("x-goog-api-key")).toBe("g-secret");
    expect(headers.get("authorization")).toBeNull();
    for (const provider of RESPONSES_PROVIDERS) {
      const bearer = new Headers();
      PROVIDER_ADAPTERS[provider].applyCredential(bearer, "k-secret");
      expect(bearer.get("authorization")).toBe("Bearer k-secret");
    }
  });

  it("speak the shapes their providers serve, at their own origins", () => {
    expect(google.shapes).toEqual(["google-generate-content"]);
    expect(google.origin).toBe("https://generativelanguage.googleapis.com");
    expect(PROVIDER_ADAPTERS.xai.origin).toBe("https://api.x.ai");
    expect(PROVIDER_ADAPTERS.meta.origin).toBe("https://api.meta.ai");
    for (const provider of RESPONSES_PROVIDERS) {
      expect(PROVIDER_ADAPTERS[provider].shapes).toEqual(["openai-responses"]);
    }
  });

  it("carry xAI's conversation header upstream, and nothing extra for Google or Meta", () => {
    expect(PROVIDER_ADAPTERS.xai.forwardedRequestHeaders).toEqual(["x-grok-conv-id"]);
    expect(PROVIDER_ADAPTERS.meta.forwardedRequestHeaders).toEqual([]);
    expect(google.forwardedRequestHeaders).toEqual([]);
  });
});

describe("textRequest and textOf", () => {
  const input = { model: "m", system: "Name the task.", user: "Fix it", maxOutputTokens: 40 };

  it("asks Google with a system instruction and a floor under the allowance", () => {
    expect(google.textRequest(input)).toEqual({
      systemInstruction: { parts: [{ text: "Name the task." }] },
      contents: [{ role: "user", parts: [{ text: "Fix it" }] }],
      generationConfig: { maxOutputTokens: GOOGLE_TEXT_FLOOR_TOKENS },
    });
    expect(google.textRequest({ ...input, maxOutputTokens: 9_000 })).toMatchObject({
      generationConfig: { maxOutputTokens: 9_000 },
    });
  });

  it("reads Google's first answer text, past a thought summary", () => {
    const answer = (parts: unknown) => ({ candidates: [{ content: { parts } }] });
    expect(
      google.textOf(
        answer([{ text: "thinking", thought: true }, { thoughtSignature: "s" }, { text: "Name" }]),
      ),
    ).toBe("Name");
    expect(google.textOf(answer([{ text: "" }]))).toBe("");
    for (const body of [
      null,
      [],
      {},
      { candidates: [] },
      { candidates: [null] },
      { candidates: [{ content: "x" }] },
      { candidates: [{ content: { parts: "x" } }] },
      answer([null, { text: 3 }]),
    ]) {
      expect(google.textOf(body)).toBeNull();
    }
  });

  it("asks xAI and Meta in the Responses shape, never stored", () => {
    for (const provider of RESPONSES_PROVIDERS) {
      expect(PROVIDER_ADAPTERS[provider].textRequest(input)).toEqual({
        model: "m",
        instructions: "Name the task.",
        input: "Fix it",
        max_output_tokens: RESPONSES_TEXT_FLOOR_TOKENS,
        store: false,
      });
    }
  });

  it("reads the Responses answer's output text, past reasoning and other parts", () => {
    const adapter = PROVIDER_ADAPTERS.xai;
    expect(
      adapter.textOf({
        output: [
          { type: "reasoning" },
          null,
          { type: "message", content: "x" },
          {
            type: "message",
            content: [null, { type: "refusal" }, { type: "output_text", text: "Name" }],
          },
        ],
      }),
    ).toBe("Name");
    for (const body of [
      null,
      {},
      { output: "x" },
      { output: [{ type: "message", content: [] }] },
    ]) {
      expect(adapter.textOf(body)).toBeNull();
    }
  });
});

describe("chatRequest and streamTextOf, for a side chat", () => {
  const turns = [
    { role: "user" as const, text: "first", cacheMark: true },
    { role: "assistant" as const, text: "answer" },
    { role: "user" as const, text: "second" },
  ];

  it("asks Google with its own roles, a floor under the allowance, and the effort as a thinking level", () => {
    expect(
      google.chatRequest({
        model: "m",
        system: "beside",
        turns,
        maxOutputTokens: 1,
        effort: "low",
      }),
    ).toEqual({
      systemInstruction: { parts: [{ text: "beside" }] },
      contents: [
        { role: "user", parts: [{ text: "first" }] },
        { role: "model", parts: [{ text: "answer" }] },
        { role: "user", parts: [{ text: "second" }] },
      ],
      generationConfig: {
        maxOutputTokens: GOOGLE_TEXT_FLOOR_TOKENS,
        thinkingConfig: { thinkingLevel: "low" },
      },
    });
    const none = google.chatRequest({
      model: "m",
      system: "beside",
      turns,
      maxOutputTokens: 8_192,
      effort: null,
    });
    expect(none.generationConfig).toEqual({ maxOutputTokens: 8_192 });
  });

  it("reads each Google event's answer text, joining its parts and leaving thought out", () => {
    const event = (parts: unknown) => ({ candidates: [{ content: { parts } }] });
    expect(google.streamTextOf(event([{ text: "a" }, { text: "b" }]))).toBe("ab");
    expect(google.streamTextOf(event([{ thought: true, text: "hmm" }, { text: "c" }]))).toBe("c");
    expect(google.streamTextOf(event([{ thought: true, text: "hmm" }]))).toBeNull();
    expect(google.streamTextOf(event([5, { functionCall: {} }]))).toBeNull();
    expect(google.streamTextOf(event("parts"))).toBeNull();
    expect(google.streamTextOf({ candidates: [5] })).toBeNull();
    expect(google.streamTextOf({ candidates: [{ content: 5 }] })).toBeNull();
    expect(google.streamTextOf({ candidates: "none" })).toBeNull();
    expect(google.streamTextOf(null)).toBeNull();
  });

  it("asks xAI and Meta in the Responses shape, streamed and never stored", () => {
    for (const provider of RESPONSES_PROVIDERS) {
      const adapter = PROVIDER_ADAPTERS[provider];
      expect(
        adapter.chatRequest({
          model: "m",
          system: "beside",
          turns,
          maxOutputTokens: 1,
          effort: "low",
        }),
      ).toEqual({
        model: "m",
        instructions: "beside",
        input: [
          { role: "user", content: "first" },
          { role: "assistant", content: "answer" },
          { role: "user", content: "second" },
        ],
        max_output_tokens: RESPONSES_TEXT_FLOOR_TOKENS,
        stream: true,
        store: false,
        reasoning: { effort: "low" },
      });
      expect(
        adapter.chatRequest({
          model: "m",
          system: "beside",
          turns,
          maxOutputTokens: 8_192,
          effort: null,
        }),
      ).not.toHaveProperty("reasoning");
      expect(adapter.streamTextOf({ type: "response.output_text.delta", delta: "hi" })).toBe("hi");
      expect(adapter.streamTextOf({ type: "response.completed" })).toBeNull();
      expect(adapter.streamTextOf("text")).toBeNull();
    }
  });
});

describe("classify and errorCodeOf", () => {
  it("reads a bad Google key from its 400's reason, and the rest by status", () => {
    const table: ReadonlyArray<[number, string | null, ProviderCategory]> = [
      [400, "API_KEY_INVALID", "authentication_failed"],
      [400, "INVALID_ARGUMENT", "request_rejected"],
      [401, null, "authentication_failed"],
      [403, "PERMISSION_DENIED", "authentication_failed"],
      [404, "NOT_FOUND", "model_unavailable"],
      [429, "RESOURCE_EXHAUSTED", "rate_limited"],
      [500, null, "temporary_service_failure"],
      [503, null, "temporary_service_failure"],
      [409, null, "request_rejected"],
    ];
    for (const [status, code, category] of table) {
      expect(google.classify(status, code)).toBe(category);
    }
  });

  it("prefers a Google detail's reason to its status", () => {
    expect(
      google.errorCodeOf({
        error: {
          status: "INVALID_ARGUMENT",
          details: [null, { "@type": "x" }, { reason: "API_KEY_INVALID" }],
        },
      }),
    ).toBe("API_KEY_INVALID");
    expect(google.errorCodeOf({ error: { status: "NOT_FOUND", details: [] } })).toBe("NOT_FOUND");
    expect(google.errorCodeOf({ error: { status: "NOT_FOUND" } })).toBe("NOT_FOUND");
    for (const body of [null, "x", {}, { error: "x" }, { error: {} }]) {
      expect(google.errorCodeOf(body)).toBeNull();
    }
  });

  it("reads xAI's and Meta's errors by status, their code in either envelope", () => {
    const table: ReadonlyArray<[number, ProviderCategory]> = [
      [400, "request_rejected"],
      [401, "authentication_failed"],
      [403, "authentication_failed"],
      [404, "model_unavailable"],
      [429, "rate_limited"],
      [500, "temporary_service_failure"],
      [422, "request_rejected"],
    ];
    for (const [status, category] of table) {
      expect(classifyResponsesError(status, null)).toBe(category);
    }
    expect(responsesErrorCodeOf({ error: { code: "c", type: "t" } })).toBe("c");
    expect(responsesErrorCodeOf({ error: { type: "t" } })).toBe("t");
    expect(responsesErrorCodeOf({ error: {} })).toBeNull();
    expect(responsesErrorCodeOf({ code: "bare" })).toBe("bare");
    expect(responsesErrorCodeOf({})).toBeNull();
    expect(responsesErrorCodeOf(null)).toBeNull();
  });
});

describe("validate against the provider double", () => {
  const later: readonly ProviderId[] = ["google", "xai", "meta"];
  const failures: ReadonlyArray<[DoubleMode, ProviderCategory]> = [
    ["auth_failed", "authentication_failed"],
    ["rate_limited", "rate_limited"],
    ["model_unavailable", "model_unavailable"],
    ["rejected", "request_rejected"],
    ["overloaded", "temporary_service_failure"],
  ];

  it.each(later)(
    "%s accepts a good key and lists its models at the provider's own path",
    async (provider) => {
      const double = createProviderDouble(provider, "ok");
      const result = await PROVIDER_ADAPTERS[provider].validate({
        origin: "https://double.example",
        credential: "key-abcd",
        fetchImpl: double.fetchImpl,
      });
      expect(result).toEqual({ kind: "ok", accountHint: "...abcd" });
      expect(double.calls[0]?.url).toBe(
        provider === "google"
          ? "https://double.example/v1beta/models"
          : "https://double.example/v1/models",
      );
    },
  );

  it.each(later)("%s names each failure the double answers", async (provider) => {
    for (const [mode, category] of failures) {
      const double = createProviderDouble(provider, mode);
      const result = await PROVIDER_ADAPTERS[provider].validate({
        origin: "https://double.example",
        credential: "key",
        fetchImpl: double.fetchImpl,
      });
      expect(result).toEqual({ kind: "failed", category });
    }
  });

  it.each(later)(
    "%s reads a failed transport as temporary, and a body that is not JSON by status",
    async (provider) => {
      const thrown = await PROVIDER_ADAPTERS[provider].validate({
        origin: "https://double.example",
        credential: "key",
        fetchImpl: () => Promise.reject(new Error("offline")),
      });
      expect(thrown).toEqual({ kind: "failed", category: "temporary_service_failure" });
      const garbled = await PROVIDER_ADAPTERS[provider].validate({
        origin: "https://double.example",
        credential: "key",
        fetchImpl: async () => new Response("<html>", { status: 404 }),
      });
      expect(garbled).toEqual({ kind: "failed", category: "model_unavailable" });
    },
  );
});

describe("the provider double's Google answer", () => {
  it("streams chunks whose last usage the broker reads, the cache inside the prompt", async () => {
    const double = createProviderDouble("google", "ok");
    double.setStreamPacing(3, 0);
    const body = JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "hello there" }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
    });
    const url =
      "https://double.example/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse";
    const first = await (await double.fetchImpl(url, { method: "POST", body })).text();
    const counted = usageOfBody(first, WIRE_SHAPES["google-generate-content"].usage);
    expect(counted.outputTokens).toBe(3);
    expect(counted.inputTokens).toBeGreaterThan(0);
    expect(double.calls[0]?.effort).toBe("high");
    // The same conversation again reads its prompt back from the cache.
    const second = await (await double.fetchImpl(url, { method: "POST", body })).text();
    expect(
      usageOfBody(second, WIRE_SHAPES["google-generate-content"].usage).cacheReadTokens,
    ).toBeGreaterThan(0);
    expect(effortIn(JSON.stringify({ generationConfig: {} }))).toBeNull();
  });

  it("refuses a request its key may not make with Google's 403", async () => {
    const double = createProviderDouble("google", "request_forbidden");
    const refused = await double.fetchImpl(
      "https://double.example/v1beta/models/gemini-4-hydrogen:generateContent",
      { method: "POST", body: "{}" },
    );
    expect(refused.status).toBe(403);
  });
});
