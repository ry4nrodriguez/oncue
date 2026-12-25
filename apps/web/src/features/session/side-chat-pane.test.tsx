import { EMPTY_SIDE_CHATS, type SideChatState } from "@oncue/client";
import type { SideChatControls } from "@oncue/client/react";
import type { SideChatSummary, SideMessageView } from "@oncue/protocol";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIDE_CHAT_ARCHIVED, SIDE_CHAT_COST, SIDE_CHAT_LINE, SideChatPane } from "./SideChatPane";

const AT = "2026-12-03T00:00:00.000Z";

function summary(chatId: number, answering = false): SideChatSummary {
  return { chatId, title: `Chat ${chatId}`, createdAt: AT, updatedAt: AT, answering };
}

function message(
  messageId: string,
  role: "user" | "assistant",
  text: string,
  extra: Partial<SideMessageView> = {},
): SideMessageView {
  return { messageId, role, state: "done", text, createdAt: AT, ...extra } as SideMessageView;
}

function controls(
  state: SideChatState,
  openChatId: number | null,
  overrides: Partial<SideChatControls> = {},
): SideChatControls {
  return {
    state,
    openChatId,
    error: null,
    open: vi.fn(),
    ask: vi.fn(async () => true),
    stop: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    dismissError: vi.fn(),
    ...overrides,
  };
}

function openState(messages: SideMessageView[], answering = false): SideChatState {
  return {
    chats: [summary(1, answering), summary(2)],
    open: { chat: summary(1, answering), messages },
    stale: false,
  };
}

function pane(props: Partial<Parameters<typeof SideChatPane>[0]> & { controls: SideChatControls }) {
  return render(
    <SideChatPane
      sessionId="s1"
      archived={false}
      quote={null}
      onClearQuote={vi.fn()}
      onUseInMessage={vi.fn()}
      {...props}
    />,
  );
}

describe("SideChatPane", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("opens empty, with one line saying the agent does not see it and the cost on its tooltip", () => {
    pane({ controls: controls(EMPTY_SIDE_CHATS, null) });
    expect(screen.getByTestId("side-chat-empty").textContent).toBe("");
    const notice = screen.getByTestId("side-chat-notice");
    expect(notice.textContent).toBe(SIDE_CHAT_LINE);
    expect(notice.getAttribute("title")).toBe(SIDE_CHAT_COST);
    expect(screen.getByTestId("side-chat-field").getAttribute("placeholder")).toBe(
      "Ask a quick question…",
    );
  });

  it("focuses the field when the shortcut asks for it, on mount and again later", () => {
    const side = controls(EMPTY_SIDE_CHATS, null);
    const view = pane({ controls: side, focusRequest: 1 });
    const field = screen.getByTestId("side-chat-field");
    expect(document.activeElement).toBe(field);
    field.blur();
    view.rerender(
      <SideChatPane
        sessionId="s1"
        archived={false}
        quote={null}
        onClearQuote={vi.fn()}
        controls={side}
        focusRequest={2}
      />,
    );
    expect(document.activeElement).toBe(screen.getByTestId("side-chat-field"));
  });

  it("shows questions and answers, with each answer's model, note, copy, and Use in message", () => {
    const onUseInMessage = vi.fn();
    pane({
      controls: controls(
        openState([
          message("q_1", "user", "What now?"),
          message("side_1", "assistant", "It is **testing**.", {
            model: { provider: "anthropic", modelId: "claude-sonnet-4-5", effort: "low" },
            usage: { inputTokens: 25_000, outputTokens: 600 },
          }),
          message("q_2", "user", "And?"),
          message("side_2", "assistant", "Half", { state: "stopped" }),
        ]),
        1,
      ),
      onUseInMessage,
    });
    expect(screen.getAllByTestId("side-question").map((row) => row.textContent)).toEqual([
      "What now?",
      "And?",
    ]);
    expect(screen.getAllByTestId("side-answer-footer")[0]?.textContent).toBe(
      "Sonnet 4.5 · low · 26k tokens",
    );
    expect(screen.getByTestId("side-answer-note").textContent).toBe("Stopped.");
    expect(screen.getAllByTestId("copy-response")).toHaveLength(2);
    fireEvent.click(screen.getAllByTestId("side-use-in-message")[0] as HTMLElement);
    expect(onUseInMessage).toHaveBeenCalledWith("It is **testing**.");
  });

  it("draws an image in an answer as its words, fetching nothing", () => {
    const { container } = pane({
      controls: controls(
        openState([
          message(
            "side_1",
            "assistant",
            "See ![the secret](https://example.com/x?d=1) and ![](https://example.com/y)",
          ),
        ]),
        1,
      ),
    });
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getAllByTestId("side-image-words").map((span) => span.textContent)).toEqual([
      "[image: the secret]",
      "[image]",
    ]);
  });

  it("shows an answer being written, and offers Stop instead of Ask", () => {
    const side = controls(
      openState(
        [
          message("q_1", "user", "Why?"),
          message("side_1", "assistant", "", { state: "answering" }),
        ],
        true,
      ),
      1,
    );
    pane({ controls: side });
    expect(screen.getByText("Reading the session…")).toBeTruthy();
    expect(screen.queryByTestId("side-use-in-message")).toBeNull();
    expect(screen.queryByTestId("side-chat-ask")).toBeNull();
    fireEvent.click(screen.getByTestId("side-chat-stop"));
    expect(side.stop).toHaveBeenCalled();
  });

  it("asks with Enter, keeps a draft per chat, and clears it once taken", async () => {
    let taken = false;
    const side = controls(openState([message("q_1", "user", "Why?")]), 1, {
      ask: vi.fn(async () => taken),
    });
    pane({ controls: side });
    const field = screen.getByTestId("side-chat-field") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Next?" } });
    expect(window.localStorage.getItem("oncue:side-draft:s1:1")).toBe("Next?");
    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(side.ask).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(side.ask).toHaveBeenCalledWith("Next?", undefined);
    // Not taken: the words stay.
    expect(field.value).toBe("Next?");
    taken = true;
    await act(async () => {
      fireEvent.click(screen.getByTestId("side-chat-ask"));
    });
    expect(field.value).toBe("");
    expect(window.localStorage.getItem("oncue:side-draft:s1:1")).toBeNull();
  });

  it("restores the draft of the chat it opens on", () => {
    window.localStorage.setItem("oncue:side-draft:s1:new", "Half typed");
    pane({ controls: controls(EMPTY_SIDE_CHATS, null) });
    expect((screen.getByTestId("side-chat-field") as HTMLTextAreaElement).value).toBe("Half typed");
  });

  it("asks with the quote it was given, and lets the person remove it", async () => {
    const onClearQuote = vi.fn();
    const side = controls(EMPTY_SIDE_CHATS, null);
    pane({ controls: side, quote: "The agent said this", onClearQuote });
    expect(screen.getByTestId("side-chat-quote").textContent).toContain("The agent said this");
    fireEvent.change(screen.getByTestId("side-chat-field"), { target: { value: "Why?" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("side-chat-ask"));
    });
    expect(side.ask).toHaveBeenCalledWith("Why?", "The agent said this");
    expect(onClearQuote).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText("Remove the quote"));
    expect(onClearQuote).toHaveBeenCalledTimes(2);
  });

  it("deletes the open chat only once confirmed", async () => {
    const side = controls(openState([message("q_1", "user", "Why?")]), 1);
    pane({ controls: side });
    fireEvent.click(screen.getByTestId("side-chat-delete"));
    fireEvent.click(await screen.findByTestId("side-chat-delete-confirm"));
    expect(side.remove).toHaveBeenCalledWith(1);
  });

  it("says why a call failed, and dismisses it", () => {
    const side = controls(EMPTY_SIDE_CHATS, null, { error: "OnCue could not be reached." });
    pane({ controls: side });
    expect(screen.getByTestId("side-chat-error").textContent).toContain("could not be reached");
    fireEvent.click(screen.getByLabelText("Dismiss"));
    expect(side.dismissError).toHaveBeenCalled();
  });

  it("lets an archived session's chats be read, not continued", () => {
    pane({
      controls: controls(openState([message("side_1", "assistant", "Old answer")]), 1),
      archived: true,
    });
    expect(screen.getByText("Old answer")).toBeTruthy();
    expect(screen.queryByTestId("side-chat-field")).toBeNull();
    expect(screen.queryByTestId("side-use-in-message")).toBeNull();
  });

  it("says an archived session's new chat cannot be started", () => {
    pane({ controls: controls(EMPTY_SIDE_CHATS, null), archived: true });
    expect(screen.queryByTestId("side-chat-field")).toBeNull();
    expect(screen.getByTestId("side-chat-notice").textContent).toBe(SIDE_CHAT_ARCHIVED);
  });
});
