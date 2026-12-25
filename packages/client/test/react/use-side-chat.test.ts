// @vitest-environment jsdom
/**
 * The side-chat hook against a scripted transport and side channel: what it
 * reads and when, how it follows frames, and what it keeps when a call fails.
 */
import type {
  SideAsked,
  SideChatDetail,
  SideChatList,
  SideChatSummary,
  SideFrame,
  SideMessageView,
  SideQuestion,
} from "@oncue/protocol";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SideCallResult, SideChannel } from "../../src";
import { type SideChatTransport, useSideChat } from "../../src/react";

afterEach(cleanup);

const AT = "2026-12-03T00:00:00.000Z";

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

function asked(chatId: number): SideAsked {
  return { chatId, questionId: "q_1", answerId: "side_1" } as unknown as SideAsked;
}

class FakeSide {
  listeners = new Set<(frame: SideFrame) => void>();
  channel(epoch: number): SideChannel {
    return {
      epoch,
      subscribe: (listener) => {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
    };
  }
  send(frame: unknown) {
    act(() => {
      for (const listener of this.listeners) {
        listener(frame as SideFrame);
      }
    });
  }
}

type Call =
  | { readonly op: "list" }
  | { readonly op: "read"; readonly chatId: number }
  | { readonly op: "ask"; readonly chatId: number | null; readonly question: SideQuestion }
  | { readonly op: "stop"; readonly chatId: number }
  | { readonly op: "remove"; readonly chatId: number };

/** A transport that answers from what the test set, and records every call. */
class FakeTransport implements SideChatTransport {
  calls: Call[] = [];
  chats: SideChatSummary[] = [];
  details = new Map<number, SideChatDetail>();
  listAnswer: SideCallResult<SideChatList> | null = null;
  readAnswer: SideCallResult<SideChatDetail> | null = null;
  askAnswers: Array<SideCallResult<SideAsked>> = [];
  doneAnswer: SideCallResult<null> = { kind: "ok", value: null };

  list = async () => {
    this.calls.push({ op: "list" });
    return this.listAnswer ?? { kind: "ok" as const, value: { chats: this.chats } };
  };
  read = async (chatId: number) => {
    this.calls.push({ op: "read", chatId });
    if (this.readAnswer !== null) {
      return this.readAnswer;
    }
    const found = this.details.get(chatId);
    return found === undefined
      ? { kind: "not_found" as const }
      : { kind: "ok" as const, value: found };
  };
  /** Runs while a question is out, as a person acting meanwhile would. */
  meanwhile: (() => void) | null = null;
  ask = async (chatId: number | null, question: SideQuestion) => {
    this.calls.push({ op: "ask", chatId, question });
    this.meanwhile?.();
    return this.askAnswers.shift() ?? { kind: "unreachable" as const };
  };
  stop = async (chatId: number) => {
    this.calls.push({ op: "stop", chatId });
    return this.doneAnswer;
  };
  remove = async (chatId: number) => {
    this.calls.push({ op: "remove", chatId });
    return this.doneAnswer;
  };

  ops(): string[] {
    return this.calls.map((call) => ("chatId" in call ? `${call.op}:${call.chatId}` : call.op));
  }
}

function harness(
  initialChatId: number | null = null,
  setup: (transport: FakeTransport) => void = () => undefined,
) {
  const side = new FakeSide();
  const transport = new FakeTransport();
  setup(transport);
  let ids = 0;
  const newId = () => {
    ids += 1;
    return `q_${ids}`;
  };
  const hook = renderHook(
    ({ epoch }: { epoch: number }) =>
      useSideChat(side.channel(epoch), transport, newId, initialChatId),
    { initialProps: { epoch: 0 } },
  );
  return { side, transport, hook };
}

describe("useSideChat", () => {
  it("reads the list on mount and again on each new socket, with the open chat", async () => {
    const { transport, hook } = harness(null, (t) => {
      t.chats = [summary(1)];
    });
    await waitFor(() => expect(hook.result.current.state.chats).toEqual([summary(1)]));
    transport.details.set(1, { chat: summary(1), messages: [message("q_9", "user")] });
    act(() => hook.result.current.open(1));
    await waitFor(() => expect(hook.result.current.state.open?.chat.chatId).toBe(1));
    transport.calls = [];
    hook.rerender({ epoch: 1 });
    await waitFor(() => expect(transport.ops()).toEqual(["list", "read:1"]));
  });

  it("says why the list could not be read", async () => {
    const side = new FakeSide();
    const transport = new FakeTransport();
    transport.listAnswer = { kind: "denied" };
    const hook = renderHook(() => useSideChat(side.channel(0), transport, () => "q"));
    await waitFor(() => expect(hook.result.current.error).toMatch(/access/));
    expect(hook.result.current.state.chats).toBeNull();
  });

  it("opens the chat it was given, and follows its frames", async () => {
    const { side, hook } = harness(1, (t) => {
      t.details.set(1, {
        chat: summary(1, true),
        messages: [message("q_1", "user"), message("side_1", "assistant", "answering", "Hel")],
      });
      t.chats = [summary(1, true)];
    });
    await waitFor(() => expect(hook.result.current.state.open?.messages).toHaveLength(2));
    side.send({ type: "side.delta", chatId: 1, messageId: "side_1", offset: 3, text: "lo" });
    expect(hook.result.current.state.open?.messages[1]?.text).toBe("Hello");
  });

  it("reads the chat again when a frame shows text it never had", async () => {
    const { side, transport, hook } = harness(1, (t) => {
      t.details.set(1, {
        chat: summary(1, true),
        messages: [message("side_1", "assistant", "answering", "Hel")],
      });
    });
    await waitFor(() => expect(hook.result.current.state.open).not.toBeNull());
    transport.details.set(1, {
      chat: summary(1),
      messages: [message("side_1", "assistant", "done", "Hello there")],
    });
    transport.calls = [];
    side.send({ type: "side.delta", chatId: 1, messageId: "side_1", offset: 9, text: "re" });
    await waitFor(() =>
      expect(hook.result.current.state.open?.messages[0]?.text).toBe("Hello there"),
    );
    expect(transport.ops()).toEqual(["read:1"]);
    expect(hook.result.current.state.stale).toBe(false);
  });

  it("starts a chat with a first question and opens it", async () => {
    const { transport, hook } = harness();
    transport.askAnswers = [{ kind: "ok", value: asked(4) }];
    transport.details.set(4, { chat: summary(4, true), messages: [message("q_1", "user")] });
    let taken = false;
    await act(async () => {
      taken = await hook.result.current.ask("Why?", "  ");
    });
    expect(taken).toBe(true);
    expect(transport.calls.find((call) => call.op === "ask")).toEqual({
      op: "ask",
      chatId: null,
      question: { messageId: "q_1", text: "Why?" },
    });
    expect(hook.result.current.openChatId).toBe(4);
    expect(hook.result.current.state.open?.chat.chatId).toBe(4);
  });

  it("stays on the chat the person moved to while the question was out", async () => {
    const { transport, hook } = harness(null, (t) => {
      t.details.set(1, { chat: summary(1), messages: [] });
      t.details.set(2, { chat: summary(2), messages: [] });
    });
    transport.askAnswers = [{ kind: "ok", value: asked(1) }];
    transport.meanwhile = () => hook.result.current.open(2);
    await act(async () => {
      await hook.result.current.ask("Why?");
    });
    expect(hook.result.current.openChatId).toBe(2);
    await waitFor(() => expect(hook.result.current.state.open?.chat.chatId).toBe(2));
  });

  it("sends a quote with a question that has one", async () => {
    const { transport, hook } = harness();
    transport.askAnswers = [{ kind: "ok", value: asked(1) }];
    await act(async () => {
      await hook.result.current.ask("Why?", "line a");
    });
    expect(transport.calls.find((call) => call.op === "ask")).toMatchObject({
      question: { messageId: "q_1", text: "Why?", quote: "line a" },
    });
  });

  it("keeps a question's id when it could not be sent, and takes a new one once it was", async () => {
    const { transport, hook } = harness();
    let taken = true;
    await act(async () => {
      taken = await hook.result.current.ask("Why?");
    });
    expect(taken).toBe(false);
    expect(hook.result.current.error).toMatch(/could not be reached/);
    transport.askAnswers = [{ kind: "ok", value: asked(1) }];
    await act(async () => {
      await hook.result.current.ask("Why?");
    });
    transport.askAnswers = [{ kind: "refused", reason: "busy" }];
    await act(async () => {
      taken = await hook.result.current.ask("Why?");
    });
    expect(taken).toBe(false);
    expect(hook.result.current.error).toMatch(/still being written/);
    const ids = transport.calls.flatMap((call) =>
      call.op === "ask" ? [call.question.messageId] : [],
    );
    expect(ids).toEqual(["q_1", "q_1", "q_2"]);
  });

  it("stops the open chat's answer, and says why a stop failed", async () => {
    const { transport, hook } = harness();
    await act(async () => {
      await hook.result.current.stop();
    });
    expect(transport.ops()).not.toContain("stop:1");
    transport.details.set(1, { chat: summary(1), messages: [] });
    act(() => hook.result.current.open(1));
    transport.doneAnswer = { kind: "unreachable" };
    await act(async () => {
      await hook.result.current.stop();
    });
    expect(transport.ops()).toContain("stop:1");
    expect(hook.result.current.error).toMatch(/could not be reached/);
    act(() => hook.result.current.dismissError());
    expect(hook.result.current.error).toBeNull();
  });

  it("deletes a chat, closing it when open, and takes one already gone as deleted", async () => {
    const { transport, hook } = harness(null, (t) => {
      t.chats = [summary(1), summary(2)];
      t.details.set(2, { chat: summary(2), messages: [] });
    });
    await waitFor(() => expect(hook.result.current.state.chats).toHaveLength(2));
    act(() => hook.result.current.open(2));
    await waitFor(() => expect(hook.result.current.state.open).not.toBeNull());
    await act(async () => {
      await hook.result.current.remove(2);
    });
    expect(hook.result.current.openChatId).toBeNull();
    expect(hook.result.current.state.chats).toEqual([summary(1)]);

    transport.doneAnswer = { kind: "not_found" };
    await act(async () => {
      await hook.result.current.remove(1);
    });
    expect(hook.result.current.state.chats).toEqual([]);
    expect(hook.result.current.error).toBeNull();

    transport.doneAnswer = { kind: "denied" };
    await act(async () => {
      await hook.result.current.remove(7);
    });
    expect(hook.result.current.error).toMatch(/access/);
  });

  it("closes a chat that is gone, and drops a read for a chat no longer open", async () => {
    const { transport, hook } = harness();
    act(() => hook.result.current.open(5));
    await waitFor(() => expect(hook.result.current.openChatId).toBeNull());
    expect(hook.result.current.error).toMatch(/gone/);

    transport.details.set(1, { chat: summary(1), messages: [message("q_1", "user")] });
    act(() => {
      hook.result.current.open(1);
      hook.result.current.open(null);
    });
    await waitFor(() => expect(transport.ops()).toContain("read:1"));
    expect(hook.result.current.state.open).toBeNull();

    transport.readAnswer = { kind: "unreachable" };
    act(() => hook.result.current.open(1));
    await waitFor(() => expect(hook.result.current.error).toMatch(/could not be reached/));
    expect(hook.result.current.openChatId).toBe(1);
  });

  it("keeps the open chat while it is opened again", async () => {
    const { transport, hook } = harness();
    transport.details.set(1, { chat: summary(1), messages: [message("q_1", "user")] });
    act(() => hook.result.current.open(1));
    await waitFor(() => expect(hook.result.current.state.open).not.toBeNull());
    transport.readAnswer = { kind: "unreachable" };
    act(() => hook.result.current.open(1));
    expect(hook.result.current.state.open?.chat.chatId).toBe(1);
  });

  it("reads and hears nothing until it is enabled", async () => {
    const side = new FakeSide();
    const transport = new FakeTransport();
    transport.chats = [summary(1)];
    const hook = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useSideChat(side.channel(0), transport, () => "q", null, enabled),
      { initialProps: { enabled: false } },
    );
    expect(transport.calls).toEqual([]);
    expect(side.listeners.size).toBe(0);
    hook.rerender({ enabled: true });
    await waitFor(() => expect(hook.result.current.state.chats).toEqual([summary(1)]));
    expect(side.listeners.size).toBe(1);
  });

  it("stops hearing frames once unmounted", () => {
    const { side, hook } = harness();
    expect(side.listeners.size).toBe(1);
    hook.unmount();
    expect(side.listeners.size).toBe(0);
  });
});
