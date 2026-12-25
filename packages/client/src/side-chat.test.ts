import {
  SIDE_FAILURES,
  SIDE_REFUSALS,
  type SideChatDetail,
  type SideChatSummary,
  type SideMessageView,
} from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  appendToDraft,
  applySideFrame,
  EMPTY_SIDE_CHATS,
  parseSideAskResponse,
  parseSideDetailResponse,
  parseSideDoneResponse,
  parseSideListResponse,
  SIDE_REFUSAL_COPY,
  type SideChatState,
  sideAnswerFooter,
  sideAnswerNote,
  sideAskPath,
  sideCallFailureCopy,
  sideChatPath,
  sideChatsPath,
  sideStopPath,
  withChatRead,
} from "./side-chat";

const AT = "2026-12-03T00:00:00.000Z";
const LATER = "2026-12-03T00:01:00.000Z";

function summary(chatId: number, answering = false): SideChatSummary {
  return { chatId, title: `Chat ${chatId}`, createdAt: AT, updatedAt: AT, answering };
}

function message(
  messageId: string,
  role: "user" | "assistant",
  state: SideMessageView["state"] = "done",
  text = "words",
): SideMessageView {
  return { messageId, role, state, text, createdAt: AT } as SideMessageView;
}

function detail(chatId: number, messages: SideMessageView[], answering = false): SideChatDetail {
  return { chat: summary(chatId, answering), messages };
}

describe("side-chat paths", () => {
  it("names each route, with the session id encoded", () => {
    expect(sideChatsPath("s 1")).toBe("/api/sessions/s%201/side-chats");
    expect(sideChatPath("s1", 3)).toBe("/api/sessions/s1/side-chats/3");
    expect(sideAskPath("s1", null)).toBe("/api/sessions/s1/side-chats");
    expect(sideAskPath("s1", 3)).toBe("/api/sessions/s1/side-chats/3/messages");
    expect(sideStopPath("s1", 3)).toBe("/api/sessions/s1/side-chats/3/stop");
  });
});

describe("reading the routes' answers", () => {
  const list = { chats: [summary(1)] };

  it("reads each success, and anything malformed as unreachable", () => {
    expect(parseSideListResponse(200, list)).toEqual({ kind: "ok", value: list });
    expect(parseSideListResponse(200, { chats: "no" })).toEqual({ kind: "unreachable" });
    const chat = detail(1, [message("q_1", "user")]);
    expect(parseSideDetailResponse(200, chat)).toEqual({ kind: "ok", value: chat });
    const asked = { chatId: 1, questionId: "q_1", answerId: "side_1" };
    expect(parseSideAskResponse(202, asked)).toEqual({ kind: "ok", value: asked });
    expect(parseSideAskResponse(200, asked)).toEqual({ kind: "unreachable" });
    expect(parseSideDoneResponse(200, {})).toEqual({ kind: "ok", value: null });
    expect(parseSideDoneResponse(502, null)).toEqual({ kind: "unreachable" });
  });

  it("reads the answers every route shares", () => {
    for (const parse of [
      parseSideListResponse,
      parseSideDetailResponse,
      parseSideAskResponse,
      parseSideDoneResponse,
    ]) {
      expect(parse(401, null)).toEqual({ kind: "denied" });
      expect(parse(403, null)).toEqual({ kind: "denied" });
      expect(parse(404, { error: "not_found" })).toEqual({ kind: "not_found" });
      expect(parse(409, { error: "busy" })).toEqual({ kind: "refused", reason: "busy" });
      expect(parse(409, { error: "something new" })).toEqual({ kind: "unreachable" });
      expect(parse(409, null)).toEqual({ kind: "unreachable" });
      expect(parse(500, null)).toEqual({ kind: "unreachable" });
    }
  });
});

describe("what the person is told", () => {
  it("has words for every refusal and every failed call, and none for success", () => {
    for (const reason of SIDE_REFUSALS) {
      expect(sideCallFailureCopy({ kind: "refused", reason })).toBe(SIDE_REFUSAL_COPY[reason]);
    }
    expect(sideCallFailureCopy({ kind: "ok", value: null })).toBeNull();
    expect(sideCallFailureCopy({ kind: "not_found" })).toMatch(/gone/);
    expect(sideCallFailureCopy({ kind: "denied" })).toMatch(/access/);
    expect(sideCallFailureCopy({ kind: "unreachable" })).toMatch(/could not be reached/);
  });

  it("says why an answer ended early, and nothing for one that did not", () => {
    for (const failure of SIDE_FAILURES) {
      const note = sideAnswerNote({ ...message("a", "assistant", "failed"), failure });
      expect(note).not.toBeNull();
    }
    expect(sideAnswerNote(message("a", "assistant", "failed"))).toBe("The answer failed.");
    expect(sideAnswerNote(message("a", "assistant", "stopped"))).toBe("Stopped.");
    expect(sideAnswerNote(message("a", "assistant", "interrupted"))).toMatch(/restarted/);
    expect(sideAnswerNote(message("a", "assistant", "done"))).toBeNull();
    expect(sideAnswerNote(message("a", "assistant", "answering"))).toBeNull();
  });

  it("gives an answer's model, effort, and tokens as far as each is known", () => {
    const model = { provider: "anthropic", modelId: "claude-sonnet-4-5", effort: null };
    expect(sideAnswerFooter(message("a", "assistant"))).toBeNull();
    expect(sideAnswerFooter({ ...message("a", "assistant"), model })).toBe("Sonnet 4.5");
    const withEffort = { ...model, effort: "low" };
    const footer = (tokens: number) =>
      sideAnswerFooter({
        ...message("a", "assistant"),
        model: withEffort,
        usage: { inputTokens: tokens, outputTokens: 0 },
      });
    expect(footer(850)).toBe("Sonnet 4.5 · low · 850 tokens");
    expect(footer(25_600)).toBe("Sonnet 4.5 · low · 26k tokens");
    expect(footer(1_234_567)).toBe("Sonnet 4.5 · low · 1.2M tokens");
  });
});

describe("appendToDraft", () => {
  it("adds to the end of the draft with a blank line, never in its place", () => {
    expect(appendToDraft("", "  the answer ")).toBe("the answer");
    expect(appendToDraft("my words\n", "the answer")).toBe("my words\n\nthe answer");
    expect(appendToDraft("my words", "   ")).toBe("my words");
  });
});

describe("applySideFrame", () => {
  const listed: SideChatState = { chats: [summary(1)], open: null, stale: false };

  it("adds a started chat once, in order, and only to a list it has", () => {
    const started = applySideFrame(listed, {
      type: "side.chat",
      chatId: 2,
      change: "started",
      chat: summary(2, true),
    });
    expect(started.chats?.map((chat) => chat.chatId)).toEqual([1, 2]);
    const again = applySideFrame(started, {
      type: "side.chat",
      chatId: 2,
      change: "started",
      chat: summary(2),
    });
    expect(again).toBe(started);
    expect(
      applySideFrame(EMPTY_SIDE_CHATS, {
        type: "side.chat",
        chatId: 2,
        change: "started",
        chat: summary(2),
      }),
    ).toBe(EMPTY_SIDE_CHATS);
    expect(applySideFrame(listed, { type: "side.chat", chatId: 2, change: "started" })).toBe(
      listed,
    );
  });

  it("drops a deleted chat from the list, and closes it when it was open", () => {
    const open: SideChatState = {
      chats: [summary(1), summary(2)],
      open: detail(2, []),
      stale: false,
    };
    expect(applySideFrame(open, { type: "side.chat", chatId: 2, change: "deleted" })).toEqual({
      chats: [summary(1)],
      open: null,
      stale: false,
    });
    expect(applySideFrame(open, { type: "side.chat", chatId: 1, change: "deleted" })).toEqual({
      chats: [summary(2)],
      open: detail(2, []),
      stale: false,
    });
    expect(
      applySideFrame(EMPTY_SIDE_CHATS, { type: "side.chat", chatId: 1, change: "deleted" }),
    ).toEqual(EMPTY_SIDE_CHATS);
  });

  it("marks a chat answering while its answer is written, in the list and when open", () => {
    const answer = { ...message("side_1", "assistant", "answering", ""), createdAt: LATER };
    expect(
      applySideFrame(EMPTY_SIDE_CHATS, { type: "side.message", chatId: 1, message: answer }).chats,
    ).toBeNull();
    const two: SideChatState = { chats: [summary(1), summary(2)], open: null, stale: false };
    expect(
      applySideFrame(two, { type: "side.message", chatId: 1, message: answer }).chats?.[1],
    ).toBe(two.chats?.[1]);
    const closed = applySideFrame(listed, { type: "side.message", chatId: 1, message: answer });
    expect(closed.chats?.[0]).toMatchObject({ answering: true, updatedAt: LATER });
    expect(closed.open).toBeNull();

    const opened: SideChatState = { ...listed, open: detail(1, [message("q_1", "user")]) };
    const asked = applySideFrame(opened, { type: "side.message", chatId: 1, message: answer });
    expect(asked.open?.chat.answering).toBe(true);
    expect(asked.open?.messages.map((held) => held.messageId)).toEqual(["q_1", "side_1"]);

    const settled = applySideFrame(asked, {
      type: "side.message",
      chatId: 1,
      message: { ...answer, state: "done", text: "All of it", createdAt: AT },
    });
    expect(settled.open?.chat.answering).toBe(false);
    expect(settled.open?.messages[1]).toMatchObject({ state: "done", text: "All of it" });
    expect(settled.chats?.[0]).toMatchObject({ answering: false, updatedAt: LATER });
  });

  it("adds a question without touching the chat's answering mark", () => {
    const opened: SideChatState = { ...listed, open: detail(1, [], true) };
    const next = applySideFrame(opened, {
      type: "side.message",
      chatId: 1,
      message: message("q_2", "user"),
    });
    expect(next.chats).toBe(listed.chats);
    expect(next.open?.chat.answering).toBe(true);
    expect(next.open?.messages).toHaveLength(1);
  });

  describe("text arriving", () => {
    const writing: SideChatState = {
      chats: [summary(1, true)],
      open: detail(
        1,
        [message("q_1", "user"), message("side_1", "assistant", "answering", "Hel")],
        true,
      ),
      stale: false,
    };
    const delta = (offset: number, text: string, messageId = "side_1", chatId = 1) =>
      ({
        type: "side.delta",
        chatId,
        messageId: messageId as SideMessageView["messageId"],
        offset,
        text,
      }) as const;

    it("is added where the answer ends", () => {
      expect(applySideFrame(writing, delta(3, "lo")).open?.messages[1]?.text).toBe("Hello");
    });

    it("is ignored when this client already has it, or for a chat not open", () => {
      expect(applySideFrame(writing, delta(0, "Hel"))).toBe(writing);
      expect(applySideFrame(writing, delta(0, "x", "side_9", 2))).toBe(writing);
    });

    it("makes the chat stale when text is missing or the answer was never seen", () => {
      expect(applySideFrame(writing, delta(5, "!")).stale).toBe(true);
      expect(applySideFrame(writing, delta(0, "Hi", "side_9")).stale).toBe(true);
    });

    it("is ignored for an answer that has settled", () => {
      const settled: SideChatState = {
        ...writing,
        open: detail(1, [message("side_1", "assistant", "done", "Hello")]),
      };
      expect(applySideFrame(settled, delta(5, "!"))).toBe(settled);
    });
  });
});

describe("withChatRead", () => {
  it("replaces the open chat and its summary, and adds one the list lacks", () => {
    const state: SideChatState = { chats: [summary(1)], open: null, stale: true };
    const read = detail(1, [message("q_1", "user")], true);
    expect(withChatRead(state, read)).toEqual({ chats: [read.chat], open: read, stale: false });
    const other = detail(2, []);
    expect(withChatRead(state, other).chats?.map((chat) => chat.chatId)).toEqual([1, 2]);
    expect(withChatRead(EMPTY_SIDE_CHATS, other)).toEqual({
      chats: null,
      open: other,
      stale: false,
    });
  });
});
