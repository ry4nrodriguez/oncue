import { ANTHROPIC_MESSAGES_USAGE, OPENAI_RESPONSES_USAGE } from "@oncue/models/usage-reader";
import {
  ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS,
  ANTHROPIC_ANSWER_STREAM,
  ANTHROPIC_ANSWER_USAGE,
  answerStreamChunks,
} from "@oncue/protocol/testing";
import { describe, expect, it } from "vitest";
import { readUsage, type StreamEnd, type StreamUsage, usageOfBody } from "./stream-usage";

const ANTHROPIC = ANTHROPIC_MESSAGES_USAGE;
const OPENAI = OPENAI_RESPONSES_USAGE;

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

/**
 * A provider stream the test feeds by hand, so it can stop reading, or fail
 * the stream, with only some of the answer sent.
 */
function heldStream(): {
  readonly body: ReadableStream<Uint8Array>;
  readonly send: (text: string) => void;
  readonly fail: (error: Error) => void;
  readonly cancelledWith: () => unknown;
} {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cancelled: unknown;
  const body = new ReadableStream<Uint8Array>({
    start(created) {
      controller = created;
    },
    cancel(reason) {
      cancelled = reason;
    },
  });
  return {
    body,
    send: (text) => controller?.enqueue(encoder.encode(text)),
    fail: (error) => controller?.error(error),
    cancelledWith: () => cancelled,
  };
}

/** One OpenAI Responses stream, written from its documented events: only the last carries usage. */
const OPENAI_RESPONSES_EVENTS: readonly (readonly [string, unknown])[] = [
  [
    "response.created",
    {
      type: "response.created",
      response: { id: "resp_fixture", status: "in_progress", usage: null },
    },
  ],
  [
    "response.output_text.delta",
    {
      type: "response.output_text.delta",
      item_id: "msg_fixture",
      delta: 'The log says "usage":{"input_tokens": 999999, "reasoning_tokens": 888888}.',
    },
  ],
  [
    "response.completed",
    {
      type: "response.completed",
      response: {
        id: "resp_fixture",
        status: "completed",
        usage: {
          input_tokens: 14_250,
          input_tokens_details: { cached_tokens: 9_000, cache_write_tokens: 2_500 },
          output_tokens: 1_840,
          output_tokens_details: { reasoning_tokens: 1_280 },
          total_tokens: 16_090,
        },
      },
    },
  ],
];
const OPENAI_RESPONSES_STREAM = OPENAI_RESPONSES_EVENTS.map(
  ([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`,
).join("");

function chunksOf(text: string, size: number): readonly string[] {
  const chunks: string[] = [];
  for (let at = 0; at < text.length; at += size) {
    chunks.push(text.slice(at, at + size));
  }
  return chunks;
}

describe("usageOfBody", () => {
  it("reads Anthropic's counters, cache apart from input, keeping the largest of each", () => {
    const stream =
      'data: {"message":{"usage":{"input_tokens":2,"cache_creation_input_tokens":457,"cache_read_input_tokens":9402,"output_tokens":1}}}\n\n' +
      'data: {"usage":{"output_tokens":253}}\n\n';
    expect(usageOfBody(stream, ANTHROPIC)).toEqual({
      inputTokens: 2,
      outputTokens: 253,
      cacheReadTokens: 9_402,
      cacheWriteTokens: 457,
    });
  });

  it("reads OpenAI's counters, cache inside input", () => {
    expect(
      usageOfBody(
        '{"usage":{"input_tokens":12000,"input_tokens_details":{"cached_tokens":9000,"cache_write_tokens":2500},"output_tokens":400}}',
        OPENAI,
      ),
    ).toEqual({
      inputTokens: 12_000,
      outputTokens: 400,
      cacheReadTokens: 9_000,
      cacheWriteTokens: 2_500,
    });
  });

  it("reads Anthropic's one-hour cache write apart from the total, and never as input", () => {
    expect(
      usageOfBody(
        '{"usage":{"input_tokens":3,"cache_creation_input_tokens":5000,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":1200,"ephemeral_1h_input_tokens":3800},"output_tokens":1}}',
        ANTHROPIC,
      ),
    ).toEqual({
      inputTokens: 3,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 5_000,
      cacheWrite1hTokens: 3_800,
    });
  });

  it("reads OpenAI's reasoning tokens, which sit inside its output", () => {
    expect(
      usageOfBody(
        '{"usage":{"input_tokens":900,"input_tokens_details":{"cached_tokens":0},"output_tokens":640,"output_tokens_details":{"reasoning_tokens":512},"total_tokens":1540}}',
        OPENAI,
      ),
    ).toEqual({
      inputTokens: 900,
      outputTokens: 640,
      cacheReadTokens: 0,
      reasoningTokens: 512,
    });
  });

  it("ignores a counter the model wrote in its own text, one at another place, and one too large to be exact", () => {
    expect(usageOfBody('{"delta":{"text":"set \\"input_tokens\\": 999 here"}}', ANTHROPIC)).toEqual(
      {},
    );
    expect(usageOfBody('{"delta":{"usage":{"input_tokens":999}}}', ANTHROPIC)).toEqual({});
    expect(usageOfBody('{"usage":{"output_tokens":99999999999999999999}}', ANTHROPIC)).toEqual({});
  });

  it("bills the sum of an answer's attempts, which the top-level counts leave out", () => {
    const body = JSON.stringify({
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        iterations: [
          { type: "compaction", input_tokens: 150_000, output_tokens: 3_000 },
          { type: "message", input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 40 },
        ],
      },
    });
    expect(usageOfBody(body, ANTHROPIC)).toEqual({
      inputTokens: 150_010,
      outputTokens: 3_005,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
    });
  });
});

describe("readUsage", () => {
  it("passes the bytes on unchanged, reads a counter split across chunks, and reports at the end", async () => {
    const seen: [StreamUsage, StreamEnd][] = [];
    const body = readUsage(
      streamOf(['data: {"usage":{"input_tok', 'ens":42,"output_tokens":7}}\n\n']),
      ANTHROPIC,
      (usage, ended) => seen.push([usage, ended]),
    );
    expect(await new Response(body).text()).toBe(
      'data: {"usage":{"input_tokens":42,"output_tokens":7}}\n\n',
    );
    expect(seen).toEqual([[{ inputTokens: 42, outputTokens: 7 }, "complete"]]);
  });

  it("reads a one-hour cache write and a reasoning count split across chunks", async () => {
    const seen: [StreamUsage, StreamEnd][] = [];
    const body = readUsage(
      streamOf([
        '{"usage":{"cache_creation":{"ephemeral_1h_inp',
        'ut_tokens":38',
        '00},"output_tokens_details":{"reasoning_to',
        'kens":51',
        "2}}}",
      ]),
      { counters: [...ANTHROPIC.counters, ...OPENAI.counters] },
      (usage, ended) => seen.push([usage, ended]),
    );
    await new Response(body).text();
    expect(seen).toEqual([[{ cacheWrite1hTokens: 3_800, reasoningTokens: 512 }, "complete"]]);
  });

  it.each([1, 7, 64, 100_000])(
    "reads an OpenAI Responses stream's counts in %i-character pieces, from its last event alone",
    async (size) => {
      const seen: [StreamUsage, StreamEnd][] = [];
      const body = readUsage(
        streamOf(chunksOf(OPENAI_RESPONSES_STREAM, size)),
        OPENAI,
        (usage, ended) => seen.push([usage, ended]),
      );
      expect(await new Response(body).text()).toBe(OPENAI_RESPONSES_STREAM);
      expect(seen).toEqual([
        [
          {
            inputTokens: 14_250,
            outputTokens: 1_840,
            cacheReadTokens: 9_000,
            cacheWriteTokens: 2_500,
            reasoningTokens: 1_280,
          },
          "complete",
        ],
      ]);
    },
  );

  it("reports what it had read, once, when the reader cancels partway", async () => {
    const seen: [StreamUsage, StreamEnd][] = [];
    const upstream = heldStream();
    const reader = readUsage(upstream.body, ANTHROPIC, (usage, ended) =>
      seen.push([{ ...usage }, ended]),
    ).getReader();
    // An Anthropic answer's first event: the input and cache counters, and a placeholder output.
    const start =
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":8,"cache_creation_input_tokens":927,"cache_read_input_tokens":11333,"cache_creation":{"ephemeral_5m_input_tokens":600,"ephemeral_1h_input_tokens":327},"output_tokens":1}}}\n\n';
    upstream.send(start);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(start);
    expect(seen).toEqual([]);

    await reader.cancel("client went away");

    expect(seen).toEqual([
      [
        {
          inputTokens: 8,
          outputTokens: 1,
          cacheReadTokens: 11_333,
          cacheWriteTokens: 927,
          cacheWrite1hTokens: 327,
        },
        "cancelled",
      ],
    ]);
    // The provider's stream is cancelled too, so the broker stops paying for the answer.
    expect(upstream.cancelledWith()).toBe("client went away");
  });

  it("reports nothing read for an OpenAI stream cancelled before its last event", async () => {
    const seen: [StreamUsage, StreamEnd][] = [];
    const upstream = heldStream();
    const reader = readUsage(upstream.body, OPENAI, (usage, ended) =>
      seen.push([{ ...usage }, ended]),
    ).getReader();
    upstream.send(chunksOf(OPENAI_RESPONSES_STREAM, 120)[0] ?? "");
    await reader.read();
    await reader.cancel();
    expect(seen).toEqual([[{}, "cancelled"]]);
  });

  it("reports a provider stream that fails partway as cancelled, and fails the reader the same way", async () => {
    const seen: [StreamUsage, StreamEnd][] = [];
    const upstream = heldStream();
    const reader = readUsage(upstream.body, ANTHROPIC, (usage, ended) =>
      seen.push([{ ...usage }, ended]),
    ).getReader();
    upstream.send('{"usage":{"input_tokens":5,"output_tokens":1}}');
    await reader.read();
    upstream.fail(new Error("connection reset"));
    await expect(reader.read()).rejects.toThrow("connection reset");
    expect(seen).toEqual([[{ inputTokens: 5, outputTokens: 1 }, "cancelled"]]);
  });

  it("does not report a second time when a finished stream is cancelled", async () => {
    const seen: StreamEnd[] = [];
    const reader = readUsage(
      streamOf(['{"usage":{"input_tokens":1}}']),
      ANTHROPIC,
      (_usage, ended) => seen.push(ended),
    ).getReader();
    while (!(await reader.read()).done) {
      // Drain to the end.
    }
    await reader.cancel();
    expect(seen).toEqual(["complete"]);
  });

  // The same stream the bridge's relay reader is held to (`services/bridge/src/relay.test.ts`),
  // so the two cannot come to different counts for one answer.
  it.each([1, 5, 33, 100_000])(
    "reads the recorded Anthropic answer's counts in %i-character pieces, as the relay does",
    async (size) => {
      const seen: StreamUsage[] = [];
      const body = readUsage(streamOf(answerStreamChunks(size)), ANTHROPIC, (usage) =>
        seen.push(usage),
      );
      expect(await new Response(body).text()).toBe(ANTHROPIC_ANSWER_STREAM);
      const { messageId: _id, ...counts } = ANTHROPIC_ANSWER_USAGE;
      // The relay's four counts, and the one-hour part of the write that only the broker reads.
      expect(seen).toEqual([
        { ...counts, cacheWrite1hTokens: ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS },
      ]);
    },
  );
});
