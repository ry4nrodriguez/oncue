/**
 * The side chat's sheet: what it reads and asks through the Worker's routes,
 * what each answer offers, how it follows the socket's frames, and what an
 * archived session still shows. "Use in message" and "Ask about this" go
 * through the session link, which the session screen's composer reads.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { SIDE_NOTICE, SIDE_SUGGESTIONS } from "@oncue/client";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { Alert } from "react-native";
import { sideChatTransport } from "../../api/sessions";
import {
  handToComposer,
  quoteInSideChat,
  resetSessionLink,
  takeForComposer,
  takeSideQuote,
} from "../session/session-link";
import {
  answered,
  type Call,
  fakeDetail,
  fakeServices,
  ROW,
  viewFrom,
  withServices,
} from "./details.test-helper";
import { SideChatBody } from "./SideChatScreen";

jest.mock("expo-clipboard", () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock("expo-router", () => ({
  useRouter: () => ({ back: jest.fn(), canGoBack: () => true }),
}));

const AT = "2026-12-03T00:00:00.000Z";
const BASE = "/api/sessions/sess_fixture/side-chats";

function chat(chatId: number, answering = false) {
  return { chatId, title: `Chat ${chatId}`, createdAt: AT, updatedAt: AT, answering };
}

function question(messageId: string, text: string) {
  return { messageId, role: "user", state: "done", text, createdAt: AT };
}

function answer(messageId: string, text: string, extra: Record<string, unknown> = {}) {
  return { messageId, role: "assistant", state: "done", text, createdAt: AT, ...extra };
}

function sheet(
  answers: Record<
    string,
    ReturnType<typeof answered> | ((call: Call) => ReturnType<typeof answered>)
  >,
  options: { readonly archived?: boolean } = {},
) {
  const services = fakeServices(answers);
  const detail = fakeDetail(viewFrom([]), {
    row: options.archived === true ? { ...ROW, state: "archived" } : ROW,
  });
  const onUseInMessage = jest.fn();
  const ui = withServices(
    services,
    <SideChatBody
      detail={detail}
      transport={sideChatTransport(services.api, "sess_fixture")}
      onUseInMessage={onUseInMessage}
    />,
  );
  return { services, detail, onUseInMessage, ui };
}

beforeEach(() => {
  jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
});

afterEach(() => {
  resetSessionLink();
  jest.restoreAllMocks();
});

describe("the side chat", () => {
  it("lists the session's chats, offers suggestions, and starts a chat with one", async () => {
    const { services, ui } = sheet({
      [`GET ${BASE}`]: answered(200, { chats: [] }),
      [`POST ${BASE}`]: answered(202, { chatId: 1, questionId: "q_1", answerId: "side_1" }),
      [`GET ${BASE}/1`]: answered(200, {
        chat: chat(1, true),
        messages: [
          question("q_1", SIDE_SUGGESTIONS[0]),
          answer("side_1", "", { state: "answering" }),
        ],
      }),
    });
    await render(ui);
    await waitFor(() => expect(services.calls.map((call) => call.path)).toContain(BASE));
    const suggestions = screen.getAllByTestId("side-chat-suggestion");
    expect(suggestions).toHaveLength(SIDE_SUGGESTIONS.length);

    await fireEvent.press(suggestions[0] as never);
    await waitFor(() => expect(screen.getByText("Reading the session…")).toBeTruthy());
    const asked = services.calls.find((call) => call.method === "POST");
    expect(asked?.path).toBe(BASE);
    expect(asked?.body).toMatchObject({ text: SIDE_SUGGESTIONS[0] });
    expect(asked?.body).toMatchObject({ messageId: expect.stringMatching(/^side_q_/) });
    // While it answers, Stop takes Ask's place.
    expect(screen.queryByTestId("side-chat-ask")).toBeNull();
  });

  it("shows each answer with its note and footer, copies it, and hands it to the composer", async () => {
    const { onUseInMessage, ui } = sheet({
      [`GET ${BASE}`]: answered(200, { chats: [chat(1), chat(2)] }),
      [`GET ${BASE}/1`]: answered(200, {
        chat: chat(1),
        messages: [
          question("q_1", "Why?"),
          answer("side_1", "Because **tests**.", {
            model: { provider: "anthropic", modelId: "claude-sonnet-4-5", effort: "low" },
            usage: { inputTokens: 25_000, outputTokens: 600 },
          }),
          question("q_2", "And?"),
          answer("side_2", "Half", { state: "stopped" }),
        ],
      }),
    });
    await render(ui);
    await fireEvent.press(await screen.findByRole("button", { name: "Chat 1" }));
    expect(await screen.findByText("Why?")).toBeTruthy();
    expect(screen.getAllByTestId("side-answer-footer")[0]?.props.children).toBe(
      "Sonnet 4.5 · low · 26k tokens",
    );
    expect(screen.getByTestId("side-answer-note").props.children).toBe("Stopped.");
    await fireEvent.press(screen.getAllByTestId("side-copy")[0] as never);
    const { setStringAsync } = jest.requireMock("expo-clipboard") as {
      setStringAsync: jest.Mock;
    };
    expect(setStringAsync).toHaveBeenCalledWith("Because **tests**.");
    await fireEvent.press(screen.getAllByTestId("side-use-in-message")[0] as never);
    expect(onUseInMessage).toHaveBeenCalledWith("Because **tests**.");
  });

  it("asks with the quote the timeline left, then forgets it", async () => {
    quoteInSideChat("sess_fixture", "The agent said this");
    const { services, ui } = sheet({
      [`GET ${BASE}`]: answered(200, { chats: [] }),
      [`POST ${BASE}`]: answered(202, { chatId: 1, questionId: "q_1", answerId: "side_1" }),
    });
    await render(ui);
    expect((await screen.findByTestId("side-chat-quote")).props.children).toBeTruthy();
    expect(takeSideQuote("sess_fixture")).toBeNull();
    await fireEvent.changeText(screen.getByTestId("side-chat-field"), "Why?");
    await fireEvent.press(screen.getByTestId("side-chat-ask"));
    await waitFor(() => expect(screen.queryByTestId("side-chat-quote")).toBeNull());
    expect(services.calls.find((call) => call.method === "POST")?.body).toMatchObject({
      text: "Why?",
      quote: "The agent said this",
    });
  });

  it("keeps the words and says why when the question is refused, and the quote can be removed", async () => {
    quoteInSideChat("sess_fixture", "Quoted");
    const { ui } = sheet({
      [`GET ${BASE}`]: answered(200, { chats: [] }),
      [`POST ${BASE}`]: answered(409, { error: "no_model" }),
    });
    await render(ui);
    await screen.findByTestId("side-chat-quote");
    // Nothing typed: Ask sends nothing.
    await fireEvent.press(screen.getByTestId("side-chat-ask"));
    await fireEvent.changeText(screen.getByTestId("side-chat-field"), "Why?");
    await fireEvent.press(screen.getByTestId("side-chat-ask"));
    expect(await screen.findByTestId("side-chat-error")).toBeTruthy();
    expect(screen.getByText(/has not run a model yet/)).toBeTruthy();
    expect(screen.getByTestId("side-chat-field").props.value).toBe("Why?");
    await fireEvent.press(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("side-chat-error")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Remove the quote" }));
    expect(screen.queryByTestId("side-chat-quote")).toBeNull();
  });

  it("follows the socket's text while an answer is written, and stops it", async () => {
    const { services, detail, ui } = sheet({
      [`GET ${BASE}`]: answered(200, { chats: [chat(1, true)] }),
      [`GET ${BASE}/1`]: answered(200, {
        chat: chat(1, true),
        messages: [question("q_1", "Why?"), answer("side_1", "Be", { state: "answering" })],
      }),
      [`POST ${BASE}/1/stop`]: answered(200, {}),
    });
    await render(ui);
    await fireEvent.press(await screen.findByRole("button", { name: "Chat 1 · Answering" }));
    await screen.findByText("Be");
    detail.sideFrame({
      type: "side.delta",
      chatId: 1,
      messageId: "side_1" as never,
      offset: 2,
      text: "cause",
    });
    expect(await screen.findByText("Because")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("side-chat-stop"));
    await waitFor(() =>
      expect(services.calls.some((call) => call.path === `${BASE}/1/stop`)).toBe(true),
    );
  });

  it("deletes a chat only once the person confirms", async () => {
    const { services, ui } = sheet({
      [`GET ${BASE}`]: answered(200, { chats: [chat(1)] }),
      [`GET ${BASE}/1`]: answered(200, { chat: chat(1), messages: [question("q_1", "Why?")] }),
      [`DELETE ${BASE}/1`]: answered(200, {}),
    });
    await render(ui);
    await fireEvent.press(await screen.findByRole("button", { name: "Chat 1" }));
    await screen.findByText("Why?");
    await fireEvent.press(screen.getByTestId("side-chat-delete"));
    expect(services.calls.some((call) => call.method === "DELETE")).toBe(false);
    const call = (Alert.alert as jest.Mock).mock.calls.at(-1) as unknown[];
    const buttons = call[2] as { text: string; onPress?: () => void }[];
    buttons.find((button) => button.text === "Delete")?.onPress?.();
    await waitFor(() =>
      expect(services.calls.some((entry) => entry.method === "DELETE")).toBe(true),
    );
  });

  it("lets an archived session's chats be read, not continued", async () => {
    const { ui } = sheet(
      {
        [`GET ${BASE}`]: answered(200, { chats: [chat(1)] }),
        [`GET ${BASE}/1`]: answered(200, {
          chat: chat(1),
          messages: [question("q_1", "Why?"), answer("side_1", "Old answer")],
        }),
      },
      { archived: true },
    );
    await render(ui);
    expect(screen.getByText(/archived/)).toBeTruthy();
    expect(screen.queryByTestId("side-chat-suggestion")).toBeNull();
    await fireEvent.press(await screen.findByRole("button", { name: "Chat 1" }));
    expect(await screen.findByText("Old answer")).toBeTruthy();
    expect(screen.queryByTestId("side-chat-field")).toBeNull();
    expect(screen.queryByTestId("side-use-in-message")).toBeNull();
  });

  it("reads every route's answer through the client's parsers", async () => {
    const services = fakeServices({
      [`GET ${BASE}`]: { kind: "signed_out" },
      [`GET ${BASE}/1`]: answered(404, { error: "not_found" }),
    });
    const transport = sideChatTransport(services.api, "sess_fixture");
    expect(await transport.list()).toEqual({ kind: "denied" });
    expect(await transport.read(1)).toEqual({ kind: "not_found" });
    expect(await transport.stop(1)).toEqual({ kind: "unreachable" });
    expect(await transport.remove(1)).toEqual({ kind: "unreachable" });
  });
});

describe("the session link's handoffs", () => {
  afterEach(resetSessionLink);

  it("gives the composer every answer handed to it, in order, once", () => {
    expect(takeForComposer("sess_1")).toBeNull();
    handToComposer("sess_1", "First");
    handToComposer("sess_1", "Second");
    expect(takeForComposer("sess_1")).toBe("First\n\nSecond");
    expect(takeForComposer("sess_1")).toBeNull();
  });

  it("keeps only the latest answer asked about", () => {
    expect(takeSideQuote("sess_1")).toBeNull();
    quoteInSideChat("sess_1", "One");
    quoteInSideChat("sess_1", "Two");
    expect(takeSideQuote("sess_1")).toBe("Two");
    expect(takeSideQuote("sess_1")).toBeNull();
  });

  it("names on every chat that the agent does not see it", () => {
    expect(SIDE_NOTICE).toMatch(/agent does not see/);
  });
});
