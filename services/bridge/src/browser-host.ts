/**
 * The agent's browser host: the process that runs Chromium through
 * `playwright-core`, as its own Unix user (`oncue-browser`, record 02), so a
 * page that breaks Chromium gets neither the agent's secrets nor the bridge's
 * credentials. It runs the address gate (`browser-gate.ts`) in front of
 * Chromium and answers the bridge's requests (`browser-wire.ts`) one at a
 * time. It holds no credential but the key that proves it to the bridge.
 *
 * Chromium is started over a pipe, never a debugging port, with a temporary
 * profile outside the work tree, so no other process can drive it and no
 * snapshot of the workspace carries its cookies.
 */

import { BROWSER_LIMITS } from "@oncue/protocol";
import type { Browser, BrowserContext, Dialog, Page } from "playwright-core";
import {
  GATE_REFUSED_HEADER,
  type GateProxy,
  type GateRefusal,
  type GateRules,
} from "./browser-gate";
import type { BrowserAction, Target } from "./browser-tool";
import {
  type HostAnswer,
  type HostPage,
  type HostRequest,
  type HostStep,
  MAX_HOST_CONTENT_CHARS,
} from "./browser-wire";

/** Chromium's flags beside the proxy: no QUIC or direct WebRTC, which would go around the gate. */
export function chromiumArgs(proxyPort: number): string[] {
  return [
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    // Loopback goes through the proxy too, so the gate sees the app's ports.
    "--proxy-bypass-list=<-loopback>",
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--no-first-run",
    "--no-default-browser-check",
  ];
}

/**
 * Whether to try Chromium's own sandbox first. It needs user namespaces, which
 * the sandbox's runtime may not allow (to measure); without them the launch
 * fails and the host starts Chromium with `--no-sandbox` instead, the way the
 * provider's own browser example does.
 */
export const TRY_CHROMIUM_SANDBOX = true;

export interface LaunchOptions {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly chromiumSandbox: boolean;
}

export interface BrowserHostDeps {
  /** `chromium.launch` from `playwright-core`. */
  readonly launch: (options: LaunchOptions) => Promise<Browser>;
  readonly executablePath: string;
  /** Starts the gate with the host's rules; the host updates the rules the bridge pushes. */
  readonly startGate: (
    rules: () => GateRules,
    onRefusal: (host: string, port: number, reason: GateRefusal) => void,
  ) => Promise<GateProxy>;
  readonly log: (line: string) => void;
}

/** Bounds one ring of log lines. */
function pushBounded(ring: string[], line: string): void {
  ring.push(line.length > 1000 ? `${line.slice(0, 1000)}…` : line);
  if (ring.length > BROWSER_LIMITS.logLines) {
    ring.shift();
  }
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split("\n", 1)[0] as string).slice(0, 500);
}

/** Lower quality until the picture fits; one that will not fit is refused. */
export async function fitting(take: (quality: number) => Promise<Buffer>): Promise<Buffer> {
  for (const quality of [BROWSER_LIMITS.jpegQuality, 60, 40]) {
    const bytes = await take(quality);
    if (bytes.length <= BROWSER_LIMITS.pictureMaxBytes) {
      return bytes;
    }
  }
  throw new Error(`the picture would be over ${BROWSER_LIMITS.pictureMaxBytes} bytes`);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function answer(id: number, fields: Partial<Omit<HostAnswer, "id">>): HostAnswer {
  return {
    id,
    ok: fields.ok ?? true,
    error: fields.error ?? null,
    page: fields.page ?? null,
    status: fields.status ?? null,
    loading: fields.loading ?? false,
    content: fields.content ?? null,
    snapshot: fields.snapshot ?? null,
    steps: fields.steps ?? [],
    image: fields.image ?? null,
    refusals: fields.refusals ?? [],
    dialogs: fields.dialogs ?? [],
  };
}

export interface BrowserHost {
  handle(request: HostRequest): Promise<HostAnswer>;
  /** Whether Chromium's sandbox is on; null before the first launch. */
  sandboxed(): boolean | null;
  close(): Promise<void>;
}

export function createBrowserHost(deps: BrowserHostDeps): BrowserHost {
  let rules: GateRules = { oncuePorts: new Set(), refusedHosts: new Set() };
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let gate: GateProxy | null = null;
  let sandboxed: boolean | null = null;
  let current = 0;
  let snapshotNumber = 0;
  const consoleLines: string[] = [];
  const failedRequests: string[] = [];
  let refusals: string[] = [];
  let dialogs: string[] = [];
  let nextDialog: { readonly accept: boolean; readonly text: string | null } | null = null;

  function watch(page: Page): void {
    page.on("console", (message) => {
      pushBounded(consoleLines, `${message.type()}: ${message.text()}`);
    });
    page.on("pageerror", (error) => pushBounded(consoleLines, `error: ${firstLine(error)}`));
    page.on("requestfailed", (request) => {
      pushBounded(
        failedRequests,
        `${request.method()} ${request.url()}: ${request.failure()?.errorText ?? "failed"}`,
      );
    });
    page.on("response", (response) => {
      if (response.status() >= 400) {
        pushBounded(
          failedRequests,
          `${response.request().method()} ${response.url()}: ${response.status()}`,
        );
      }
    });
    page.on("dialog", (dialog: Dialog) => {
      // Answered at once, so no dialog ever holds an action until the call's wait runs out.
      const choice = nextDialog ?? { accept: dialog.type() === "alert", text: null };
      nextDialog = null;
      dialogs.push(
        `${dialog.type()} "${dialog.message().slice(0, 500)}": ${choice.accept ? "accepted" : "dismissed"}`,
      );
      if (dialogs.length > BROWSER_LIMITS.logLines) {
        dialogs.shift();
      }
      void (choice.accept ? dialog.accept(choice.text ?? undefined) : dialog.dismiss()).catch(
        () => {},
      );
    });
  }

  async function ensureContext(): Promise<BrowserContext> {
    if (context !== null) {
      return context;
    }
    if (gate === null) {
      gate = await deps.startGate(
        () => rules,
        (host, port, reason) => {
          refusals.push(`${host}:${port} ${reason}`);
          if (refusals.length > BROWSER_LIMITS.logLines) {
            refusals.shift();
          }
        },
      );
    }
    const args = chromiumArgs(gate.port);
    if (browser === null) {
      if (TRY_CHROMIUM_SANDBOX) {
        try {
          browser = await deps.launch({
            executablePath: deps.executablePath,
            args,
            chromiumSandbox: true,
          });
          sandboxed = true;
        } catch (error) {
          deps.log(`browser host: Chromium's sandbox did not start (${firstLine(error)})`);
        }
      }
      if (browser === null) {
        browser = await deps.launch({
          executablePath: deps.executablePath,
          args,
          chromiumSandbox: false,
        });
        sandboxed = false;
      }
      deps.log(`browser host: Chromium started, its own sandbox ${sandboxed ? "on" : "off"}`);
    }
    const made = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: false,
      serviceWorkers: "block",
      locale: "en-US",
    });
    made.on("page", (page) => {
      if (made.pages().length > BROWSER_LIMITS.tabs) {
        // A popup past the tab limit is closed, so a page cannot open windows without end.
        void page.close().catch(() => {});
        return;
      }
      watch(page);
    });
    context = made;
    return made;
  }

  async function currentPage(): Promise<Page> {
    const made = await ensureContext();
    const pages = made.pages();
    if (pages.length === 0) {
      current = 0;
      return made.newPage();
    }
    current = Math.min(current, pages.length - 1);
    return pages[current] as Page;
  }

  async function pageFacts(page: Page): Promise<HostPage> {
    let title = "";
    try {
      title = await page.title();
    } catch {
      // A page mid-navigation has no title yet.
    }
    return {
      url: page.url(),
      title,
      tab: current,
      tabs: context?.pages().length ?? 0,
    };
  }

  async function snapshot(page: Page, timeout: number): Promise<string> {
    const text = await page.ariaSnapshot({ mode: "ai", timeout: Math.max(1000, timeout) });
    snapshotNumber += 1;
    return text.slice(0, MAX_HOST_CONTENT_CHARS);
  }

  /** What every answer carries: the page, and what happened since the last one. */
  function drained(): Pick<HostAnswer, "refusals" | "dialogs"> {
    const out = { refusals, dialogs };
    refusals = [];
    dialogs = [];
    return out;
  }

  function locate(page: Page, ref: string) {
    return page.getByRef(ref);
  }

  async function act(
    page: Page,
    action: BrowserAction,
    deadline: number,
  ): Promise<{ page: Page; step: HostStep }> {
    const timeout = Math.max(500, deadline - Date.now());
    const done = (next: Page = page) => ({
      page: next,
      step: { action: action.type, ok: true, error: null },
    });
    const at = (target: Target) =>
      target.kind === "ref"
        ? { locator: locate(page, target.ref), x: 0, y: 0 }
        : { locator: null, x: target.x, y: target.y };
    switch (action.type) {
      case "click": {
        const where = at(action.target);
        if (where.locator !== null) {
          await where.locator.click({ timeout });
        } else {
          await page.mouse.click(where.x, where.y);
        }
        return done();
      }
      case "hover": {
        const where = at(action.target);
        if (where.locator !== null) {
          await where.locator.hover({ timeout });
        } else {
          await page.mouse.move(where.x, where.y);
        }
        return done();
      }
      case "type": {
        const field = locate(page, action.ref);
        await field.fill(action.text, { timeout });
        if (action.submit) {
          await field.press("Enter", { timeout });
        }
        return done();
      }
      case "press":
        if (action.ref !== null) {
          await locate(page, action.ref).press(action.key, { timeout });
        } else {
          await page.keyboard.press(action.key);
        }
        return done();
      case "select":
        await locate(page, action.ref).selectOption([...action.values], { timeout });
        return done();
      case "scroll":
        if (action.ref !== null) {
          await locate(page, action.ref).scrollIntoViewIfNeeded({ timeout });
        }
        if (action.dx !== 0 || action.dy !== 0) {
          await page.mouse.wheel(action.dx, action.dy);
        }
        return done();
      case "wait":
        if (action.text !== null) {
          await page
            .getByText(action.text)
            .first()
            .waitFor({ timeout: Math.min(timeout, BROWSER_LIMITS.callWaitMs) });
        } else {
          await page.waitForTimeout(Math.min(action.ms ?? 0, timeout));
        }
        return done();
      case "back":
        await page.goBack({ timeout, waitUntil: "domcontentloaded" });
        return done();
      case "forward":
        await page.goForward({ timeout, waitUntil: "domcontentloaded" });
        return done();
      case "reload":
        await page.reload({ timeout, waitUntil: "domcontentloaded" });
        return done();
      case "dialog":
        nextDialog = { accept: action.accept, text: action.text };
        return done();
      case "tab": {
        const made = await ensureContext();
        if (action.op === "new") {
          if (made.pages().length >= BROWSER_LIMITS.tabs) {
            return {
              page,
              step: { action: "tab", ok: false, error: `at most ${BROWSER_LIMITS.tabs} tabs` },
            };
          }
          const opened = await made.newPage();
          current = made.pages().indexOf(opened);
          if (action.url !== null) {
            await opened.goto(action.url, { timeout, waitUntil: "domcontentloaded" });
          }
          return done(opened);
        }
        const pages = made.pages();
        const chosen = pages[action.index];
        if (chosen === undefined) {
          return { page, step: { action: "tab", ok: false, error: "no tab with that index" } };
        }
        if (action.op === "select") {
          current = action.index;
          await chosen.bringToFront();
          return done(chosen);
        }
        await chosen.close();
        current = Math.max(0, Math.min(current, made.pages().length - 1));
        return done(await currentPage());
      }
    }
  }

  async function picture(page: Page, ref: string | null, fullPage: boolean, timeout: number) {
    const options = { type: "jpeg", timeout, scale: "css", animations: "disabled" } as const;
    if (ref !== null) {
      // Playwright scrolls the element into view and takes just its box; the
      // byte bound below still applies, through the qualities.
      const element = locate(page, ref);
      return fitting((quality) => element.screenshot({ ...options, quality }));
    }
    let clip: { x: number; y: number; width: number; height: number } | undefined;
    if (fullPage) {
      const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
      // The page's own script can lie about its height; the clip bounds it either way.
      const height = await page
        .evaluate(
          () =>
            (globalThis as unknown as { document: { documentElement: { scrollHeight: number } } })
              .document.documentElement.scrollHeight,
        )
        .catch(() => viewport.height);
      clip = {
        x: 0,
        y: 0,
        width: Math.min(viewport.width, BROWSER_LIMITS.pictureMaxWidth),
        height: Math.max(
          1,
          Math.min(Number(height) || viewport.height, BROWSER_LIMITS.pictureMaxHeight),
        ),
      };
    }
    return fitting((quality) =>
      page.screenshot({
        ...options,
        quality,
        ...(clip === undefined ? {} : { clip, fullPage: true }),
      }),
    );
  }

  async function handle(request: HostRequest): Promise<HostAnswer> {
    if (request.op === "rules") {
      rules = {
        oncuePorts: new Set(request.oncuePorts),
        refusedHosts: new Set(request.refusedHosts.map((host) => host.toLowerCase())),
      };
      return answer(request.id, {});
    }
    const deadline = Date.now() + request.waitMs;
    let page = await currentPage();
    try {
      switch (request.op) {
        case "open": {
          await page.setViewportSize(request.viewport);
          let status: number | null = null;
          try {
            const response = await page.goto(request.url, {
              timeout: request.waitMs,
              waitUntil: "domcontentloaded",
            });
            status = response?.status() ?? null;
            // The gate's own refusal page is not the page asked for.
            const refused = response?.headers()[GATE_REFUSED_HEADER];
            if (refused !== undefined) {
              return answer(request.id, {
                ok: false,
                error: `OnCue's browser refused this address (${refused})`,
                page: await pageFacts(page),
                ...drained(),
              });
            }
          } catch (error) {
            if (isTimeout(error)) {
              return answer(request.id, {
                page: await pageFacts(page),
                loading: true,
                ...drained(),
              });
            }
            throw error;
          }
          const content = await snapshot(page, deadline - Date.now());
          return answer(request.id, {
            page: await pageFacts(page),
            status,
            content,
            snapshot: snapshotNumber,
            ...drained(),
          });
        }
        case "act": {
          const steps: HostStep[] = [];
          for (const action of request.actions) {
            try {
              const result = await act(page, action, deadline);
              page = result.page;
              steps.push(result.step);
              if (!result.step.ok) {
                break;
              }
            } catch (error) {
              steps.push({ action: action.type, ok: false, error: firstLine(error) });
              break;
            }
          }
          let content: string | null = null;
          let loading = false;
          try {
            content = await snapshot(page, deadline - Date.now());
          } catch (error) {
            if (!isTimeout(error)) {
              throw error;
            }
            loading = true;
          }
          return answer(request.id, {
            page: await pageFacts(page),
            steps,
            content,
            loading,
            snapshot: content === null ? null : snapshotNumber,
            ...drained(),
          });
        }
        case "read": {
          const timeout = Math.max(1000, deadline - Date.now());
          let content: string;
          let number: number | null = null;
          switch (request.what) {
            case "snapshot":
              content =
                request.ref === null
                  ? await snapshot(page, timeout)
                  : (await locate(page, request.ref).ariaSnapshot({ mode: "ai", timeout })).slice(
                      0,
                      MAX_HOST_CONTENT_CHARS,
                    );
              number = request.ref === null ? snapshotNumber : null;
              break;
            case "text":
              content = (
                await (request.ref === null
                  ? page.locator("body")
                  : locate(page, request.ref)
                ).innerText({ timeout })
              ).slice(0, MAX_HOST_CONTENT_CHARS);
              break;
            case "console":
              content = consoleLines.join("\n");
              break;
            case "failed_requests":
              content = failedRequests.join("\n");
              break;
          }
          return answer(request.id, {
            page: await pageFacts(page),
            content,
            snapshot: number,
            ...drained(),
          });
        }
        case "screenshot": {
          const bytes = await picture(
            page,
            request.ref,
            request.fullPage,
            Math.max(1000, deadline - Date.now()),
          );
          return answer(request.id, {
            page: await pageFacts(page),
            image: Buffer.from(bytes).toString("base64"),
            ...drained(),
          });
        }
      }
    } catch (error) {
      if (isTimeout(error)) {
        return answer(request.id, { page: await pageFacts(page), loading: true, ...drained() });
      }
      return answer(request.id, {
        ok: false,
        error: firstLine(error),
        page: await pageFacts(page),
        ...drained(),
      });
    }
  }

  return {
    handle,
    sandboxed: () => sandboxed,
    async close() {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      await gate?.close();
      context = null;
      browser = null;
      gate = null;
    },
  };
}
