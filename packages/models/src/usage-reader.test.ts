import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_MESSAGES_USAGE,
  answerCountsOf,
  createUsageReader,
  OPENAI_RESPONSES_USAGE,
  type UsageReading,
  type UsageRules,
} from "./usage-reader";

function readAll(rules: UsageRules, chunks: readonly string[]): UsageReading {
  const reader = createUsageReader(rules);
  for (const chunk of chunks) {
    reader.push(chunk);
  }
  return reader.end();
}

/** Every way of cutting `text` into two chunks, so no split can lose a count. */
function everySplit(text: string): string[][] {
  return Array.from({ length: text.length + 1 }, (_, at) => [text.slice(0, at), text.slice(at)]);
}

function sse(...events: readonly unknown[]): string {
  return events.map((event) => `event: x\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const ANTHROPIC_STREAM = sse(
  {
    type: "message_start",
    message: {
      id: "msg_01",
      type: "message",
      content: [],
      usage: {
        input_tokens: 12,
        cache_read_input_tokens: 4000,
        cache_creation_input_tokens: 300,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
        output_tokens: 1,
      },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 57 } },
  { type: "message_stop" },
);

const ANTHROPIC_COUNTS = {
  inputTokens: 12,
  outputTokens: 57,
  cacheReadTokens: 4000,
  cacheWriteTokens: 300,
  cacheWrite1hTokens: 200,
};

describe("createUsageReader on Anthropic's stream", () => {
  it("reads the counts and the answer's id, whatever the chunks", () => {
    for (const chunks of everySplit(ANTHROPIC_STREAM)) {
      const reading = readAll(ANTHROPIC_MESSAGES_USAGE, chunks);
      expect(answerCountsOf(reading)).toEqual(ANTHROPIC_COUNTS);
      expect(reading.ids).toEqual({ answerId: "msg_01" });
    }
  });

  it("reads one character at a time, and with CRLF line ends", () => {
    const crlf = ANTHROPIC_STREAM.replaceAll("\n", "\r\n");
    for (const text of [ANTHROPIC_STREAM, crlf]) {
      const reading = readAll(ANTHROPIC_MESSAGES_USAGE, [...text]);
      expect(answerCountsOf(reading)).toEqual(ANTHROPIC_COUNTS);
    }
  });

  it("never takes a count the model wrote, in its text or in a tool's arguments", () => {
    const forged = sse(
      {
        type: "message_start",
        message: { id: "msg_02", usage: { input_tokens: 5, output_tokens: 1 } },
      },
      {
        type: "content_block_delta",
        delta: { type: "text_delta", text: '"usage": {"input_tokens": 999999}' },
      },
      {
        type: "content_block_delta",
        delta: { type: "input_json_delta", partial_json: '{"usage":{"output_tokens":888888}}' },
      },
      // A tool's arguments as an object, as some providers send them.
      {
        type: "content_block_start",
        content_block: { type: "tool_use", input: { usage: { input_tokens: 777777 } } },
      },
      { type: "message_delta", usage: { output_tokens: 9 } },
    );
    expect(answerCountsOf(readAll(ANTHROPIC_MESSAGES_USAGE, [forged]))).toEqual({
      inputTokens: 5,
      outputTokens: 9,
    });
  });

  it("bills the sum of the attempts when the answer lists them", () => {
    const attempts = [
      {
        type: "compaction",
        input_tokens: 150_000,
        output_tokens: 2_000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      {
        type: "message",
        input_tokens: 3_000,
        output_tokens: 400,
        cache_read_input_tokens: 1_000,
        cache_creation_input_tokens: 50,
        cache_creation: { ephemeral_1h_input_tokens: 50 },
      },
    ];
    const stream = sse(
      { type: "message_start", message: { id: "msg_03", usage: { input_tokens: 3_000 } } },
      // The delta restates the whole list; restating must not add it twice.
      { type: "message_delta", usage: { output_tokens: 400, iterations: attempts } },
      { type: "message_delta", usage: { output_tokens: 400, iterations: attempts } },
    );
    expect(answerCountsOf(readAll(ANTHROPIC_MESSAGES_USAGE, [stream]))).toEqual({
      inputTokens: 153_000,
      outputTokens: 2_400,
      cacheReadTokens: 1_000,
      cacheWriteTokens: 50,
      cacheWrite1hTokens: 50,
    });
  });

  it("bills on-demand compaction, whose top-level counts are zero, from its attempt", () => {
    const body = JSON.stringify({
      id: "msg_04",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        iterations: [{ type: "compaction", input_tokens: 80_000, output_tokens: 1_500 }],
      },
    });
    expect(answerCountsOf(readAll(ANTHROPIC_MESSAGES_USAGE, [body]))).toEqual({
      inputTokens: 80_000,
      outputTokens: 1_500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("reads what had passed of a stream that was cut off", () => {
    const cut = ANTHROPIC_STREAM.slice(0, ANTHROPIC_STREAM.indexOf("content_block_delta"));
    expect(answerCountsOf(readAll(ANTHROPIC_MESSAGES_USAGE, [cut]))).toEqual({
      ...ANTHROPIC_COUNTS,
      outputTokens: 1,
    });
    // Cut inside a number: what was read of it still stands.
    const inNumber = 'data: {"usage":{"input_tokens":12';
    expect(readAll(ANTHROPIC_MESSAGES_USAGE, [inNumber]).counters).toEqual({ inputTokens: 12 });
  });

  it("reads a whole body", () => {
    const body = `  ${JSON.stringify({
      id: "msg_05",
      type: "message",
      content: [{ type: "text", text: "ok" }],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 0 },
    })}`;
    const reading = readAll(ANTHROPIC_MESSAGES_USAGE, ["  ", body]);
    expect(answerCountsOf(reading)).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 0,
    });
    expect(reading.ids).toEqual({ answerId: "msg_05" });
  });
});

describe("createUsageReader on OpenAI's stream", () => {
  const stream = sse(
    { type: "response.created", response: { id: "resp_1", usage: null } },
    { type: "response.output_text.delta", delta: '"input_tokens": 99999' },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        usage: {
          input_tokens: 12_000,
          input_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 7_000 },
          output_tokens: 900,
          output_tokens_details: { reasoning_tokens: 600 },
          total_tokens: 12_900,
        },
      },
    },
  );

  it("reads the final counts in OpenAI's own meaning", () => {
    for (const chunks of everySplit(stream)) {
      const reading = readAll(OPENAI_RESPONSES_USAGE, chunks);
      expect(answerCountsOf(reading)).toEqual({
        inputTokens: 12_000,
        outputTokens: 900,
        cacheReadTokens: 4_000,
        cacheWriteTokens: 7_000,
        reasoningTokens: 600,
      });
      expect(reading.ids).toEqual({ answerId: "resp_1" });
    }
  });
});

describe("createUsageReader's limits", () => {
  const rules: UsageRules = {
    counters: [
      { path: ["n"], counter: "n", combine: "max" },
      { path: ["list", "[]", "n"], counter: "sum", combine: "sum" },
    ],
    ids: [{ path: ["id"], name: "id" }],
  };

  it("keeps only non-negative safe integers", () => {
    for (const bad of [
      "-1",
      "1.5",
      "1e3",
      "12345678901234567890",
      "1234567890123456789012345678",
    ]) {
      expect(readAll(rules, [`{"n":${bad}}`]).counters).toEqual({});
    }
  });

  it("caps a sum at the largest safe integer", () => {
    const big = Number.MAX_SAFE_INTEGER;
    expect(readAll(rules, [`{"list":[{"n":${big}},{"n":${big}}]}`]).counters).toEqual({
      sum: big,
    });
  });

  it("matches no key that is too long or escaped, and keeps no id that is", () => {
    const longKey = "n".repeat(80);
    const body = `{"${longKey}":1,"\\u006e":2,"id":"${"a".repeat(200)}"}`;
    expect(readAll(rules, [body])).toEqual({ counters: {}, ids: {} });
    expect(readAll(rules, ['{"id":"a\\"b"}']).ids).toEqual({});
    expect(readAll(rules, ['{"id":""}']).ids).toEqual({});
  });

  it("keeps the first id it meets, within an event and across events", () => {
    expect(readAll(rules, ['{"id":"first","id":"second"}']).ids).toEqual({ id: "first" });
    expect(readAll(rules, ['data: {"id":"one"}\n\ndata: {"id":"two"}\n\n']).ids).toEqual({
      id: "one",
    });
  });

  it("reads past nested values, literals and empty containers", () => {
    const body = JSON.stringify({
      a: [],
      b: {},
      c: [true, false, null, "s", [1, { n: 50 }]],
      d: { n: 40 },
      n: 3,
    });
    expect(readAll(rules, [body]).counters).toEqual({ n: 3 });
  });

  it("stops at the first character that cannot be JSON, keeping what it read", () => {
    for (const broken of [
      '{"n":3,"list":}',
      '{"n":3 "x":1}',
      '{"n":3,"x" 1}',
      '{"n":3,x:1}',
      '{"n":3,"list":[1}',
      '{"n":3}}',
      '{"n":3, "m": @}',
    ]) {
      expect(readAll(rules, [broken]).counters).toEqual({ n: 3 });
    }
    // Nothing after a whole value is read.
    expect(readAll(rules, ['{"n":3} {"n":9}']).counters).toEqual({ n: 3 });
  });

  it("joins an event's data lines and skips every other field and comment", () => {
    const text = [
      ": a comment",
      "retry: 1000",
      "averyverylongfield: data",
      'data: {"n":',
      "data: 4}",
      "",
      "",
      'data: {"n":2}',
      "",
    ].join("\n");
    expect(readAll(rules, [text]).counters).toEqual({ n: 4 });
  });

  it("keeps the largest of a counter's values within one event", () => {
    expect(readAll(rules, ['{"n":5,"n":3}']).counters).toEqual({ n: 5 });
  });

  it("reads strings past rules that name no id", () => {
    const noIds: UsageRules = { counters: rules.counters };
    expect(readAll(noIds, ['{"id":"x","n":1}'])).toEqual({ counters: { n: 1 }, ids: {} });
  });

  it("reads nothing from nothing", () => {
    expect(readAll(rules, [])).toEqual({ counters: {}, ids: {} });
    expect(readAll(rules, ["   \n"])).toEqual({ counters: {}, ids: {} });
  });
});

describe("answerCountsOf", () => {
  it("passes the top-level counts when there are no attempts", () => {
    expect(answerCountsOf({ counters: { outputTokens: 2 }, ids: {} })).toEqual({
      outputTokens: 2,
    });
  });
});
