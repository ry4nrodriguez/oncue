/**
 * The terminal emulator, loaded only when the Terminal tab opens so the
 * session screen's first paint never waits on it. What the shell prints is
 * untrusted (record 13): it may draw on the screen and nothing else. No
 * escape sequence opens a link, writes the clipboard, retitles the page, or
 * raises a notification, and the window-manipulation reports stay off.
 */
import type { ITerminalOptions, ITheme, Terminal } from "@xterm/xterm";

/**
 * The operating-system commands that would act outside the screen: 0 to 2
 * retitle, 7 reports a directory, 8 makes hyperlinks, 9, 99 and 777 raise
 * notifications, 52 writes the clipboard, and 1337 is iTerm's grab bag. Each
 * is swallowed before xterm's own handler sees it.
 */
export const SWALLOWED_OSC: readonly number[] = [0, 1, 2, 7, 8, 9, 52, 99, 777, 1337];

/** The parts of xterm that `guardTerminal` touches, so a test can stand in for it. */
export type GuardableTerminal = {
  readonly parser: Pick<Terminal["parser"], "registerOscHandler">;
};

/** Registers the swallowing handlers; returns what disposes them. */
export function guardTerminal(term: GuardableTerminal): () => void {
  const handlers = SWALLOWED_OSC.map((ident) => term.parser.registerOscHandler(ident, () => true));
  return () => {
    for (const handler of handlers) {
      handler.dispose();
    }
  };
}

/** The colours from OnCue's tokens, read where they are set now (`styles/tokens.css`). */
export function themeFromTokens(style: Pick<CSSStyleDeclaration, "getPropertyValue">): ITheme {
  const token = (name: string, fallback: string) => {
    const value = style.getPropertyValue(name).trim();
    return value === "" ? fallback : value;
  };
  const text = token("--text", "#171717");
  return {
    background: token("--surface", "#fafafa"),
    foreground: text,
    cursor: text,
    cursorAccent: token("--surface", "#fafafa"),
    selectionBackground: token("--accent-soft", "rgb(0 0 0 / 7%)"),
    red: token("--danger", "#c4362b"),
    green: token("--positive", "#357a38"),
    yellow: token("--caution", "#a16207"),
  };
}

export const TERMINAL_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';

/** Everything the emulator is started with; nothing here is chosen by the shell. */
export function emulatorOptions(theme: ITheme, reducedMotion: boolean): ITerminalOptions {
  return {
    theme,
    fontFamily: TERMINAL_FONT,
    fontSize: 12,
    cursorBlink: !reducedMotion,
    minimumContrastRatio: 4.5,
    // Scrollback lives in the emulator's memory only, gone with the tab.
    scrollback: 5000,
    allowProposedApi: false,
    allowTransparency: false,
    // A hyperlink the shell makes is never followed, even on a click.
    linkHandler: { activate: () => undefined, allowNonHttpProtocols: false },
    // No window reports or moves: every option off, as the default is, said plainly.
    windowOptions: {},
  };
}

export type MountedEmulator = {
  readonly term: Terminal;
  /** Fits rows and columns to the container; null when it has no size yet. */
  readonly fit: () => { rows: number; cols: number } | null;
  readonly dispose: () => void;
};

/** Loads xterm, opens it in `container`, and keeps its theme in step with the page's. */
export async function mountEmulator(container: HTMLElement): Promise<MountedEmulator> {
  const [{ Terminal: XTerm }, { FitAddon }] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/xterm/css/xterm.css"),
  ]);
  const root = document.documentElement;
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const term = new XTerm(emulatorOptions(themeFromTokens(getComputedStyle(root)), reducedMotion));
  const unguard = guardTerminal(term);
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  // The font decides the cell size, so the first fit waits for it.
  await document.fonts?.ready;
  term.open(container);
  const themeWatch = new MutationObserver(() => {
    term.options.theme = themeFromTokens(getComputedStyle(root));
  });
  themeWatch.observe(root, { attributes: true, attributeFilter: ["data-theme", "class"] });
  return {
    term,
    fit: () => {
      const proposed = fitAddon.proposeDimensions();
      if (proposed === undefined || !Number.isFinite(proposed.rows) || proposed.rows < 1) {
        return null;
      }
      fitAddon.fit();
      return { rows: term.rows, cols: term.cols };
    },
    dispose: () => {
      themeWatch.disconnect();
      unguard();
      term.dispose();
    },
  };
}
