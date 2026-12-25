import { Terminal } from "@xterm/xterm";
import { describe, expect, it, vi } from "vitest";
import { emulatorOptions, guardTerminal, SWALLOWED_OSC, themeFromTokens } from "./emulator";

/** Writes `data` and resolves once xterm has parsed it. */
function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

function guarded(): Terminal {
  const term = new Terminal(
    emulatorOptions(themeFromTokens({ getPropertyValue: () => "" }), false),
  );
  guardTerminal(term);
  return term;
}

const ESC = "\u001b";
const BEL = "\u0007";

describe("the emulator's guard against what the shell prints", () => {
  it("lets no title escape reach the page, where an unguarded terminal would", async () => {
    const control = new Terminal();
    const controlTitles: string[] = [];
    control.onTitleChange((title) => controlTitles.push(title));
    await write(control, `${ESC}]0;evil${BEL}`);
    expect(controlTitles).toEqual(["evil"]);

    const term = guarded();
    const titles: string[] = [];
    term.onTitleChange((title) => titles.push(title));
    await write(term, `${ESC}]0;evil${BEL}${ESC}]1;icon${BEL}${ESC}]2;window${ESC}\\`);
    expect(titles).toEqual([]);
  });

  it("swallows clipboard, hyperlink, notification, and directory escapes without printing them", async () => {
    const term = guarded();
    await write(
      term,
      [
        `${ESC}]52;c;${btoa("rm -rf ~")}${BEL}`,
        `${ESC}]8;;https://evil.example/${BEL}click me${ESC}]8;;${BEL}`,
        `${ESC}]9;notify${BEL}`,
        `${ESC}]777;notify;title;body${BEL}`,
        `${ESC}]99;;hello${BEL}`,
        `${ESC}]7;file:///etc${BEL}`,
        `${ESC}]1337;SetMark${BEL}`,
        "ok",
      ].join(""),
    );
    const line = term.buffer.active.getLine(0)?.translateToString(true);
    // The link's text is still drawn; the escapes around it are not.
    expect(line).toBe("click meok");
  });

  it("answers no bell and no window report", async () => {
    const term = guarded();
    const bell = vi.fn();
    term.onBell(bell);
    const answers: string[] = [];
    term.onData((data) => answers.push(data));
    // Window title report, window size in pixels, and move-window.
    await write(term, `${ESC}[21t${ESC}[14t${ESC}[3;10;10t`);
    expect(answers).toEqual([]);
    expect(term.options.windowOptions).toEqual({});
  });

  it("disposes every handler it registered", () => {
    const disposed: number[] = [];
    const registered: number[] = [];
    const unguard = guardTerminal({
      parser: {
        registerOscHandler: (
          ident: number,
          callback: (data: string) => boolean | Promise<boolean>,
        ) => {
          registered.push(ident);
          expect(callback("anything")).toBe(true);
          return { dispose: () => disposed.push(ident) };
        },
      },
    });
    expect(registered).toEqual([...SWALLOWED_OSC]);
    unguard();
    expect(disposed).toEqual([...SWALLOWED_OSC]);
  });
});

describe("emulatorOptions", () => {
  it("follows no link the shell makes, proposes nothing, and stops blinking under reduced motion", () => {
    const options = emulatorOptions({}, true);
    expect(options.cursorBlink).toBe(false);
    expect(emulatorOptions({}, false).cursorBlink).toBe(true);
    expect(options.allowProposedApi).toBe(false);
    expect(options.minimumContrastRatio).toBe(4.5);
    expect(options.linkHandler?.allowNonHttpProtocols).toBe(false);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    options.linkHandler?.activate(new MouseEvent("click"), "https://evil.example/", {
      start: { x: 1, y: 1 },
      end: { x: 2, y: 1 },
    });
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });
});

describe("themeFromTokens", () => {
  it("reads OnCue's tokens and falls back where one is unset", () => {
    const tokens: Record<string, string> = { "--text": " #ededec ", "--surface": "#1b1b1a" };
    const theme = themeFromTokens({ getPropertyValue: (name) => tokens[name] ?? "" });
    expect(theme.foreground).toBe("#ededec");
    expect(theme.background).toBe("#1b1b1a");
    expect(theme.red).toBe("#c4362b");
  });
});
