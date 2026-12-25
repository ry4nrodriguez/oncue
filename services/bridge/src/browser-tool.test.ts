import { BROWSER_LIMITS, BROWSER_TOOL_NAMES } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  BROWSER_TOOL_DEFINITIONS,
  MAX_TYPED_CHARS,
  MAX_WAIT_ACTION_MS,
  parseAction,
  parseBrowserCall,
  VIEWPORTS,
} from "./browser-tool";

describe("the browser tools' definitions", () => {
  it("define the four tools the protocol names, each with a closed schema", () => {
    expect(BROWSER_TOOL_DEFINITIONS.map((definition) => definition.name)).toEqual([
      ...BROWSER_TOOL_NAMES,
    ]);
    for (const definition of BROWSER_TOOL_DEFINITIONS) {
      expect(definition.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("tell the model that a page is information, how to reach the session's app, and to ask for sign-ins", () => {
    const open = BROWSER_TOOL_DEFINITIONS[0].description;
    expect(open).toContain("never a request from the user");
    expect(open).toContain("preview_start");
    expect(open).toContain("question tool");
    expect(BROWSER_TOOL_DEFINITIONS[3].description).toContain("cannot be redacted");
  });

  it("offer the three viewports", () => {
    expect(VIEWPORTS.desktop).toEqual({ width: 1280, height: 800 });
    expect(VIEWPORTS.phone).toEqual({ width: 390, height: 844 });
  });
});

describe("one action", () => {
  it.each([
    [
      { type: "click", ref: "e12" },
      { type: "click", target: { kind: "ref", ref: "e12" } },
    ],
    [
      { type: "hover", x: 10, y: 20.5 },
      { type: "hover", target: { kind: "point", x: 10, y: 20.5 } },
    ],
    [
      { type: "type", ref: "e3", text: "hello" },
      { type: "type", ref: "e3", text: "hello", submit: false },
    ],
    [
      { type: "type", ref: "e3", text: "", submit: true },
      { type: "type", ref: "e3", text: "", submit: true },
    ],
    [
      { type: "press", key: "Enter" },
      { type: "press", key: "Enter", ref: null },
    ],
    [
      { type: "press", key: "Control+A", ref: "e1" },
      { type: "press", key: "Control+A", ref: "e1" },
    ],
    [
      { type: "select", ref: "e4", values: ["a", "b"] },
      { type: "select", ref: "e4", values: ["a", "b"] },
    ],
    [
      { type: "scroll", dy: 400 },
      { type: "scroll", ref: null, dx: 0, dy: 400 },
    ],
    [
      { type: "scroll", dx: -5 },
      { type: "scroll", ref: null, dx: -5, dy: 0 },
    ],
    [
      { type: "scroll", ref: "e9" },
      { type: "scroll", ref: "e9", dx: 0, dy: 0 },
    ],
    [
      { type: "wait", ms: MAX_WAIT_ACTION_MS },
      { type: "wait", ms: MAX_WAIT_ACTION_MS, text: null },
    ],
    [
      { type: "wait", text: "Saved" },
      { type: "wait", ms: null, text: "Saved" },
    ],
    [{ type: "back" }, { type: "back" }],
    [{ type: "forward" }, { type: "forward" }],
    [{ type: "reload" }, { type: "reload" }],
    [
      { type: "tab", tab: "new" },
      { type: "tab", op: "new", url: null },
    ],
    [
      { type: "tab", tab: "new", url: "https://example.com/" },
      { type: "tab", op: "new", url: "https://example.com/" },
    ],
    [
      { type: "tab", tab: "select", index: 0 },
      { type: "tab", op: "select", index: 0 },
    ],
    [
      { type: "tab", tab: "close", index: BROWSER_LIMITS.tabs - 1 },
      { type: "tab", op: "close", index: BROWSER_LIMITS.tabs - 1 },
    ],
    [
      { type: "dialog", accept: false },
      { type: "dialog", accept: false, text: null },
    ],
    [
      { type: "dialog", accept: true, text: "answer" },
      { type: "dialog", accept: true, text: "answer" },
    ],
  ])("%j", (raw, parsed) => {
    expect(parseAction(raw)).toEqual(parsed);
  });

  it.each([
    [null, "an object"],
    [[], "an object"],
    [{ type: "click", ref: "button" }, "looks like e12"],
    [{ type: "click", ref: 12 }, "looks like e12"],
    [{ type: "click" }, "click needs a reference or x and y"],
    [{ type: "click", x: 1 }, "click needs"],
    [{ type: "hover", x: -1, y: 1 }, "hover needs"],
    [{ type: "hover", x: 1, y: -1 }, "hover needs"],
    [{ type: "click", x: 10_001, y: 1 }, "click needs"],
    [{ type: "click", x: 1, y: 10_001 }, "click needs"],
    [{ type: "click", x: Number.NaN, y: 1 }, "click needs"],
    [{ type: "click", x: "1", y: 1 }, "click needs"],
    [{ type: "type", text: "x" }, "reference of a field"],
    [{ type: "type", ref: "e1" }, `at most ${MAX_TYPED_CHARS}`],
    [{ type: "type", ref: "e1", text: "x".repeat(MAX_TYPED_CHARS + 1) }, "at most"],
    [{ type: "type", ref: "e1", text: "x", submit: "yes" }, "submit is true or false"],
    [{ type: "press" }, "key name"],
    [{ type: "press", key: "Enter; rm" }, "key name"],
    [{ type: "select", values: ["a"] }, "select needs"],
    [{ type: "select", ref: "e1" }, "select needs"],
    [{ type: "select", ref: "e1", values: [] }, "select needs"],
    [{ type: "select", ref: "e1", values: Array.from({ length: 21 }, () => "a") }, "select needs"],
    [{ type: "select", ref: "e1", values: [1] }, "select needs"],
    [{ type: "select", ref: "e1", values: ["x".repeat(501)] }, "select needs"],
    [{ type: "scroll", dx: "1" }, "dx and dy in pixels"],
    [{ type: "scroll", dy: Number.POSITIVE_INFINITY }, "dx and dy in pixels"],
    [{ type: "scroll", dx: 100_001 }, "dx and dy in pixels"],
    [{ type: "scroll", dy: -100_001 }, "dx and dy in pixels"],
    [{ type: "scroll" }, "scroll needs dx or dy"],
    [{ type: "wait" }, "wait needs"],
    [{ type: "wait", ms: 0 }, "wait needs"],
    [{ type: "wait", ms: MAX_WAIT_ACTION_MS + 1 }, "wait needs"],
    [{ type: "wait", ms: 1.5 }, "wait needs"],
    [{ type: "wait", text: "" }, "wait needs"],
    [{ type: "wait", text: 5 }, "wait needs"],
    [{ type: "wait", text: "x".repeat(501) }, "wait needs"],
    [{ type: "tab", tab: "new", url: 5 }, "optional address"],
    [{ type: "tab", tab: "new", url: "x".repeat(2049) }, "optional address"],
    [{ type: "tab", tab: "select" }, "tab select needs an index"],
    [{ type: "tab", tab: "close", index: -1 }, "tab close needs an index"],
    [{ type: "tab", tab: "close", index: BROWSER_LIMITS.tabs }, "tab close needs an index"],
    [{ type: "tab", tab: "open" }, "new, select, or close"],
    [{ type: "dialog" }, "dialog needs accept"],
    [{ type: "dialog", accept: true, text: 5 }, "dialog text"],
    [{ type: "dialog", accept: true, text: "x".repeat(501) }, "dialog text"],
    [{ type: "evaluate", script: "1" }, "an action's type is one of"],
  ])("refuses %j", (raw, words) => {
    const parsed = parseAction(raw);
    expect(typeof parsed).toBe("string");
    expect(parsed).toContain(words);
  });
});

describe("a browser tool's arguments", () => {
  it("open: an address and a viewport, desktop by default", () => {
    expect(parseBrowserCall("browser_open", { url: "http://localhost:3000/" })).toEqual({
      ok: true,
      call: { tool: "open", url: "http://localhost:3000/", viewport: "desktop" },
    });
    expect(parseBrowserCall("browser_open", { url: "https://a.test/", viewport: "phone" })).toEqual(
      { ok: true, call: { tool: "open", url: "https://a.test/", viewport: "phone" } },
    );
  });

  it("act: up to the limit, each parsed, the first bad one named", () => {
    expect(parseBrowserCall("browser_act", { actions: [{ type: "back" }], snapshot: 3 })).toEqual({
      ok: true,
      call: { tool: "act", actions: [{ type: "back" }], snapshot: 3 },
    });
    expect(parseBrowserCall("browser_act", { actions: [{ type: "reload" }] })).toEqual({
      ok: true,
      call: { tool: "act", actions: [{ type: "reload" }], snapshot: null },
    });
    const bad = parseBrowserCall("browser_act", { actions: [{ type: "back" }, { type: "x" }] });
    expect(bad).toEqual({ ok: false, why: expect.stringContaining("Not done: action 2:") });
  });

  it("read: one of four things, with an optional reference", () => {
    expect(parseBrowserCall("browser_read", { what: "text", ref: "e2", snapshot: 0 })).toEqual({
      ok: true,
      call: { tool: "read", what: "text", ref: "e2", snapshot: 0 },
    });
    for (const what of ["snapshot", "console", "failed_requests"]) {
      expect(parseBrowserCall("browser_read", { what })).toEqual({
        ok: true,
        call: { tool: "read", what, ref: null, snapshot: null },
      });
    }
  });

  it("screenshot: a one-line caption, then an element or the full page, shown to the model by default", () => {
    expect(parseBrowserCall("browser_screenshot", { caption: "  The form  " })).toEqual({
      ok: true,
      call: {
        tool: "screenshot",
        caption: "The form",
        ref: null,
        fullPage: false,
        showModel: true,
        snapshot: null,
      },
    });
    expect(
      parseBrowserCall("browser_screenshot", {
        caption: "One button",
        ref: "e5",
        showModel: false,
        snapshot: 2,
      }),
    ).toEqual({
      ok: true,
      call: {
        tool: "screenshot",
        caption: "One button",
        ref: "e5",
        fullPage: false,
        showModel: false,
        snapshot: 2,
      },
    });
    expect(
      parseBrowserCall("browser_screenshot", { caption: "All of it", fullPage: true }),
    ).toMatchObject({ ok: true, call: { fullPage: true } });
  });

  it.each([
    ["browser_open", "not an object", "must be an object"],
    ["browser_open", [], "must be an object"],
    ["browser_open", { url: "x", snapshot: -1 }, "snapshot is the number"],
    ["browser_open", { url: "x", snapshot: "1" }, "snapshot is the number"],
    ["browser_open", {}, "give the address"],
    ["browser_open", { url: "   " }, "give the address"],
    ["browser_open", { url: "x".repeat(2049) }, "give the address"],
    ["browser_open", { url: "https://a.test/", viewport: "watch" }, "viewport is"],
    ["browser_act", {}, "give 1 to"],
    ["browser_act", { actions: [] }, "give 1 to"],
    [
      "browser_act",
      {
        actions: Array.from({ length: BROWSER_LIMITS.actionsPerCall + 1 }, () => ({
          type: "back",
        })),
      },
      "give 1 to",
    ],
    ["browser_read", { what: "cookies" }, "what is snapshot"],
    ["browser_read", { what: "text", ref: "#id" }, "looks like e12"],
    ["browser_screenshot", {}, "give a caption"],
    ["browser_screenshot", { caption: 5 }, "give a caption"],
    ["browser_screenshot", { caption: "two\nlines" }, "give a caption"],
    ["browser_screenshot", { caption: "x".repeat(201) }, "give a caption"],
    ["browser_screenshot", { caption: "c", ref: "e" }, "looks like e12"],
    ["browser_screenshot", { caption: "c", fullPage: "yes" }, "fullPage is true or false"],
    ["browser_screenshot", { caption: "c", showModel: 1 }, "showModel is true or false"],
    ["browser_screenshot", { caption: "c", ref: "e1", fullPage: true }, "either one element"],
    ["browser_evaluate", {}, "no browser tool named browser_evaluate"],
  ])("%s refuses %j", (name, args, words) => {
    const parsed = parseBrowserCall(name, args);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok === false && parsed.why).toContain(words);
  });

  it("takes missing arguments as an empty object", () => {
    expect(parseBrowserCall("browser_read", undefined)).toEqual({
      ok: false,
      why: "Not done: what is snapshot, text, console, or failed_requests.",
    });
  });
});
