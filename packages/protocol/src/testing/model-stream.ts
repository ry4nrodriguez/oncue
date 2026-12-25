// One streamed Anthropic Messages answer, for the two places that read token
// counts out of a model stream as it passes: the Model Broker
// (`apps/web/worker/broker/stream-usage.ts`) and the bridge's relay
// (`services/bridge/src/relay.ts`). Both suites read this one stream and must
// arrive at the counts below, so the two readers cannot drift apart.
//
// Written from Anthropic's documented streaming events, not captured from a
// provider: OnCue never stores a model answer's bytes. It carries what a reader
// must get right: the placeholder output count at the start and the real one
// at the end, cache counters beside the input, a nested `cache_creation` whose
// field names end like the counters' and which splits the cache write between
// its 5-minute and 1-hour lifetimes, and text and tool input in which the
// model wrote look-alike counters and a look-alike id.

const events: readonly (readonly [string, unknown])[] = [
  [
    "message_start",
    {
      type: "message_start",
      message: {
        id: "msg_01FixtureAnswer0000000001",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5-20250929",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 8,
          cache_creation_input_tokens: 927,
          cache_read_input_tokens: 11_333,
          cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 327 },
          output_tokens: 1,
          service_tier: "standard",
        },
      },
    },
  ],
  [
    "content_block_start",
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  ],
  ["ping", { type: "ping" }],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "text_delta",
        text: 'The log line reads {"id":"msg_not_this_answer","usage":{"input_tokens": 999999, "output_tokens": 888888}}.',
      },
    },
  ],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  [
    "content_block_start",
    {
      type: "content_block_start",
      index: 1,
      content_block: {
        type: "tool_use",
        id: "toolu_01FixtureCall00000000001",
        name: "Bash",
        input: {},
      },
    },
  ],
  [
    "content_block_delta",
    {
      type: "content_block_delta",
      index: 1,
      delta: {
        type: "input_json_delta",
        partial_json: '{"command": "grep -c \'\\"cache_read_input_tokens\\": 777777\' usage.log"}',
      },
    },
  ],
  ["content_block_stop", { type: "content_block_stop", index: 1 }],
  [
    "message_delta",
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: {
        input_tokens: 8,
        cache_creation_input_tokens: 927,
        cache_read_input_tokens: 11_333,
        output_tokens: 377,
      },
    },
  ],
  ["message_stop", { type: "message_stop" }],
];

/** The answer's bytes, as server-sent events. */
export const ANTHROPIC_ANSWER_STREAM: string = events
  .map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
  .join("");

/** What the provider said this answer cost, and the id it gave the answer. */
export const ANTHROPIC_ANSWER_USAGE = {
  messageId: "msg_01FixtureAnswer0000000001",
  inputTokens: 8,
  outputTokens: 377,
  cacheReadTokens: 11_333,
  cacheWriteTokens: 927,
} as const;

/**
 * How much of the answer's cache write was for one hour. Only the Model Broker
 * reads the split, so it sits apart from the counts both readers agree on.
 */
export const ANTHROPIC_ANSWER_CACHE_WRITE_1H_TOKENS = 327;

/** The stream cut into pieces of `size` characters, so a reader meets counters split across chunks. */
export function answerStreamChunks(size: number): readonly string[] {
  const chunks: string[] = [];
  for (let at = 0; at < ANTHROPIC_ANSWER_STREAM.length; at += size) {
    chunks.push(ANTHROPIC_ANSWER_STREAM.slice(at, at + size));
  }
  return chunks;
}
