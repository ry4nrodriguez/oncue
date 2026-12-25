// @vitest-environment node
// The service worker in `public/sw.js`, run in a sandbox with a fake worker
// scope: what a push shows, when it shows nothing, and where a click goes.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const SOURCE = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");
const ORIGIN = "https://oncue.example.com";
const CHROME = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
const SAFARI = "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";

function client(path, focused = false, visible = true) {
  const fake = {
    url: `${ORIGIN}${path}`,
    focused,
    visibilityState: visible ? "visible" : "hidden",
    postMessage: vi.fn(),
    focus: vi.fn(async () => fake),
    navigate: vi.fn(async () => null),
  };
  return fake;
}

function load(windows = [], userAgent = CHROME) {
  const handlers = new Map();
  const shown = [];
  const scope = {
    location: new URL(ORIGIN),
    navigator: { userAgent },
    addEventListener: (type, handler) => handlers.set(type, handler),
    skipWaiting: vi.fn(async () => undefined),
    clients: {
      matchAll: vi.fn(async () => windows),
      claim: vi.fn(async () => undefined),
      openWindow: vi.fn(async () => null),
    },
    registration: {
      showNotification: vi.fn(async (title, options) => {
        shown.push({ title, options });
      }),
      pushManager: { subscribe: vi.fn() },
    },
  };
  runInNewContext(SOURCE, { self: scope, URL, JSON, fetch: vi.fn() });
  async function fire(type, event) {
    let pending = Promise.resolve();
    handlers.get(type)({
      ...event,
      waitUntil: (promise) => {
        pending = promise;
      },
    });
    await pending;
  }
  return { scope, shown, fire, handlers };
}

function push(payload) {
  return {
    data: { text: () => (typeof payload === "string" ? payload : JSON.stringify(payload)) },
  };
}

const QUESTION = {
  title: "Fix the login bug",
  state: "question",
  link: `${ORIGIN}/sessions/ses_1`,
};

describe("a push", () => {
  it("shows the session's title and what it needs, and tells open tabs to read again", async () => {
    const tab = client("/");
    const { fire, shown } = load([tab]);
    await fire("push", push(QUESTION));
    expect(shown).toEqual([
      {
        title: "Fix the login bug",
        options: {
          body: "Asked you a question",
          tag: "/sessions/ses_1",
          data: { path: "/sessions/ses_1" },
          icon: "/icons/icon-192.png",
        },
      },
    ]);
    expect(tab.postMessage).toHaveBeenCalledWith({ type: "oncue.attention" });
  });

  it("shows nothing while the user is looking at that session, except in Safari", async () => {
    const watching = client("/sessions/ses_1", true, true);
    const chrome = load([watching]);
    await chrome.fire("push", push(QUESTION));
    expect(chrome.shown).toEqual([]);
    const safari = load([client("/sessions/ses_1", true, true)], SAFARI);
    await safari.fire("push", push(QUESTION));
    expect(safari.shown).toHaveLength(1);
    // Focused on another session, or the session in a hidden tab: shown.
    for (const tab of [
      client("/sessions/ses_2", true, true),
      client("/sessions/ses_1", true, false),
    ]) {
      const other = load([tab]);
      await other.fire("push", push(QUESTION));
      expect(other.shown).toHaveLength(1);
    }
  });

  it("never links off this origin, and shows a plain notice for a payload it cannot read", async () => {
    const offsite = load();
    await offsite.fire("push", push({ ...QUESTION, link: "https://evil.example/x" }));
    expect(offsite.shown[0]?.options).toMatchObject({ tag: "oncue", data: { path: "/" } });
    const bad = load();
    await bad.fire("push", push("not json"));
    await bad.fire("push", { data: null });
    await bad.fire("push", push({ title: 1 }));
    await bad.fire("push", push({ ...QUESTION, link: "http://[" }));
    await bad.fire("push", push({ ...QUESTION, link: `${ORIGIN}//evil.example/x` }));
    expect(bad.shown.map((entry) => entry.title)).toEqual([
      "OnCue",
      "OnCue",
      "OnCue",
      QUESTION.title,
      QUESTION.title,
    ]);
    expect(bad.shown[4]?.options).toMatchObject({ data: { path: "/" } });
    const unknown = load();
    await unknown.fire("push", push({ ...QUESTION, state: "mystery" }));
    expect(unknown.shown[0]?.options.body).toBe("Needs your attention");
  });
});

describe("a click", () => {
  function click(path) {
    return { notification: { close: vi.fn(), data: { path } } };
  }

  it("focuses a tab already on the session", async () => {
    const tab = client("/sessions/ses_1");
    const { fire } = load([client("/"), tab]);
    await fire("notificationclick", click("/sessions/ses_1"));
    expect(tab.focus).toHaveBeenCalled();
  });

  it("moves another tab there, or opens a window when there is none", async () => {
    const tab = client("/");
    const moved = load([tab]);
    await moved.fire("notificationclick", click("/sessions/ses_1"));
    expect(tab.navigate).toHaveBeenCalledWith("/sessions/ses_1");
    expect(tab.focus).toHaveBeenCalled();
    const empty = load([]);
    await empty.fire("notificationclick", click("//evil.example/x"));
    // "//host" would leave this origin, so it opens Home instead.
    expect(empty.scope.clients.openWindow).toHaveBeenCalledWith("/");
    const missing = load([]);
    await missing.fire("notificationclick", click(undefined));
    expect(missing.scope.clients.openWindow).toHaveBeenCalledWith("/");
  });
});

describe("the worker's lifecycle", () => {
  it("takes over at once", async () => {
    const { handlers, scope, fire } = load();
    handlers.get("install")();
    expect(scope.skipWaiting).toHaveBeenCalled();
    await fire("activate", {});
    expect(scope.clients.claim).toHaveBeenCalled();
  });
});
