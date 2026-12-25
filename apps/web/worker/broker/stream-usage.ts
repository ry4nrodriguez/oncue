/**
 * The provider's own token counts for one model answer, read as its bytes
 * pass through the broker, so the broker's figures are the provider's and the
 * bridge's can be held to them (record 18).
 *
 * The bytes are passed on unchanged and in the order they arrive. The counts
 * are read by the shared reader in `@oncue/models/usage-reader`, which knows
 * where each wire shape states them and keeps nothing else: never text, never
 * a header, never anything the model wrote.
 */

import {
  type AnswerCounts,
  answerCountsOf,
  createUsageReader,
  type UsageRules,
} from "@oncue/models/usage-reader";

/**
 * Each counter's figure for the answer, in its provider's own meaning;
 * `usage-ledger.ts` makes them disjoint. A counter the answer never named is
 * absent. `cacheWrite1hTokens` is the part of `cacheWriteTokens` written for
 * one hour, which Anthropic prices apart; `reasoningTokens` is OpenAI's, which
 * it counts inside `outputTokens`.
 */
export type StreamUsage = AnswerCounts;

/**
 * How an answer's bytes stopped: `complete` once the provider's last byte has
 * passed, `cancelled` when the reader gave up or the provider's connection
 * failed first, so the counters hold only what had passed by then.
 */
export type StreamEnd = "complete" | "cancelled";

/** The counts in one whole answer body. */
export function usageOfBody(body: string, rules: UsageRules): StreamUsage {
  const reader = createUsageReader(rules);
  reader.push(body);
  return answerCountsOf(reader.end());
}

/**
 * Returns `body` with the same bytes, calling `onEnd` exactly once: with
 * `complete` after the last chunk has passed, or with `cancelled` and what
 * had been read when the reader cancels or the provider's stream fails.
 *
 * The source is read by hand, not piped through a transform, because a
 * transform's flush never runs for a cancelled stream, and a call cut off
 * partway has still been sent its input.
 */
export function readUsage(
  body: ReadableStream<Uint8Array>,
  rules: UsageRules,
  onEnd: (usage: StreamUsage, ended: StreamEnd) => void,
): ReadableStream<Uint8Array> {
  const source = body.getReader();
  const decoder = new TextDecoder();
  const reader = createUsageReader(rules);
  let reported = false;
  const end = (ended: StreamEnd): void => {
    if (!reported) {
      reported = true;
      onEnd(answerCountsOf(reader.end()), ended);
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await source.read();
      } catch (error) {
        end("cancelled");
        controller.error(error);
        return;
      }
      if (next.done) {
        reader.push(decoder.decode());
        end("complete");
        controller.close();
        return;
      }
      controller.enqueue(next.value);
      reader.push(decoder.decode(next.value, { stream: true }));
    },
    async cancel(reason) {
      end("cancelled");
      await source.cancel(reason);
    },
  });
}
