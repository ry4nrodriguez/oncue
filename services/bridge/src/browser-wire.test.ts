import { describe, expect, it } from "vitest";
import {
  type HostAnswer,
  MAX_HOST_CONTENT_CHARS,
  MAX_HOST_LINE_BYTES,
  parseHostAnswer,
  parseHostHello,
} from "./browser-wire";

const FULL: HostAnswer = {
  id: 4,
  ok: true,
  error: null,
  page: { url: "http://localhost:3000/", title: "App", tab: 0, tabs: 1 },
  status: 200,
  loading: false,
  content: '- heading "App" [ref=e1]',
  snapshot: 2,
  steps: [{ action: "click", ok: true, error: null }],
  image: "/9j/4AAQ",
  refusals: ["169.254.169.254:80 private_address"],
  dialogs: ['alert "hi": accepted'],
};

function line(value: unknown): string {
  return JSON.stringify(value);
}

describe("an answer from the browser host", () => {
  it("reads every field of a full answer", () => {
    expect(parseHostAnswer(line(FULL))).toEqual(FULL);
  });

  it("fills what a bare answer leaves out", () => {
    expect(parseHostAnswer(line({ id: 1, ok: false, error: "boom" }))).toEqual({
      id: 1,
      ok: false,
      error: "boom",
      page: null,
      status: null,
      loading: false,
      content: null,
      snapshot: null,
      steps: [],
      image: null,
      refusals: [],
      dialogs: [],
    });
    expect(parseHostAnswer(line({ ...FULL, page: { ...FULL.page, title: null } }))?.page).toEqual({
      ...FULL.page,
      title: "",
    });
    expect(parseHostAnswer(line({ ...FULL, loading: true }))?.loading).toBe(true);
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["null", "null"],
    ["no ok", line({ id: 1 })],
    ["no id", line({ ok: true })],
    ["a negative id", line({ ...FULL, id: -1 })],
    ["an error that is not text", line({ ...FULL, error: 5 })],
    ["a long error", line({ ...FULL, error: "x".repeat(4097) })],
    ["a page that is not an object", line({ ...FULL, page: "x" })],
    ["a page without its url", line({ ...FULL, page: { ...FULL.page, url: null } })],
    ["a page with a numeric title", line({ ...FULL, page: { ...FULL.page, title: 1 } })],
    ["a page with too many tabs", line({ ...FULL, page: { ...FULL.page, tabs: 65 } })],
    ["a page with a fractional tab", line({ ...FULL, page: { ...FULL.page, tab: 0.5 } })],
    ["a status past 999", line({ ...FULL, status: 1000 })],
    ["content past the bound", line({ ...FULL, content: "x".repeat(MAX_HOST_CONTENT_CHARS + 1) })],
    ["a snapshot that is not a count", line({ ...FULL, snapshot: "2" })],
    ["an image that is not base64", line({ ...FULL, image: "<svg>" })],
    ["steps that are not a list", line({ ...FULL, steps: {} })],
    ["too many steps", line({ ...FULL, steps: Array.from({ length: 65 }, () => FULL.steps[0]) })],
    ["a step that is not an object", line({ ...FULL, steps: ["x"] })],
    ["a step without ok", line({ ...FULL, steps: [{ action: "click", error: null }] })],
    ["a step with a long action", line({ ...FULL, steps: [{ action: "x".repeat(41), ok: true }] })],
    [
      "a step with a numeric error",
      line({ ...FULL, steps: [{ action: "a", ok: false, error: 1 }] }),
    ],
    ["refusals that are not a list", line({ ...FULL, refusals: "x" })],
    ["a refusal that is not text", line({ ...FULL, refusals: [1] })],
    ["a long refusal", line({ ...FULL, refusals: ["x".repeat(4097)] })],
    ["too many dialogs", line({ ...FULL, dialogs: Array.from({ length: 65 }, () => "a") })],
    ["loading that is not true or false", line({ ...FULL, loading: "yes" })],
  ])("refuses %s", (_name, text) => {
    expect(parseHostAnswer(text)).toBeNull();
  });

  it("refuses a line past the bound before parsing it", () => {
    expect(parseHostAnswer(" ".repeat(MAX_HOST_LINE_BYTES + 1))).toBeNull();
  });
});

describe("the host's hello", () => {
  it("reads the key", () => {
    expect(parseHostHello(line({ type: "hello", key: "ab" }))).toEqual({
      type: "hello",
      key: "ab",
    });
  });

  it.each([
    ["not JSON", "hello"],
    ["another type", line({ type: "answer", key: "ab" })],
    ["no key", line({ type: "hello" })],
    ["a numeric key", line({ type: "hello", key: 1 })],
    ["a long line", line({ type: "hello", key: "a".repeat(5000) })],
    ["null", "null"],
  ])("refuses %s", (_name, text) => {
    expect(parseHostHello(text)).toBeNull();
  });
});
