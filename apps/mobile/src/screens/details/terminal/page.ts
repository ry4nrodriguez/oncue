/**
 * The terminal's page: xterm in a web view, inlined whole so it loads from
 * nothing. What the shell prints is untrusted (record 13): it may draw on
 * the screen and nothing else. The page's policy lets no request leave it,
 * every escape that would act outside the screen (retitle, hyperlinks,
 * notifications, the clipboard) is swallowed, links are never followed,
 * and the app reads only the message shapes below from it.
 *
 * Messages to the page: `write` (base64 bytes and an id it answers with
 * `drawn`), `reset`, `focus`, `stdin` (keys on or off), `key` (a named key,
 * answered as `data` in the right mode), and `selection`. From the page:
 * `ready` and `size` (rows and columns), `data` (typed text), `drawn`, and
 * `selection` (the selected text).
 */

export type XtermAssets = {
  readonly script: string;
  readonly fitScript: string;
  readonly css: string;
};

export type TerminalPalette = {
  readonly background: string;
  readonly foreground: string;
  readonly green: string;
  readonly yellow: string;
  readonly red: string;
};

/** The keys the key row sends, which the page turns into what the shell's mode expects. */
export const NAMED_KEYS = ["esc", "tab", "up", "down", "left", "right"] as const;
export type NamedKey = (typeof NAMED_KEYS)[number];

export type ToPage =
  | { readonly type: "write"; readonly id: number; readonly data: string }
  | { readonly type: "reset" }
  | { readonly type: "focus" }
  | { readonly type: "stdin"; readonly on: boolean }
  | { readonly type: "key"; readonly key: NamedKey }
  | { readonly type: "selection" };

export type FromPage =
  | { readonly type: "ready"; readonly rows: number; readonly cols: number }
  | { readonly type: "size"; readonly rows: number; readonly cols: number }
  | { readonly type: "data"; readonly data: string; readonly key: boolean }
  | { readonly type: "drawn"; readonly id: number }
  | { readonly type: "selection"; readonly text: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 10_000;
}

/** A message from the page, or null for anything that is not one of its shapes. Pure. */
export function parseFromPage(raw: string): FromPage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }
  switch (value.type) {
    case "ready":
    case "size":
      return isCount(value.rows) && isCount(value.cols)
        ? { type: value.type, rows: value.rows, cols: value.cols }
        : null;
    case "data":
      return typeof value.data === "string" && value.data.length > 0
        ? { type: "data", data: value.data, key: value.key === true }
        : null;
    case "drawn":
      return typeof value.id === "number" && Number.isInteger(value.id)
        ? { type: "drawn", id: value.id }
        : null;
    case "selection":
      return typeof value.text === "string" ? { type: "selection", text: value.text } : null;
    default:
      return null;
  }
}

/**
 * The next typed character as Control would send it: a letter or one of
 * `@[\]^_` becomes its control code, a space NUL, and anything else is sent
 * as it is. Pure.
 */
export function withControl(data: string): string {
  if (data.length !== 1) {
    return data;
  }
  if (data === " ") {
    return "\u0000";
  }
  const code = data.toUpperCase().charCodeAt(0);
  return code >= 0x40 && code <= 0x5f ? String.fromCharCode(code & 0x1f) : data;
}

/** The operating-system commands that would act outside the screen, as the browser's emulator swallows them. */
export const SWALLOWED_OSC: readonly number[] = [0, 1, 2, 7, 8, 9, 52, 99, 777, 1337];

/** Text that may sit inside a `<script>` or `<style>` element without closing it. */
export function inlineSafe(text: string, tag: "script" | "style"): string {
  return text.replace(new RegExp(`</${tag}`, "gi"), `<\\/${tag}`);
}

// The page's own script. Plain ES5 so any web view runs it; it reaches the
// app only through `ReactNativeWebView.postMessage`.
const PAGE_SCRIPT = `
(function () {
  var post = function (message) {
    window.ReactNativeWebView.postMessage(JSON.stringify(message));
  };
  var options = JSON.parse(document.getElementById("options").textContent);
  var term = new Terminal({
    theme: options.theme,
    fontFamily: "Menlo, ui-monospace, monospace",
    fontSize: 12,
    lineHeight: 1.15,
    cursorBlink: !options.reducedMotion,
    scrollback: 5000,
    allowProposedApi: false,
    allowTransparency: false,
    linkHandler: { activate: function () {}, allowNonHttpProtocols: false },
    windowOptions: {}
  });
  options.swallow.forEach(function (ident) {
    term.parser.registerOscHandler(ident, function () { return true; });
  });
  var fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  var host = document.getElementById("t");
  term.open(host);
  var size = function () {
    try { fit.fit(); } catch (e) {}
    return { rows: term.rows, cols: term.cols };
  };
  term.onData(function (data) { post({ type: "data", data: data }); });
  term.onBinary(function (data) { post({ type: "data", data: data }); });
  var decode = function (data) {
    var text = atob(data);
    var bytes = new Uint8Array(text.length);
    for (var i = 0; i < text.length; i += 1) { bytes[i] = text.charCodeAt(i); }
    return bytes;
  };
  var keys = function (name) {
    var app = term.modes && term.modes.applicationCursorKeysMode;
    var arrow = function (letter) { return (app ? "\\u001bO" : "\\u001b[") + letter; };
    switch (name) {
      case "esc": return "\\u001b";
      case "tab": return "\\t";
      case "up": return arrow("A");
      case "down": return arrow("B");
      case "right": return arrow("C");
      case "left": return arrow("D");
      default: return null;
    }
  };
  var receive = function (event) {
    var message;
    try { message = JSON.parse(event.data); } catch (e) { return; }
    switch (message && message.type) {
      case "write":
        term.write(decode(message.data), function () { post({ type: "drawn", id: message.id }); });
        return;
      case "reset": term.reset(); return;
      case "focus": term.focus(); return;
      case "stdin":
        term.options.disableStdin = !message.on;
        // An ended terminal takes no keys, so it gives the keyboard back.
        if (!message.on) { term.blur(); }
        return;
      case "key":
        var sequence = keys(message.key);
        if (sequence !== null && !term.options.disableStdin) {
          post({ type: "data", data: sequence, key: true });
        }
        return;
      case "selection": post({ type: "selection", text: term.getSelection() }); return;
    }
  };
  window.addEventListener("message", receive);
  document.addEventListener("message", receive);
  // The first size is sent once the page has laid out, so a terminal never
  // opens at the one-cell size xterm reports before that.
  var readySent = false;
  var report = function () {
    var next = size();
    if (!readySent) {
      if (next.cols < 10 || next.rows < 2) { return; }
      readySent = true;
      post({ type: "ready", rows: next.rows, cols: next.cols });
      return;
    }
    post({ type: "size", rows: next.rows, cols: next.cols });
  };
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(report).observe(host);
  }
  requestAnimationFrame(function () { requestAnimationFrame(report); });
})();
`;

/** The whole page, with xterm and the options inlined. Pure. */
export function terminalPageHtml(
  assets: XtermAssets,
  palette: TerminalPalette,
  reducedMotion: boolean,
): string {
  const options = JSON.stringify({
    theme: {
      background: palette.background,
      foreground: palette.foreground,
      cursor: palette.foreground,
      cursorAccent: palette.background,
      green: palette.green,
      yellow: palette.yellow,
      red: palette.red,
    },
    reducedMotion,
    swallow: SWALLOWED_OSC,
  });
  return [
    "<!doctype html>",
    '<html><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">',
    // Nothing loads from anywhere: no fetch, no image, no frame, no form.
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'">`,
    `<style>${inlineSafe(assets.css, "style")}</style>`,
    `<style>html,body{margin:0;height:100%;background:${palette.background};overflow:hidden}#t{position:absolute;inset:0;padding:10px 0 0 10px}</style>`,
    "</head><body>",
    '<div id="t"></div>',
    `<script id="options" type="application/json">${inlineSafe(options, "script")}</script>`,
    `<script>${inlineSafe(assets.script, "script")}</script>`,
    `<script>${inlineSafe(assets.fitScript, "script")}</script>`,
    `<script>${PAGE_SCRIPT}</script>`,
    "</body></html>",
  ].join("\n");
}
