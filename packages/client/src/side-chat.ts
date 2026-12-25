import {
  parseSideAsked,
  parseSideChatDetail,
  parseSideChatList,
  SIDE_REFUSALS,
  type SideAsked,
  type SideChatDetail,
  type SideChatList,
  type SideChatSummary,
  type SideFailure,
  type SideFrame,
  type SideMessageView,
  type SideRefusal,
} from "@oncue/protocol";
import { displayModelName } from "./model-name";

// Side chats (record 13, "Side chat"): questions about a session answered by
// its model from what the session recorded, outside the agent's run. Pure
// parts only; each app makes the calls with its own transport.

/** The session's chats: `GET` lists them, `POST` asks a first question. */
export function sideChatsPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/side-chats`;
}

/** One chat: `GET` reads it, `DELETE` removes it. */
export function sideChatPath(sessionId: string, chatId: number): string {
  return `${sideChatsPath(sessionId)}/${chatId}`;
}

/** Where a question goes: a new chat when `chatId` is null. */
export function sideAskPath(sessionId: string, chatId: number | null): string {
  return chatId === null ? sideChatsPath(sessionId) : `${sideChatPath(sessionId, chatId)}/messages`;
}

export function sideStopPath(sessionId: string, chatId: number): string {
  return `${sideChatPath(sessionId, chatId)}/stop`;
}

/** What a side-chat call came to. A 404 means the chat or the session is gone. */
export type SideCallResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "refused"; readonly reason: SideRefusal }
  | { readonly kind: "not_found" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

const DENIED = { kind: "denied" } as const;
const UNREACHABLE = { kind: "unreachable" } as const;
const NOT_FOUND = { kind: "not_found" } as const;

function isRefusal(value: unknown): value is SideRefusal {
  return typeof value === "string" && (SIDE_REFUSALS as readonly string[]).includes(value);
}

/** The answers every side-chat route shares, or null when `status` is the route's own success. */
function commonAnswer(status: number, body: unknown): SideCallResult<never> | null {
  if (status === 401 || status === 403) {
    return DENIED;
  }
  if (status === 404) {
    return NOT_FOUND;
  }
  if (status === 409) {
    const reason =
      typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
    return isRefusal(reason) ? { kind: "refused", reason } : UNREACHABLE;
  }
  return null;
}

function viaParse<T>(
  status: number,
  body: unknown,
  success: number,
  parse: (raw: unknown) => T | null,
): SideCallResult<T> {
  const common = commonAnswer(status, body);
  if (common !== null) {
    return common;
  }
  if (status !== success) {
    return UNREACHABLE;
  }
  const value = parse(body);
  return value === null ? UNREACHABLE : { kind: "ok", value };
}

/** Pure. `GET .../side-chats`; never throws. */
export function parseSideListResponse(status: number, body: unknown): SideCallResult<SideChatList> {
  return viaParse(status, body, 200, parseSideChatList);
}

/** Pure. `GET .../side-chats/:chat`; never throws. */
export function parseSideDetailResponse(
  status: number,
  body: unknown,
): SideCallResult<SideChatDetail> {
  return viaParse(status, body, 200, parseSideChatDetail);
}

/** Pure. A question's answer, `202` with both ids; never throws. */
export function parseSideAskResponse(status: number, body: unknown): SideCallResult<SideAsked> {
  return viaParse(status, body, 202, parseSideAsked);
}

/** Pure. A stop or a delete, `200 {}`; never throws. */
export function parseSideDoneResponse(status: number, body: unknown): SideCallResult<null> {
  return commonAnswer(status, body) ?? (status === 200 ? { kind: "ok", value: null } : UNREACHABLE);
}

export const SIDE_REFUSAL_COPY: Readonly<Record<SideRefusal, string>> = {
  busy: "An answer is still being written. Wait for it, or stop it.",
  too_many_chats: "This session keeps ten side chats. Delete one to start another.",
  chat_full: "This chat has been told all it can hold. Start a new one.",
  no_key: "The session's model connection has no working key. Check it in Settings.",
  model_not_allowed: "This deployment does not allow the session's model.",
  no_model: "The session has not run a model yet, so nothing can answer.",
  archived: "This session is archived. Its side chats can be read but not continued.",
  spend_limit:
    "This session has reached its spending limit. Allow more on the session's card to ask again.",
};

/** What the person is told when a call did not do what they asked; null when it did. */
export function sideCallFailureCopy(result: SideCallResult<unknown>): string | null {
  switch (result.kind) {
    case "ok":
      return null;
    case "refused":
      return SIDE_REFUSAL_COPY[result.reason];
    case "not_found":
      return "That side chat is gone.";
    case "denied":
      return "You no longer have access to this session.";
    case "unreachable":
      return "OnCue could not be reached. Try again.";
  }
}

const FAILURE_COPY: Readonly<Record<SideFailure, string>> = {
  temporary_service_failure: "The model's service failed. Ask again.",
  rate_limited: "The model's service is limiting requests. Ask again in a moment.",
  usage_limit_reached: "The model connection has reached its usage limit.",
  authentication_failed: "The model connection's key was refused. Check it in Settings.",
  model_unavailable: "The session's model is not available now.",
  request_rejected: "The model's service would not take this question.",
  timeout: "The answer took too long and was cut off.",
  no_key: "The session's model connection has no working key.",
};

/** Why an answer ended early, in OnCue's words; null for one that finished or is still coming. */
export function sideAnswerNote(message: SideMessageView): string | null {
  switch (message.state) {
    case "failed":
      return message.failure === undefined ? "The answer failed." : FAILURE_COPY[message.failure];
    case "stopped":
      return "Stopped.";
    case "interrupted":
      return "The answer was cut off when OnCue restarted. Ask again.";
    default:
      return null;
  }
}

/** Tokens as a person reads them: "850 tokens", "26k tokens", "1.2M tokens". */
function tokenWords(count: number): string {
  if (count < 1_000) {
    return `${count} tokens`;
  }
  if (count < 1_000_000) {
    return `${Math.round(count / 1_000)}k tokens`;
  }
  return `${(count / 1_000_000).toFixed(1)}M tokens`;
}

/** An answer's footer: the model, its effort, and what it cost, as far as each is known. */
export function sideAnswerFooter(message: SideMessageView): string | null {
  if (message.model === undefined) {
    return null;
  }
  const parts = [displayModelName(message.model.modelId)];
  if (message.model.effort !== null) {
    parts.push(message.model.effort);
  }
  if (message.usage !== undefined) {
    parts.push(tokenWords(message.usage.inputTokens + message.usage.outputTokens));
  }
  return parts.join(" · ");
}

/** The line every side chat shows, so nobody mistakes it for a message to the agent. */
export const SIDE_NOTICE = "The agent does not see this.";

export const SIDE_SUGGESTIONS = [
  "What is it doing now?",
  "Summarize the changes so far",
  "Draft my next message",
] as const;

/**
 * "Use in message": the text added to the end of the composer's draft, never
 * in place of it, with a blank line between.
 */
export function appendToDraft(draft: string, text: string): string {
  const added = text.trim();
  if (added === "") {
    return draft;
  }
  const kept = draft.trimEnd();
  return kept === "" ? added : `${kept}\n\n${added}`;
}

/**
 * What a client knows of a session's side chats: the list, the one chat it has
 * open, and whether that chat must be read again because a frame showed text
 * this client never had.
 */
export type SideChatState = {
  /** Null until the list is first read. */
  readonly chats: readonly SideChatSummary[] | null;
  readonly open: SideChatDetail | null;
  readonly stale: boolean;
};

export const EMPTY_SIDE_CHATS: SideChatState = { chats: null, open: null, stale: false };

function withSummary(
  chats: readonly SideChatSummary[] | null,
  chatId: number,
  change: (chat: SideChatSummary) => SideChatSummary,
): readonly SideChatSummary[] | null {
  return chats?.map((chat) => (chat.chatId === chatId ? change(chat) : chat)) ?? null;
}

function withMessage(
  messages: readonly SideMessageView[],
  message: SideMessageView,
): SideMessageView[] {
  const at = messages.findIndex((held) => held.messageId === message.messageId);
  if (at === -1) {
    return [...messages, message];
  }
  return messages.map((held, index) => (index === at ? message : held));
}

/** Pure. One frame applied to what this client knows; frames for other chats change only the list. */
export function applySideFrame(state: SideChatState, frame: SideFrame): SideChatState {
  switch (frame.type) {
    case "side.chat": {
      if (frame.change === "deleted") {
        return {
          ...state,
          chats: state.chats?.filter((chat) => chat.chatId !== frame.chatId) ?? null,
          open: state.open?.chat.chatId === frame.chatId ? null : state.open,
        };
      }
      const started = frame.chat;
      if (
        started === undefined ||
        state.chats === null ||
        state.chats.some((chat) => chat.chatId === frame.chatId)
      ) {
        return state;
      }
      return {
        ...state,
        chats: [...state.chats, started].sort((a, b) => a.chatId - b.chatId),
      };
    }
    case "side.message": {
      const answering = frame.message.role === "assistant" && frame.message.state === "answering";
      const chats =
        frame.message.role === "assistant"
          ? withSummary(state.chats, frame.chatId, (chat) => ({
              ...chat,
              answering,
              updatedAt:
                frame.message.createdAt > chat.updatedAt ? frame.message.createdAt : chat.updatedAt,
            }))
          : state.chats;
      if (state.open?.chat.chatId !== frame.chatId) {
        return { ...state, chats };
      }
      const open = state.open;
      return {
        ...state,
        chats,
        open: {
          chat: frame.message.role === "assistant" ? { ...open.chat, answering } : open.chat,
          messages: withMessage(open.messages, frame.message),
        },
      };
    }
    case "side.delta": {
      if (state.open?.chat.chatId !== frame.chatId) {
        return state;
      }
      const open = state.open;
      const message = open.messages.find((held) => held.messageId === frame.messageId);
      if (message === undefined || message.state !== "answering") {
        // A delta for an answer this client has not seen start: read the chat again.
        return message === undefined ? { ...state, stale: true } : state;
      }
      if (message.text.length >= frame.offset + frame.text.length) {
        return state;
      }
      if (message.text.length !== frame.offset) {
        return { ...state, stale: true };
      }
      return {
        ...state,
        open: {
          chat: open.chat,
          messages: withMessage(open.messages, { ...message, text: message.text + frame.text }),
        },
      };
    }
  }
}

/** Pure. A chat read afresh: it replaces what was open and its summary in the list. */
export function withChatRead(state: SideChatState, detail: SideChatDetail): SideChatState {
  const known = state.chats?.some((chat) => chat.chatId === detail.chat.chatId) === true;
  return {
    chats:
      state.chats === null
        ? null
        : known
          ? withSummary(state.chats, detail.chat.chatId, () => detail.chat)
          : [...state.chats, detail.chat].sort((a, b) => a.chatId - b.chatId),
    open: detail,
    stale: false,
  };
}
