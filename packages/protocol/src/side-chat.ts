/**
 * Side chats (record 13, "Side chat"): questions about a session answered by
 * its own model beside the agent, never by it. Nothing here is an event or a
 * command. A side chat lives in the session object's own tables and reaches
 * clients over HTTP and as `side.*` frames, which an older client ignores,
 * because the event log is the agent's record and resume reads it back to the
 * agent. Kept apart from the command and event catalogs so the bridge's
 * bundle, which never uses it, leaves it out.
 */

import {
  array,
  boolean,
  counter,
  exactOptional,
  type InferOutput,
  integer,
  literal,
  maxLength,
  messageId,
  minLength,
  minValue,
  nullable,
  number,
  picklist,
  pipe,
  safeParse,
  strictObject,
  string,
  timestamp,
  variant,
} from "./schema";

/** The design's starting bounds: what one chat may hold, ask, and be told. */
export const SIDE_LIMITS = {
  /** Chats one session keeps; the eleventh is refused until one is deleted. */
  chatsPerSession: 10,
  /** Answers in flight at once in one session; one per chat. */
  answersPerSession: 3,
  /** One question, and the text quoted into it, in characters. */
  questionChars: 8_000,
  quoteChars: 8_000,
  /** What a chat sends the model in all, digest and exchanges, before it asks for a new chat. */
  chatChars: 400_000,
  /** The digest a chat is told first, in characters. */
  digestChars: 96_000,
  /** What a later question is told the session did since, in characters and newest events read. */
  newsChars: 16_000,
  newsEvents: 300,
  /** Events read for a digest, newest first. */
  digestEvents: 1_200,
  /** One answer's output, in tokens, and how long it may run. */
  answerTokens: 8_192,
  answerMs: 180_000,
  /** One answer's text as stored and sent, in characters. */
  answerChars: 64_000,
  /** A chat's title: its first question, cut. */
  titleChars: 60,
} as const;

/** How every side-chat frame starts on the wire, so a client tells one from an event by its first bytes. */
export const SIDE_FRAME_PREFIX = '{"type":"side.';

export const SIDE_MESSAGE_STATES = [
  "answering",
  "done",
  "stopped",
  "failed",
  "interrupted",
] as const;
export type SideMessageState = (typeof SIDE_MESSAGE_STATES)[number];

/**
 * Why an answer did not finish, in OnCue's words, never the provider's: the
 * broker's model failure categories where the provider refused or failed,
 * plus `timeout` and `no_key` for what the object judged itself.
 */
export const SIDE_FAILURES = [
  "temporary_service_failure",
  "rate_limited",
  "usage_limit_reached",
  "authentication_failed",
  "model_unavailable",
  "request_rejected",
  "timeout",
  "no_key",
] as const;
export type SideFailure = (typeof SIDE_FAILURES)[number];

const chatId = pipe(number(), integer(), minValue(1));

const sideUsage = strictObject({ inputTokens: counter, outputTokens: counter });

const sideMessage = strictObject({
  messageId,
  role: picklist(["user", "assistant"]),
  state: picklist(SIDE_MESSAGE_STATES),
  text: pipe(string(), maxLength(SIDE_LIMITS.answerChars)),
  createdAt: timestamp,
  /** Assistant rows: the model that answered, its effort, and what the answer cost. */
  model: exactOptional(
    strictObject({
      provider: pipe(string(), maxLength(32)),
      modelId: pipe(string(), maxLength(128)),
      effort: nullable(pipe(string(), maxLength(32))),
    }),
  ),
  usage: exactOptional(sideUsage),
  failure: exactOptional(picklist(SIDE_FAILURES)),
});

export type SideMessageView = InferOutput<typeof sideMessage>;

const sideChatSummary = strictObject({
  chatId,
  title: pipe(string(), maxLength(SIDE_LIMITS.titleChars)),
  createdAt: timestamp,
  updatedAt: timestamp,
  answering: boolean(),
});

export type SideChatSummary = InferOutput<typeof sideChatSummary>;

const sideFrame = variant("type", [
  /** A message was added or settled; it carries the whole message. */
  strictObject({ type: literal("side.message"), chatId, message: sideMessage }),
  /** New answer text at a character offset; a client whose text does not end there reads the chat again. */
  strictObject({
    type: literal("side.delta"),
    chatId,
    messageId,
    offset: counter,
    text: pipe(string(), minLength(1), maxLength(SIDE_LIMITS.answerChars)),
  }),
  /** A chat was started or deleted. */
  strictObject({
    type: literal("side.chat"),
    chatId,
    change: picklist(["started", "deleted"]),
    chat: exactOptional(sideChatSummary),
  }),
]);

export type SideFrame = InferOutput<typeof sideFrame>;

/** The frame's JSON, with `type` first so `SIDE_FRAME_PREFIX` matches it. */
export function buildSideFrame(frame: SideFrame): string {
  const { type, ...rest } = frame;
  return JSON.stringify({ type, ...rest });
}

/** A side frame from the untrusted socket, or null for anything else or anything malformed. */
export function parseSideFrame(raw: string): SideFrame | null {
  if (!raw.startsWith(SIDE_FRAME_PREFIX)) {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = safeParse(sideFrame, data);
  return parsed.success ? parsed.output : null;
}

const sideQuestion = strictObject({
  messageId,
  text: pipe(string(), maxLength(SIDE_LIMITS.questionChars)),
  quote: exactOptional(pipe(string(), maxLength(SIDE_LIMITS.quoteChars))),
});

export type SideQuestion = InferOutput<typeof sideQuestion>;

/** A question's body from the browser or phone, or null when it is not one; blank words are no question. */
export function parseSideQuestion(raw: unknown): SideQuestion | null {
  const parsed = safeParse(sideQuestion, raw);
  if (!parsed.success || parsed.output.text.trim() === "") {
    return null;
  }
  return parsed.output;
}

/**
 * Why the object would not take a question, answered as `409 { error }`.
 * `busy`: this chat is answering, or the session has three answers out.
 * `too_many_chats`: ten chats are kept. `chat_full`: this chat has been told
 * all it may be; start another. `no_key`: the session's model connection is
 * not active. `model_not_allowed`: the deployment does not allow the model.
 * `no_model`: no run has named a model yet. `archived`: the session takes no
 * new work; its chats stay readable. `spend_limit`: the session has spent its
 * model-spending limit (record 06), which a side answer would add to.
 */
export const SIDE_REFUSALS = [
  "busy",
  "too_many_chats",
  "chat_full",
  "no_key",
  "model_not_allowed",
  "no_model",
  "archived",
  "spend_limit",
] as const;
export type SideRefusal = (typeof SIDE_REFUSALS)[number];

const sideChatList = strictObject({
  chats: pipe(array(sideChatSummary), maxLength(SIDE_LIMITS.chatsPerSession)),
});

export type SideChatList = InferOutput<typeof sideChatList>;

/** `GET /api/sessions/:id/side-chats`'s body, or null when it is not one. */
export function parseSideChatList(raw: unknown): SideChatList | null {
  const parsed = safeParse(sideChatList, raw);
  return parsed.success ? parsed.output : null;
}

/** The most messages one chat can hold: a question and an answer each, within its characters. */
export const SIDE_MESSAGES_PER_CHAT = 400;

const sideChatDetail = strictObject({
  chat: sideChatSummary,
  messages: pipe(array(sideMessage), maxLength(SIDE_MESSAGES_PER_CHAT)),
});

export type SideChatDetail = InferOutput<typeof sideChatDetail>;

/** `GET /api/sessions/:id/side-chats/:chat`'s body, or null when it is not one. */
export function parseSideChatDetail(raw: unknown): SideChatDetail | null {
  const parsed = safeParse(sideChatDetail, raw);
  return parsed.success ? parsed.output : null;
}

const sideAsked = strictObject({
  chatId,
  questionId: messageId,
  answerId: messageId,
});

export type SideAsked = InferOutput<typeof sideAsked>;

/** A question's `202` body: the chat it went to, and both message ids. */
export function parseSideAsked(raw: unknown): SideAsked | null {
  const parsed = safeParse(sideAsked, raw);
  return parsed.success ? parsed.output : null;
}
