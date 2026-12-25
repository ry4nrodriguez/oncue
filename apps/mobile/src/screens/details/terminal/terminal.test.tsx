/**
 * The phone's terminal: its base64 decoder, the page's messages and how it is
 * built, the build-time inlining of xterm, and the screen driving the client
 * package's `TerminalClient` through a stand-in web view.
 */
import { describe, expect, it, jest } from "@jest/globals";
import { encodeTerminalFrame } from "@oncue/protocol";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { type Ref, useImperativeHandle } from "react";
import { bytesToBase64 } from "../../../api/base64";
import { fakeDetail, fakeServices, withServices } from "../details.test-helper";
import { liveView, TERMINAL_ID } from "../live-view.test-helper";
import { decodeBase64 } from "./decode-base64";
import { inlineSafe, parseFromPage, SWALLOWED_OSC, terminalPageHtml, withControl } from "./page";
import {
  endedWords,
  openBlocker,
  type PageHandle,
  type PageView,
  TerminalBody,
} from "./TerminalScreen";

jest.mock("react-native-webview", () => ({ __esModule: true, default: () => null }));
jest.mock("expo-clipboard", () => ({ setStringAsync: jest.fn(async () => true) }));

const ASSETS = { script: "/*xterm*/", fitScript: "/*fit*/", css: ".xterm{}" };
const PALETTE = {
  background: "#000",
  foreground: "#fff",
  green: "#0f0",
  yellow: "#ff0",
  red: "#f00",
};

describe("the base64 decoder", () => {
  it("reads what the encoder writes, at every length", () => {
    for (let length = 0; length < 40; length += 1) {
      const bytes = Uint8Array.from({ length }, (_, at) => (at * 37 + 11) & 0xff);
      expect([...decodeBase64(bytesToBase64(bytes))]).toEqual([...bytes]);
    }
    expect(new TextDecoder().decode(decodeBase64("aGVsbG8gd29ybGQ="))).toBe("hello world");
  });

  it("refuses what a browser's atob refuses", () => {
    expect(() => decodeBase64("a")).toThrow();
    expect(() => decodeBase64("ab$=")).toThrow();
    expect(() => decodeBase64("a=bc")).toThrow();
  });
});

describe("the terminal page", () => {
  it("reads only its own message shapes", () => {
    expect(parseFromPage('{"type":"ready","rows":30,"cols":44}')).toEqual({
      type: "ready",
      rows: 30,
      cols: 44,
    });
    expect(parseFromPage('{"type":"data","data":"ls\\r"}')).toEqual({
      type: "data",
      data: "ls\r",
      key: false,
    });
    expect(parseFromPage('{"type":"drawn","id":3}')).toEqual({ type: "drawn", id: 3 });
    expect(parseFromPage('{"type":"size","rows":0,"cols":44}')).toBeNull();
    expect(parseFromPage('{"type":"open","url":"https://x"}')).toBeNull();
    expect(parseFromPage("not json")).toBeNull();
  });

  it("turns the next character into its control code", () => {
    expect(withControl("c")).toBe("\u0003");
    expect(withControl("C")).toBe("\u0003");
    expect(withControl("[")).toBe("\u001b");
    expect(withControl(" ")).toBe("\u0000");
    expect(withControl("1")).toBe("1");
    expect(withControl("ab")).toBe("ab");
  });

  it("inlines xterm under a policy that lets nothing load, and cannot be closed early", () => {
    const html = terminalPageHtml(
      { ...ASSETS, script: 'x("</script><img src=//evil>")' },
      PALETTE,
      false,
    );
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain("</script><img");
    expect(html).toContain("<\\/script><img");
    expect(html).toContain(JSON.stringify(SWALLOWED_OSC));
    expect(inlineSafe("a</STYLE>b", "style")).toBe("a<\\/style>b");
  });

  it("gives the keyboard back when a terminal stops taking keys", () => {
    const html = terminalPageHtml(ASSETS, PALETTE, false);
    expect(html).toMatch(
      /disableStdin = !message\.on;[\s\S]{0,120}if \(!message\.on\) \{ term\.blur\(\); \}/,
    );
  });

  it("is built with the real xterm at bundle time", () => {
    const transformer = require("../../../../scripts/xterm-transformer.js") as {
      readXtermAssets: () => typeof ASSETS;
      isAssetsFile: (name: string) => boolean;
    };
    const assets = transformer.readXtermAssets();
    expect(assets.script).toContain("Terminal");
    expect(assets.script).not.toMatch(/sourceMappingURL/);
    expect(assets.fitScript).toContain("FitAddon");
    expect(assets.css).toContain(".xterm");
    expect(transformer.isAssetsFile("/x/src/screens/details/terminal/xterm-assets.js")).toBe(true);
    expect(transformer.isAssetsFile("/x/src/screens/details/terminal/page.ts")).toBe(false);
  });
});

type Fake = {
  posted: Record<string, unknown>[];
  send: (message: unknown) => void;
};

function fakePage(): { Page: PageView; fake: Fake } {
  const fake: Fake = { posted: [], send: () => undefined };
  function Page(props: {
    readonly ref?: Ref<PageHandle>;
    readonly html: string;
    readonly onMessage: (data: string) => void;
  }) {
    useImperativeHandle(props.ref, () => ({
      postMessage: (message: string) => fake.posted.push(JSON.parse(message)),
    }));
    fake.send = (message) => props.onMessage(JSON.stringify(message));
    return null;
  }
  return { Page, fake };
}

describe("the terminal screen", () => {
  it("opens a terminal at the page's size, and is off with the reason where none can open", async () => {
    const { Page, fake } = fakePage();
    const detail = fakeDetail(liveView());
    await render(
      withServices(fakeServices(), <TerminalBody detail={detail} Page={Page} assets={ASSETS} />),
    );
    await act(() => fake.send({ type: "ready", rows: 33, cols: 47 }));
    await fireEvent.press(screen.getByRole("button", { name: "Open a terminal" }));
    expect(detail.sent[0]?.key).toBe("terminal:open");
    expect(detail.sent[0]?.build("cmd_open")).toMatchObject({
      type: "terminal.open",
      payload: { rows: 33, cols: 47 },
    });

    const old = fakeDetail(liveView({ capabilities: ["tools"] }));
    await render(
      withServices(fakeServices(), <TerminalBody detail={old} Page={Page} assets={ASSETS} />),
    );
    expect(screen.getByText(/started from an image with no terminal/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Open a terminal" }).props.accessibilityState.disabled,
    ).toBe(true);
    expect(openBlocker(liveView(), true)).toBe("This session is archived.");
  });

  it("attaches, draws output, acknowledges it, and sends what is typed, with Control", async () => {
    const { Page, fake } = fakePage();
    const detail = fakeDetail(liveView({ terminal: "open" }));
    await render(
      withServices(fakeServices(), <TerminalBody detail={detail} Page={Page} assets={ASSETS} />),
    );
    await act(() => fake.send({ type: "ready", rows: 30, cols: 44 }));
    const attach = detail.frames
      .map((frame) => JSON.parse(frame))
      .find((f) => f.type === "terminal.attach");
    expect(attach).toMatchObject({ terminalId: TERMINAL_ID, rows: 30, cols: 44, resumeFrom: null });
    expect(screen.getByTestId("terminal-status").props.children).toBe("sandbox · login shell");

    // Output from the socket reaches the page as bytes, and its drawing is acknowledged.
    const output = encodeTerminalFrame({
      type: "terminal.output",
      terminalId: TERMINAL_ID,
      offset: 0,
      data: bytesToBase64(new TextEncoder().encode("$ ")),
    });
    await act(() => {
      for (const listener of detail.listeners) {
        listener(output);
      }
    });
    const write = fake.posted.find((message) => message.type === "write") as
      | { id: number; data: string }
      | undefined;
    expect(new TextDecoder().decode(decodeBase64(write?.data ?? ""))).toBe("$ ");
    await act(() => fake.send({ type: "drawn", id: write?.id }));
    expect(detail.frames.map((frame) => JSON.parse(frame))).toContainEqual(
      expect.objectContaining({ type: "terminal.ack", offset: 2 }),
    );

    await act(() => fake.send({ type: "data", data: "ls\r" }));
    await fireEvent.press(screen.getByRole("button", { name: "Control" }));
    await act(() => fake.send({ type: "data", data: "c" }));
    await act(() => fake.send({ type: "data", data: "d" }));
    const typed = detail.frames
      .map((frame) => JSON.parse(frame))
      .filter((frame) => frame.type === "terminal.input")
      .map((frame) => frame.data);
    expect(typed).toEqual(["ls\r", "\u0003", "d"]);

    await fireEvent.press(screen.getByRole("button", { name: "Up" }));
    expect(fake.posted).toContainEqual({ type: "key", key: "up" });
    await fireEvent.press(screen.getByRole("button", { name: "Close terminal" }));
    expect(detail.sent.at(-1)?.build("cmd_close")).toMatchObject({
      type: "terminal.close",
      payload: { terminalId: TERMINAL_ID },
    });
  });

  it("keeps an ended terminal's screen, takes no keys, and offers a new one", async () => {
    const { Page, fake } = fakePage();
    const view = liveView({ terminal: "exited" });
    // The open that made the ended terminal was accepted long ago; a new one is offered at once.
    const states = new Map([["terminal:open", { kind: "sent", commandId: "cmd_old" } as const]]);
    const detail = fakeDetail(view, { states });
    await render(
      withServices(fakeServices(), <TerminalBody detail={detail} Page={Page} assets={ASSETS} />),
    );
    expect(endedWords(view)).toBe("The shell exited with code 2");
    expect(screen.getByTestId("terminal-status").props.children).toBe(
      "The shell exited with code 2",
    );
    expect(fake.posted).toContainEqual({ type: "stdin", on: false });
    const again = screen.getByRole("button", { name: "Open a new terminal" });
    expect(again.props.accessibilityState.disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Control" })).toBeNull();
    await fireEvent.press(again);
    expect(detail.sent.map((action) => action.key)).toEqual(["terminal:open"]);
    expect(screen.getByTestId("terminal-status").props.children).toBe("Opening a terminal…");
  });
});
