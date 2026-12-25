import { ANTHROPIC_ANSWER_USAGE, answerStreamChunks } from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import {
  brokerForwardPath,
  brokerShapePath,
  createAnswerUsageReader,
  createRelayTokenHolder,
  planRelayRequest,
  planRelayResponseHeaders,
  RELAY_HOST,
  RELAY_MESSAGES_PATH,
  RELAY_REQUEST_PATHS,
  RELAY_RESPONSES_PATH,
  type RelayConfig,
  type RelayRequest,
  readPromptCounts,
} from "./relay";

const CONFIG: RelayConfig = {
  brokerOrigin: "https://oncue.example",
  sessionId: "sess_1",
  port: 8787,
};

const TOKEN = "mbt_session_token_value";
/** What every harness's client sends as `Host` to the relay on `CONFIG.port`. */
const HARNESS_HOST = "127.0.0.1:8787";

function request(overrides: Partial<RelayRequest> = {}): RelayRequest {
  return {
    method: "POST",
    path: RELAY_MESSAGES_PATH,
    headers: { host: HARNESS_HOST, "content-type": "application/json" },
    remoteAddress: RELAY_HOST,
    ...overrides,
  };
}

describe("the relay's request paths", () => {
  it("serves both providers' paths and nothing else", () => {
    // Anthropic's client appends /messages, OpenAI's Responses client /responses.
    for (const path of [RELAY_MESSAGES_PATH, RELAY_RESPONSES_PATH]) {
      expect(RELAY_REQUEST_PATHS).toContain(path);
      expect(planRelayRequest(CONFIG, TOKEN, request({ path })).kind).toBe("forward");
    }
    for (const path of ["/v1/chat/completions", "/toString", "/__proto__", "constructor"]) {
      expect(planRelayRequest(CONFIG, TOKEN, request({ path }))).toMatchObject({
        kind: "refused",
        reason: "path_not_served",
      });
    }
  });

  it("sends each path to the broker's route for its wire shape", () => {
    expect(planRelayRequest(CONFIG, TOKEN, request({ path: RELAY_RESPONSES_PATH }))).toMatchObject({
      url: "https://oncue.example/api/broker/sessions/sess_1/forward/openai-responses",
    });
    expect(brokerShapePath("a/b", "anthropic-messages")).toBe(
      "/api/broker/sessions/a%2Fb/forward/anthropic-messages",
    );
    // The older route stays for the Worker's sake; the relay no longer posts to it.
    expect(brokerForwardPath("sess_1")).toBe("/api/broker/sessions/sess_1/v1/messages");
  });
});

describe("planRelayRequest", () => {
  it("forwards to the broker with the session token attached", () => {
    expect(planRelayRequest(CONFIG, TOKEN, request())).toEqual({
      kind: "forward",
      url: "https://oncue.example/api/broker/sessions/sess_1/forward/anthropic-messages",
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
      },
    });
  });

  it("replaces an authorization header the agent supplied rather than forwarding it", () => {
    const plan = planRelayRequest(
      CONFIG,
      TOKEN,
      request({
        headers: {
          host: HARNESS_HOST,
          "content-type": "application/json",
          authorization: "Bearer sk-agents-own-key",
        },
      }),
    );

    expect(plan).toMatchObject({ headers: { authorization: `Bearer ${TOKEN}` } });
  });

  it("drops every header it was not asked to forward", () => {
    const plan = planRelayRequest(
      CONFIG,
      TOKEN,
      request({
        headers: {
          host: HARNESS_HOST,
          "content-type": "application/json",
          cookie: "session=1",
          "x-forwarded-for": "8.8.8.8",
        },
      }),
    );

    expect(plan).toEqual({
      kind: "forward",
      url: "https://oncue.example/api/broker/sessions/sess_1/forward/anthropic-messages",
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    });
  });

  it.each([
    ["::1", true],
    [`::ffff:${RELAY_HOST}`, true],
    ["10.0.0.4", false],
    ["8.8.8.8", false],
  ])("accepts %s as loopback: %s", (remoteAddress, allowed) => {
    const plan = planRelayRequest(CONFIG, TOKEN, request({ remoteAddress }));

    expect(plan.kind).toBe(allowed ? "forward" : "refused");
  });

  it.each([
    ["a method it does not serve", request({ method: "GET" }), "method_not_allowed", 405],
    ["a path it does not serve", request({ path: "/token" }), "path_not_served", 404],
    ["a caller off the box", request({ remoteAddress: "10.0.0.4" }), "not_loopback", 403],
  ])("refuses %s", (_name, sent, reason, status) => {
    expect(planRelayRequest(CONFIG, TOKEN, sent)).toEqual({ kind: "refused", reason, status });
  });

  it("refuses with a retryable status when there is no session token yet", () => {
    expect(planRelayRequest(CONFIG, null, request())).toEqual({
      kind: "refused",
      reason: "no_token",
      status: 503,
    });
  });

  it("never puts the token anywhere the agent reads it back", () => {
    const plan = planRelayRequest(CONFIG, TOKEN, request());
    if (plan.kind !== "forward") {
      throw new Error("expected a forward");
    }

    // The token is in the OUTBOUND headers and nowhere else: not the URL, not
    // a refusal, and not any response the relay produces.
    expect(plan.url).not.toContain(TOKEN);
    expect(
      JSON.stringify(planRelayRequest(CONFIG, TOKEN, request({ path: "/token" }))),
    ).not.toContain(TOKEN);
    expect(
      JSON.stringify(planRelayResponseHeaders({ "content-type": "text/plain" })),
    ).not.toContain(TOKEN);
  });
});

describe("planRelayResponseHeaders", () => {
  it("passes back only the headers the agent's client needs", () => {
    expect(
      planRelayResponseHeaders({
        "content-type": "text/event-stream",
        "retry-after": "3",
        "set-cookie": "broker=1",
        "x-internal-connection-id": "conn_1",
      }),
    ).toEqual({ "content-type": "text/event-stream", "retry-after": "3" });
  });
});

describe("createRelayTokenHolder", () => {
  it("starts empty, so a relay that is up before the control plane refuses rather than guesses", () => {
    expect(createRelayTokenHolder().current()).toBeNull();
  });

  it("hands out whichever token is current when a request arrives", () => {
    const holder = createRelayTokenHolder();
    holder.replace("first");
    expect(holder.current()).toBe("first");

    holder.replace("second");
    expect(planRelayRequest(CONFIG, holder.current(), request())).toMatchObject({
      headers: { authorization: "Bearer second" },
    });

    holder.replace(null);
    expect(planRelayRequest(CONFIG, holder.current(), request())).toMatchObject({
      reason: "no_token",
    });
  });

  it("keeps the token out of anything that stringifies the holder", () => {
    const holder = createRelayTokenHolder();
    holder.replace(TOKEN);

    expect(JSON.stringify(holder)).not.toContain(TOKEN);
  });
});

describe("readPromptCounts", () => {
  const COUNTS = { systemTokens: 9_400, toolsTokens: 14_000, oncueToolsTokens: 1_900 };
  const KEY = "0123456789abcdef";
  it("reads a key with three non-negative integers, or a key with a status", () => {
    expect(readPromptCounts(JSON.stringify({ key: KEY, ...COUNTS }))).toEqual({
      kind: "counts",
      key: KEY,
      counts: COUNTS,
    });
    expect(readPromptCounts(JSON.stringify({ key: KEY, status: "pending" }))).toEqual({
      kind: "status",
      key: KEY,
      status: "pending",
    });
    expect(readPromptCounts(JSON.stringify({ key: KEY, status: "unavailable" }))).toEqual({
      kind: "status",
      key: KEY,
      status: "unavailable",
    });
    expect(readPromptCounts(undefined)).toEqual({ kind: "none" });
  });

  it.each([
    ["not json", "{"],
    ["an array", "[1,2,3]"],
    ["null", "null"],
    ["no key", JSON.stringify(COUNTS)],
    ["a key that is not a hash prefix", JSON.stringify({ key: "nope", ...COUNTS })],
    ["a missing field", JSON.stringify({ key: KEY, systemTokens: 1, toolsTokens: 2 })],
    ["an extra field", JSON.stringify({ key: KEY, ...COUNTS, text: "x" })],
    ["a negative count", JSON.stringify({ key: KEY, ...COUNTS, toolsTokens: -1 })],
    ["a fraction", JSON.stringify({ key: KEY, ...COUNTS, toolsTokens: 1.5 })],
    ["a string count", JSON.stringify({ key: KEY, ...COUNTS, toolsTokens: "5" })],
    ["an unknown status", JSON.stringify({ key: KEY, status: "maybe" })],
    ["a status beside counts", JSON.stringify({ key: KEY, status: "pending", ...COUNTS })],
  ])("takes %s as no breakdown", (_name, value) => {
    expect(readPromptCounts(value)).toEqual({ kind: "none" });
  });
});

describe("createAnswerUsageReader", () => {
  const encoder = new TextEncoder();
  function read(chunks: readonly string[]) {
    const reader = createAnswerUsageReader();
    for (const chunk of chunks) {
      reader.push(encoder.encode(chunk));
    }
    return reader.end();
  }

  // The same stream the Model Broker's reader is held to (`stream-usage.test.ts`).
  it.each([1, 5, 33, 100_000])(
    "reads the recorded answer's id and counts in %i-character pieces",
    (size) => {
      expect(read(answerStreamChunks(size))).toEqual(ANTHROPIC_ANSWER_USAGE);
    },
  );

  it("keeps the largest of each counter and the first id, and counts a missing cache as none", () => {
    expect(
      read([
        'data: {"message":{"id":"msg_first","usage":{"input_tokens":4,"output_tokens":1}}}\n\n',
        'data: {"id":"msg_second","usage":{"output_tokens":90}}\n\n',
        'data: {"usage":{"output_tokens":12}}\n\n',
      ]),
    ).toEqual({
      messageId: "msg_first",
      inputTokens: 4,
      outputTokens: 90,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("reads an id whose bytes are split inside a character, and a multi-byte answer around it", () => {
    const bytes = encoder.encode(
      'data: {"message":{"id":"msg_a1","usage":{"input_tokens":2,"output_tokens":3}},"text":"héllo → ok"}',
    );
    const reader = createAnswerUsageReader();
    for (const byte of bytes) {
      reader.push(Uint8Array.of(byte));
    }
    expect(reader.end()).toMatchObject({ messageId: "msg_a1", inputTokens: 2, outputTokens: 3 });
  });

  it("says nothing without an id, without both counts, or for counts too large to be exact", () => {
    expect(read(['{"usage":{"input_tokens":4,"output_tokens":1}}'])).toBeNull();
    expect(read(['{"id":"msg_a","usage":{"input_tokens":4}}'])).toBeNull();
    expect(read(['{"id":"msg_a","usage":{"output_tokens":4}}'])).toBeNull();
    expect(
      read(['{"id":"msg_a","usage":{"input_tokens":99999999999999999999,"output_tokens":4}}']),
    ).toBeNull();
    expect(read([])).toBeNull();
  });

  it("bills an answer that lists its attempts by their sum", () => {
    expect(
      read([
        'data: {"message":{"id":"msg_c","usage":{"input_tokens":3,"output_tokens":1}}}\n\n',
        'data: {"usage":{"output_tokens":4,"iterations":[{"type":"compaction","input_tokens":100,"output_tokens":20},{"type":"message","input_tokens":3,"output_tokens":4,"cache_read_input_tokens":7}]}}\n\n',
      ]),
    ).toEqual({
      messageId: "msg_c",
      inputTokens: 103,
      outputTokens: 24,
      cacheReadTokens: 7,
      cacheWriteTokens: 0,
    });
  });

  it("does not take a count from a tool's arguments, even sent as an object", () => {
    expect(
      read([
        'data: {"message":{"id":"msg_d","usage":{"input_tokens":3,"output_tokens":1}}}\n\n',
        'data: {"content_block":{"type":"tool_use","input":{"usage":{"input_tokens":999999}}}}\n\n',
      ]),
    ).toMatchObject({ inputTokens: 3 });
  });

  it("does not take an id or a counter the model wrote in its own words, nor another kind of id", () => {
    expect(
      read([
        'data: {"delta":{"text":"{\\"id\\":\\"msg_fake\\",\\"input_tokens\\": 9, \\"output_tokens\\": 9}"}}\n\n',
        'data: {"content_block":{"id":"toolu_01","name":"Bash"}}\n\n',
        'data: {"id":"resp_01","usage":{"input_tokens":5,"output_tokens":6}}\n\n',
      ]),
    ).toBeNull();
  });
});
