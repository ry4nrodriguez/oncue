// The browser host with a real headless Chromium, against pages this test
// serves on loopback. Skipped unless `ONCUE_TEST_CHROMIUM_BIN` names a
// `chrome-headless-shell` of the build the pinned `playwright-core` drives.
// It shows the host's behaviour and the gate in front of Chromium on this
// machine as one user; the separate browser user and the sandbox's runtime
// are test C's to show.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { isJpeg } from "@oncue/protocol";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startGateProxy } from "./browser-gate";
import { type BrowserHost, createBrowserHost, fitting } from "./browser-host";
import type { HostAnswer, HostRequest } from "./browser-wire";

const executable = process.env.ONCUE_TEST_CHROMIUM_BIN;

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Home</title>
    <h1>Welcome</h1>
    <label>Name <input id="name"></label>
    <select id="pick" aria-label="Pick"><option value="a">A</option><option value="b">B</option></select>
    <button onclick="document.getElementById('out').textContent = 'Hello, ' + document.getElementById('name').value">Greet</button>
    <p id="out"></p>
    <a href="/second">Second</a>
    <button onclick="alert('careful')">Alert</button>
    <button onclick="document.getElementById('out').textContent = confirm('sure?') ? 'yes' : 'no'">Confirm</button>
    <div style="height: 3000px"></div><p>Bottom</p>
    <script>console.log("page says hi"); fetch("/missing");</script>`,
  "/second": "<!doctype html><title>Second</title><p>Second page</p>",
  "/to-metadata": "",
  "/slow": "",
  "/popups": `<!doctype html><title>Popups</title><script>for (let i = 0; i < 10; i++) window.open("/second");</script>`,
  "/probe": `<!doctype html><title>Probe</title><p id="r">waiting</p>
    <script>
      const port = new URLSearchParams(location.search).get("port");
      fetch("http://127.0.0.1:" + port + "/", { method: "POST", body: "{}" })
        .then(() => document.getElementById("r").textContent = "reached")
        .catch(() => document.getElementById("r").textContent = "blocked");
    </script>`,
};

let app: Server;
let appPort = 0;
let oncue: Server;
let oncuePort = 0;
let oncueHits = 0;
let host: BrowserHost;
let id = 0;
const logs: string[] = [];

function request(body: Record<string, unknown>): Promise<HostAnswer> {
  id += 1;
  return host.handle({ id, ...body } as HostRequest);
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

describe.skipIf(executable === undefined || executable === "")(
  "the browser host with Chromium",
  () => {
    beforeAll(async () => {
      app = createServer((incoming, response) => {
        const path = (incoming.url ?? "/").split("?")[0] as string;
        if (path === "/to-metadata") {
          response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end();
          return;
        }
        if (path === "/slow") {
          setTimeout(() => response.end("<title>Slow</title>late"), 3000);
          return;
        }
        const page = PAGES[path];
        if (page === undefined) {
          response.writeHead(404).end("missing");
          return;
        }
        response.writeHead(200, { "content-type": "text/html" }).end(page);
      });
      appPort = await listen(app);
      // Stands in for one of OnCue's own listeners.
      oncue = createServer((_incoming, response) => {
        oncueHits += 1;
        response.writeHead(200, { "access-control-allow-origin": "*" }).end("{}");
      });
      oncuePort = await listen(oncue);
      host = createBrowserHost({
        launch: (options) =>
          chromium.launch({
            executablePath: options.executablePath,
            args: [...options.args],
            chromiumSandbox: options.chromiumSandbox,
            headless: true,
          }),
        executablePath: executable as string,
        startGate: (rules, onRefusal) => startGateProxy({ rules, onRefusal }),
        log: (line) => logs.push(line),
      });
      await request({ op: "rules", oncuePorts: [oncuePort], refusedHosts: ["OnCue.Example"] });
    }, 60_000);

    afterAll(async () => {
      await host?.close();
      app?.close();
      oncue?.close();
    });

    it("opens the app on loopback and answers with a snapshot whose elements carry references", async () => {
      const opened = await request({
        op: "open",
        url: `http://localhost:${appPort}/`,
        viewport: { width: 1280, height: 800 },
        waitMs: 15_000,
      });
      expect(opened).toMatchObject({ ok: true, status: 200, loading: false, snapshot: 1 });
      expect(opened.page).toMatchObject({ title: "Home", tab: 0, tabs: 1 });
      expect(opened.content).toContain('heading "Welcome"');
      expect(opened.content).toMatch(/textbox "Name" \[ref=e\d+\]/);
      expect(host.sandboxed()).not.toBeNull();
      expect(logs.some((line) => line.startsWith("browser host: Chromium started"))).toBe(true);
    }, 30_000);

    it("acts on references, types, selects, and reads the result", async () => {
      const snapshot = (await request({ op: "read", what: "snapshot", ref: null, waitMs: 5000 }))
        .content as string;
      const ref = (label: string) => {
        const found = new RegExp(`${label}.*\\[ref=(e\\d+)\\]`).exec(snapshot);
        return found?.[1] as string;
      };
      const acted = await request({
        op: "act",
        actions: [
          { type: "type", ref: ref('textbox "Name"'), text: "Ada", submit: false },
          { type: "select", ref: ref('combobox "Pick"'), values: ["b"] },
          { type: "click", target: { kind: "ref", ref: ref('button "Greet"') } },
          { type: "hover", target: { kind: "point", x: 5, y: 5 } },
          { type: "scroll", ref: null, dx: 0, dy: 400 },
          { type: "press", key: "Tab", ref: null },
          { type: "wait", ms: null, text: "Hello, Ada" },
          { type: "wait", ms: 10, text: null },
        ],
        waitMs: 15_000,
      });
      expect(acted.steps.every((step) => step.ok)).toBe(true);
      expect(acted.steps).toHaveLength(8);
      expect(acted.snapshot).toBeGreaterThan(1);
      const text = await request({ op: "read", what: "text", ref: null, waitMs: 5000 });
      expect(text.content).toContain("Hello, Ada");
      const console = await request({ op: "read", what: "console", ref: null, waitMs: 5000 });
      expect(console.content).toContain("log: page says hi");
      const failed = await request({
        op: "read",
        what: "failed_requests",
        ref: null,
        waitMs: 5000,
      });
      expect(failed.content).toContain("/missing: 404");
    }, 30_000);

    it("stops at the first action that fails and names it", async () => {
      const acted = await request({
        op: "act",
        actions: [{ type: "click", target: { kind: "ref", ref: "e99999" } }, { type: "back" }],
        waitMs: 3000,
      });
      expect(acted.steps).toHaveLength(1);
      expect(acted.steps[0]).toMatchObject({ action: "click", ok: false });
      expect(acted.steps[0]?.error).toBeTruthy();
    }, 30_000);

    it("answers dialogs at once: an alert accepted, a confirm dismissed unless told otherwise", async () => {
      const snapshot = (await request({ op: "read", what: "snapshot", ref: null, waitMs: 5000 }))
        .content as string;
      const alert = /button "Alert" \[ref=(e\d+)\]/.exec(snapshot)?.[1] as string;
      const confirm = /button "Confirm" \[ref=(e\d+)\]/.exec(snapshot)?.[1] as string;
      const first = await request({
        op: "act",
        actions: [
          { type: "click", target: { kind: "ref", ref: alert } },
          { type: "click", target: { kind: "ref", ref: confirm } },
          { type: "dialog", accept: true, text: null },
          { type: "click", target: { kind: "ref", ref: confirm } },
        ],
        waitMs: 10_000,
      });
      expect(first.dialogs).toEqual([
        'alert "careful": accepted',
        'confirm "sure?": dismissed',
        'confirm "sure?": accepted',
      ]);
      const text = await request({ op: "read", what: "text", ref: null, waitMs: 5000 });
      expect(text.content).toContain("yes");
    }, 30_000);

    it("takes pictures as JPEG: the view, the full page within its bound, and one element", async () => {
      const view = await request({ op: "screenshot", ref: null, fullPage: false, waitMs: 10_000 });
      const bytes = Buffer.from(view.image as string, "base64");
      expect(isJpeg(bytes)).toBe(true);
      const full = await request({ op: "screenshot", ref: null, fullPage: true, waitMs: 10_000 });
      expect(Buffer.from(full.image as string, "base64").length).toBeGreaterThan(bytes.length / 2);
      const snapshot = (await request({ op: "read", what: "snapshot", ref: null, waitMs: 5000 }))
        .content as string;
      const heading = /heading "Welcome"[^\n]*\[ref=(e\d+)\]/.exec(snapshot)?.[1] as string;
      const one = await request({
        op: "screenshot",
        ref: heading,
        fullPage: false,
        waitMs: 10_000,
      });
      expect(isJpeg(Buffer.from(one.image as string, "base64"))).toBe(true);
      const missing = await request({
        op: "screenshot",
        ref: "e99999",
        fullPage: false,
        waitMs: 2000,
      });
      expect(missing.ok === false || missing.loading).toBe(true);
    }, 30_000);

    it("refuses OnCue's listener from a page's script, and says so", async () => {
      oncueHits = 0;
      await request({
        op: "open",
        url: `http://localhost:${appPort}/probe?port=${oncuePort}`,
        viewport: { width: 1280, height: 800 },
        waitMs: 15_000,
      });
      await request({
        op: "act",
        actions: [{ type: "wait", ms: null, text: "blocked" }],
        waitMs: 10_000,
      });
      const read = await request({ op: "read", what: "text", ref: null, waitMs: 5000 });
      expect(read.content).toContain("blocked");
      expect(oncueHits).toBe(0);
    }, 30_000);

    it("refuses a redirect to the metadata address, OnCue itself by name, and a low loopback port", async () => {
      const redirected = await request({
        op: "open",
        url: `http://localhost:${appPort}/to-metadata`,
        viewport: { width: 390, height: 844 },
        waitMs: 10_000,
      });
      expect(redirected.refusals).toContain("169.254.169.254:80 private_address");
      const own = await request({
        op: "open",
        url: "https://oncue.example/",
        viewport: { width: 1280, height: 800 },
        waitMs: 10_000,
      });
      expect(own.ok).toBe(false);
      expect(own.refusals).toContain("oncue.example:443 oncue_origin");
      const low = await request({
        op: "open",
        url: "http://127.0.0.1:1000/",
        viewport: { width: 1280, height: 800 },
        waitMs: 10_000,
      });
      // The gate's refusal page is not taken for the page asked for. Chromium
      // sometimes swaps it for its own error page, which fails the open too.
      expect(low.ok).toBe(false);
      expect(low.error).toMatch(/refused this address \(low_loopback_port\)|chrome-error/);
      expect(low.refusals).toContain("127.0.0.1:1000 low_loopback_port");
    }, 30_000);

    it("says a page is still loading when the wait runs out", async () => {
      const slow = await request({
        op: "open",
        url: `http://localhost:${appPort}/slow`,
        viewport: { width: 1280, height: 800 },
        waitMs: 500,
      });
      expect(slow.loading).toBe(true);
    }, 30_000);

    it("keeps tabs within the limit, and selects and closes them", async () => {
      await request({
        op: "open",
        url: `http://localhost:${appPort}/popups`,
        viewport: { width: 1280, height: 800 },
        waitMs: 10_000,
      });
      await new Promise((done) => setTimeout(done, 1000));
      const after = await request({ op: "read", what: "console", ref: null, waitMs: 2000 });
      expect(after.page?.tabs).toBeLessThanOrEqual(5);
      const opened = await request({
        op: "act",
        actions: [{ type: "tab", op: "new", url: `http://localhost:${appPort}/second` }],
        waitMs: 10_000,
      });
      expect(opened.steps[0]?.ok === false || opened.page?.title === "Second").toBe(true);
      const selected = await request({
        op: "act",
        actions: [{ type: "tab", op: "select", index: 0 }],
        waitMs: 10_000,
      });
      expect(selected.page?.tab).toBe(0);
      const missing = await request({
        op: "act",
        actions: [
          { type: "tab", op: "close", index: 4 },
          { type: "tab", op: "close", index: 4 },
        ],
        waitMs: 10_000,
      });
      expect(missing.steps.at(-1)).toMatchObject({ ok: false, error: "no tab with that index" });
      const navigated = await request({
        op: "act",
        actions: [{ type: "reload" }],
        waitMs: 10_000,
      });
      expect(navigated.steps[0]?.ok).toBe(true);
    }, 60_000);
  },
);

describe("the picture bound", () => {
  it("lowers the quality until a picture fits, and refuses one that never does", async () => {
    const qualities: number[] = [];
    const small = await fitting(async (quality) => {
      qualities.push(quality);
      return Buffer.alloc(quality === 40 ? 10 : 2 * 1024 * 1024);
    });
    expect(small.length).toBe(10);
    expect(qualities).toEqual([80, 60, 40]);
    await expect(fitting(async () => Buffer.alloc(2 * 1024 * 1024))).rejects.toThrow(
      "would be over",
    );
  });
});
