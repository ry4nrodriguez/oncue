import { defineFamily } from "../define";
import {
  agentId,
  array,
  artifactRef,
  bodyText,
  boundedList,
  counter,
  exactOptional,
  literal,
  maxLength,
  messageId,
  nullable,
  picklist,
  pipe,
  shortText,
  streamChunk,
  strictObject,
  summaryText,
  timestamp,
  tokenCounts,
  tokenUsage,
  toolCallId,
  untrustedText,
  variant,
} from "../schema";

export const messageRole = picklist(["assistant", "system"]);

export const codeLanguage = picklist([
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "json",
  "python",
  "go",
  "rust",
  "bash",
  "shell",
  "sql",
  "yaml",
  "toml",
  "html",
  "css",
  "markdown",
  "diff",
  "text",
]);

// Record 04: raw hidden reasoning is never carried. `reasoning_summary` is the
// concise user-facing summary the runtime may provide. Tool state lives in the
// tools family, so a message only references a tool call by id.
export const messagePart = variant("type", [
  strictObject({ type: literal("text"), text: bodyText }),
  strictObject({
    type: literal("reasoning_summary"),
    text: summaryText,
    durationMs: exactOptional(counter),
  }),
  strictObject({ type: literal("tool_ref"), toolCallId }),
  strictObject({ type: literal("source_url"), url: shortText, title: untrustedText }),
  strictObject({
    type: literal("source_document"),
    path: shortText,
    title: shortText,
    excerpt: exactOptional(summaryText),
  }),
  strictObject({ type: literal("artifact_ref"), artifact: artifactRef }),
  strictObject({
    type: literal("code"),
    code: bodyText,
    language: codeLanguage,
    path: exactOptional(shortText),
  }),
  strictObject({ type: literal("step_start"), label: exactOptional(shortText) }),
]);

// Record 12, "Progress communication" boundaries.
export const progressPhase = picklist([
  "investigating",
  "root_cause_identified",
  "implementing",
  "approach_changed",
  "verifying",
  "needs_user",
  "finishing",
]);

// A subagent's message carries its `agentId` (record 12); absent is the
// primary agent's, which every older stored event is.
const byAgent = exactOptional(agentId);

/** The most models one session's usage ledger keeps a row for. */
export const MAX_USAGE_MODELS = 16;

// One model's totals in the session's usage ledger: what the Model Broker read
// from the provider's own counters on every call it forwarded for the session.
// `provider` and `modelId` are the ones the calls were authorized for. The
// token kinds do not overlap: `tokens.cacheWriteTokens` is the cache write at
// the provider's short-lived rate, and `cacheWrite1hTokens` is the 1-hour
// write, which is priced apart and is not in it. An interrupted call counts
// the input it had reported and none of its output; a long-context call read
// more input than the catalog's prices cover.
const modelUsage = strictObject({
  provider: shortText,
  modelId: shortText,
  calls: counter,
  interruptedCalls: counter,
  longContextCalls: counter,
  tokens: tokenCounts,
  cacheWrite1hTokens: counter,
});

export const MESSAGE_EVENTS = defineFamily("messages", {
  "message.started": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({ messageId, role: messageRole, agentId: byAgent }),
  },
  "message.delta": {
    scope: "run",
    origin: "sandbox",
    durability: "ephemeral",
    payload: strictObject({
      messageId,
      partIndex: counter,
      part: variant("type", [
        strictObject({ type: literal("text"), text: streamChunk }),
        strictObject({ type: literal("reasoning_summary"), text: streamChunk }),
      ]),
      agentId: byAgent,
    }),
  },
  // Carries the full parts array so a client that missed every delta is
  // correct after this one event.
  "message.completed": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      messageId,
      role: messageRole,
      parts: boundedList(messagePart),
      stopReason: picklist(["end_turn", "tool_use", "cancelled", "error", "max_tokens"]),
      usage: nullable(tokenUsage),
      agentId: byAgent,
    }),
  },
  "status.updated": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      stepId: shortText,
      phase: progressPhase,
      label: shortText,
      description: exactOptional(summaryText),
      status: picklist(["active", "complete"]),
    }),
  },
  // The session's model usage so far, as absolute totals, so a reader replaces
  // what it held and a missed event costs nothing. Its own type, minted by the
  // control plane only: the sandbox must not be able to write what the session
  // is said to have cost. `since` is when the ledger began; calls before it
  // are not in the totals.
  "usage.updated": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      since: timestamp,
      models: pipe(array(modelUsage), maxLength(MAX_USAGE_MODELS)),
    }),
  },
  // The session's model spend against its limit, as the control plane
  // estimated it from the usage ledger at list prices; Modal is not counted.
  // `warned` once spend passes the warning, `paused` when it reached the limit
  // and the run was paused, `raised` when the person allowed more. Amounts
  // are in US cents; `limitCents` includes what the person allowed since.
  "spend.limit": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      state: picklist(["warned", "paused", "raised"]),
      spentCents: counter,
      warnCents: counter,
      limitCents: counter,
    }),
  },
});
