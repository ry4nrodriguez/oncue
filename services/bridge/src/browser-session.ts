/**
 * The bridge's side of the agent's browser (record 12): it starts the browser
 * host on first use, through the supervisor, as its own Unix user; holds the
 * one authenticated connection to it; runs one tool call at a time against
 * the per-run limits; and shapes each answer so that everything the page
 * supplied sits in a labelled, cleaned, redacted block. It stops the host
 * after `idleStopMs` without a call, and when the bridge stops.
 */

import { timingSafeEqual } from "node:crypto";
import { type AddressInfo, createServer, type Socket } from "node:net";
import {
  BROWSER_LIMITS,
  cleanLogTail,
  cleanUntrusted,
  isJpeg,
  SCREENSHOT_CONTENT_TYPE,
  screenshotLine,
  untrustedBlockOf,
} from "@oncue/protocol";
import { browserTarget } from "./browser-gate";
import { type BrowserCall, parseBrowserCall, VIEWPORTS } from "./browser-tool";
import {
  type HostAnswer,
  type HostRequest,
  MAX_HOST_LINE_BYTES,
  parseHostAnswer,
  parseHostHello,
} from "./browser-wire";
import type { ToolText } from "./tool-server";

/** Requests to the host without the id the link adds. */
type Unnumbered<T> = T extends { readonly id: number } ? Omit<T, "id"> : never;
export type HostCall = Unnumbered<HostRequest>;

export interface BrowserHostLink {
  request(call: HostCall, timeoutMs: number): Promise<HostAnswer>;
  /** Resolves when the connection has closed, for whatever reason. */
  readonly closed: Promise<void>;
  close(): void;
}

/** How long the host has to start Chromium's process and connect. */
export const HOST_CONNECT_TIMEOUT_MS = 30_000;
/** Beyond a call's own wait, how long the bridge waits for the host before it ends the browser. */
export const HOST_ANSWER_GRACE_MS = 10_000;

/** The first line a connection sends must be the host's hello, within this many bytes. */
const MAX_HELLO_BYTES = 4096;

function keysMatch(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Splits a socket's bytes into lines, ending the socket on one longer than `max`. */
function onLines(socket: Socket, max: number, each: (line: string) => void): void {
  let held = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    held = Buffer.concat([held, chunk]);
    let newline = held.indexOf(0x0a);
    while (newline !== -1) {
      const line = held.subarray(0, newline).toString("utf8");
      held = held.subarray(newline + 1);
      each(line);
      newline = held.indexOf(0x0a);
    }
    if (held.length > max) {
      socket.destroy();
    }
  });
}

/** A link over a connection that has already proved itself. */
export function hostLinkOver(socket: Socket): BrowserHostLink {
  let nextId = 1;
  let pending: {
    readonly id: number;
    readonly resolve: (answer: HostAnswer) => void;
    readonly reject: (error: Error) => void;
  } | null = null;
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  void closed.then(() => {
    pending?.reject(new Error("the browser host closed its connection"));
    pending = null;
  });
  onLines(socket, MAX_HOST_LINE_BYTES, (line) => {
    const answer = parseHostAnswer(line);
    if (answer === null || pending === null || answer.id !== pending.id) {
      // Not an answer to the one request outstanding: the host is not behaving.
      socket.destroy();
      return;
    }
    const settled = pending;
    pending = null;
    settled.resolve(answer);
  });
  socket.on("error", () => socket.destroy());
  return {
    closed,
    request(call, timeoutMs) {
      if (pending !== null || socket.destroyed) {
        return Promise.reject(new Error("the browser host is busy or gone"));
      }
      const id = nextId;
      nextId += 1;
      return new Promise<HostAnswer>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null;
          socket.destroy();
          reject(new Error("the browser host did not answer"));
        }, timeoutMs);
        pending = {
          id,
          resolve: (answer) => {
            clearTimeout(timer);
            resolve(answer);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
        socket.write(`${JSON.stringify({ ...call, id })}\n`);
      });
    },
    close: () => socket.destroy(),
  };
}

export interface HostListener {
  readonly port: number;
  /** The one connection that sent the right key, or null when none did in time. */
  readonly link: Promise<BrowserHostLink | null>;
  close(): void;
}

/**
 * A loopback listener that takes exactly one connection: the first whose
 * opening line is a hello with `key`. Any other connection is closed; the
 * listener closes once the host is in or the wait is over.
 */
export function openHostListener(key: string, timeoutMs: number): Promise<HostListener> {
  return new Promise((ready, fail) => {
    let settle!: (link: BrowserHostLink | null) => void;
    const link = new Promise<BrowserHostLink | null>((resolve) => {
      settle = resolve;
    });
    const server = createServer((socket) => {
      let seen = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        seen = Buffer.concat([seen, chunk]);
        const newline = seen.indexOf(0x0a);
        if (newline === -1) {
          if (seen.length > MAX_HELLO_BYTES) {
            socket.destroy();
          }
          return;
        }
        socket.off("data", onData);
        const hello = parseHostHello(seen.subarray(0, newline).toString("utf8"));
        if (hello === null || !keysMatch(hello.key, key)) {
          socket.destroy();
          return;
        }
        const rest = seen.subarray(newline + 1);
        clearTimeout(timer);
        server.close();
        const made = hostLinkOver(socket);
        if (rest.length > 0) {
          socket.emit("data", rest);
        }
        settle(made);
      };
      socket.on("data", onData);
      socket.on("error", () => socket.destroy());
    });
    const timer = setTimeout(() => {
      server.close();
      settle(null);
    }, timeoutMs);
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      ready({
        port: (server.address() as AddressInfo).port,
        link,
        close: () => {
          clearTimeout(timer);
          server.close();
          settle(null);
        },
      });
    });
  });
}

export interface BrowserRules {
  readonly oncuePorts: readonly number[];
  readonly refusedHosts: readonly string[];
}

export interface BrowserSessionDeps {
  /** A listener the host can dial, with the key it must send. */
  readonly openListener: (key: string) => Promise<HostListener>;
  /** Asks the supervisor to start the host as `oncue-browser`; a reason when it would not. */
  readonly startHost: (port: number, key: string) => Promise<string | null>;
  readonly stopHost: () => Promise<void>;
  readonly newKey: () => string;
  readonly newNonce: () => string;
  /** OnCue's loopback ports, the listener's included, and its own public host. */
  readonly rules: () => BrowserRules;
  readonly runId: () => string | null;
  /** Whether the run's model takes pictures. */
  readonly modelSeesImages: () => boolean;
  /** Declares a picture as an artifact; its id, or null when it was not saved. */
  readonly saveScreenshot: (bytes: Buffer) => string | null;
  readonly redact: (text: string) => string;
  readonly setTimer: (run: () => void, ms: number) => () => void;
  readonly log: (line: string) => void;
}

export interface BrowserSession {
  /** One browser tool call by its bare name. Never throws. */
  call(name: string, args: unknown): Promise<ToolText>;
  /** The listener's port while it is open, so it is counted among OnCue's own. */
  ports(): readonly number[];
  /** Sends the current rules to a running host, as the bridge's ports change. */
  pushRules(): void;
  stop(): Promise<void>;
}

interface RunCounts {
  readonly runId: string | null;
  calls: number;
  saved: number;
  shown: number;
}

function text(lines: readonly string[], isError: boolean): ToolText {
  return { text: lines.join("\n"), isError };
}

export function createBrowserSession(deps: BrowserSessionDeps): BrowserSession {
  let link: BrowserHostLink | null = null;
  let listenerPort: number | null = null;
  let counts: RunCounts = { runId: null, calls: 0, saved: 0, shown: 0 };
  let lastSnapshot: number | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let cancelIdle: (() => void) | null = null;

  function rulesCall(): HostCall {
    const rules = deps.rules();
    return {
      op: "rules",
      // The listener has closed by the time the host takes rules.
      oncuePorts: [...rules.oncuePorts],
      refusedHosts: [...rules.refusedHosts],
    };
  }

  async function ensureHost(): Promise<BrowserHostLink | string> {
    if (link !== null) {
      return link;
    }
    const key = deps.newKey();
    const listener = await deps.openListener(key);
    listenerPort = listener.port;
    const refusal = await deps.startHost(listener.port, key);
    if (refusal !== null) {
      listener.close();
      listenerPort = null;
      return refusal;
    }
    const made = await listener.link;
    listenerPort = null;
    if (made === null) {
      await deps.stopHost();
      return "the browser did not start in time";
    }
    link = made;
    void made.closed.then(() => {
      // The host went away on its own: end what is left of it, so the next
      // call starts a fresh one rather than finding this one still running.
      if (link === made) {
        link = null;
        lastSnapshot = null;
        void deps.stopHost();
      }
    });
    deps.log("bridge: the agent's browser started");
    return made;
  }

  async function stop(): Promise<void> {
    cancelIdle?.();
    cancelIdle = null;
    const running = link;
    link = null;
    lastSnapshot = null;
    if (running !== null) {
      running.close();
      await deps.stopHost();
      deps.log("bridge: the agent's browser stopped");
    }
  }

  function armIdle(): void {
    cancelIdle?.();
    cancelIdle = deps.setTimer(() => {
      cancelIdle = null;
      void stop();
    }, BROWSER_LIMITS.idleStopMs);
  }

  function clean(value: string, max: number): string {
    return cleanUntrusted(deps.redact(value), max);
  }

  /** The answer the model gets: OnCue's facts, then everything the page supplied in a block. */
  function shaped(
    call: BrowserCall,
    answer: HostAnswer,
    notes: readonly string[],
    first: string | null,
  ): string {
    const nonce = deps.newNonce();
    const content =
      answer.content === null
        ? ""
        : call.tool === "read" && (call.what === "console" || call.what === "failed_requests")
          ? cleanLogTail(deps.redact(answer.content), BROWSER_LIMITS.logChars)
          : clean(answer.content, BROWSER_LIMITS.textChars);
    const facts: Record<string, unknown> = {
      action: call.tool,
      ok: answer.ok && answer.steps.every((step) => step.ok),
    };
    if (answer.status !== null) {
      facts.status = answer.status;
    }
    if (answer.loading) {
      facts.loading = true;
    }
    if (answer.snapshot !== null) {
      facts.snapshot = answer.snapshot;
    }
    if (answer.page !== null) {
      facts.tab = answer.page.tab;
      facts.tabs = answer.page.tabs;
    }
    if (answer.steps.length > 0) {
      facts.steps = answer.steps.map((step) => ({ action: step.action, ok: step.ok }));
    }
    if (notes.length > 0) {
      facts.notes = notes;
    }
    const page: Record<string, unknown> = {
      url: answer.page === null ? null : clean(answer.page.url, 2048),
      title: answer.page === null ? null : clean(answer.page.title, 300),
    };
    if (content !== "") {
      page.content = untrustedBlockOf("page", content, nonce);
    }
    const errors = [
      ...(answer.error === null ? [] : [answer.error]),
      ...answer.steps.flatMap((step) =>
        step.error === null ? [] : [`${step.action}: ${step.error}`],
      ),
    ];
    if (errors.length > 0) {
      page.errors = errors.map((error) => clean(error, 500));
    }
    if (answer.dialogs.length > 0) {
      page.dialogs = answer.dialogs.map((dialog) => clean(dialog, 600));
    }
    if (answer.refusals.length > 0) {
      page.blocked = answer.refusals.map((refusal) => clean(refusal, 300));
    }
    const body = JSON.stringify({ oncue: facts, untrusted_page: page });
    return first === null ? body : `${first}\n${body}`;
  }

  async function run(call: BrowserCall): Promise<ToolText> {
    const notes: string[] = [];
    let request: HostCall;
    const waitMs = BROWSER_LIMITS.callWaitMs;
    switch (call.tool) {
      case "open": {
        const target = browserTarget(call.url);
        if (!target.ok) {
          return text([target.why], true);
        }
        if (target.upgraded) {
          notes.push(
            "Opened over https: plain http reaches nothing outside this machine from the sandbox.",
          );
        }
        request = { op: "open", url: target.url, viewport: VIEWPORTS[call.viewport], waitMs };
        break;
      }
      case "act":
        request = { op: "act", actions: call.actions, waitMs };
        break;
      case "read":
        request = { op: "read", what: call.what, ref: call.ref, waitMs };
        break;
      case "screenshot":
        if (counts.saved >= BROWSER_LIMITS.picturesSavedPerRun) {
          return text(
            [
              `Not taken: this run has saved ${BROWSER_LIMITS.picturesSavedPerRun} pictures, the most one run may. Use browser_read instead.`,
            ],
            true,
          );
        }
        request = { op: "screenshot", ref: call.ref, fullPage: call.fullPage, waitMs };
        break;
    }
    const host = await ensureHost();
    if (typeof host === "string") {
      return text([`Not done: OnCue's browser is not available here (${host}).`], true);
    }
    let answer: HostAnswer;
    try {
      // OnCue's ports change as terminals open and harnesses restart; the
      // gate gets the current list before every call.
      await host.request(rulesCall(), HOST_ANSWER_GRACE_MS);
      answer = await host.request(request, waitMs + HOST_ANSWER_GRACE_MS);
    } catch {
      await stop();
      return text(
        [
          "Not done: OnCue's browser stopped answering, so it was stopped. The next call starts it again, on a blank page.",
        ],
        true,
      );
    }
    if (answer.snapshot !== null) {
      lastSnapshot = answer.snapshot;
    }
    if (answer.loading) {
      notes.push(
        `The page was still loading after ${waitMs / 1000} seconds; call browser_read to look again.`,
      );
    }
    if (answer.refusals.length > 0) {
      notes.push(
        "OnCue's browser refused some connections, listed in untrusted_page.blocked: OnCue's own ports, private addresses, and OnCue itself are never reached, and other hosts follow this session's network setting.",
      );
    }
    let first: string | null = null;
    let image: ToolText["image"];
    if (call.tool === "screenshot" && answer.ok) {
      const bytes = answer.image === null ? null : Buffer.from(answer.image, "base64");
      if (bytes === null || !isJpeg(bytes) || bytes.length > BROWSER_LIMITS.pictureMaxBytes) {
        return text(["Not taken: the browser did not return a picture."], true);
      }
      const artifactId = deps.saveScreenshot(bytes);
      if (artifactId === null) {
        notes.push("The picture could not be saved in the session.");
      } else {
        counts.saved += 1;
        first = screenshotLine(artifactId);
      }
      if (!call.showModel) {
        notes.push("Not shown to you, as you asked.");
      } else if (!deps.modelSeesImages()) {
        notes.push("This run's model does not take pictures; use browser_read to read the page.");
      } else if (counts.shown >= BROWSER_LIMITS.picturesShownPerRun) {
        notes.push(
          `Not shown to you: this run has shown you ${BROWSER_LIMITS.picturesShownPerRun} pictures. Use browser_read to read the page.`,
        );
      } else {
        counts.shown += 1;
        image = { data: bytes.toString("base64"), mimeType: SCREENSHOT_CONTENT_TYPE };
      }
    }
    const shapedText = shaped(call, answer, notes, first);
    return image === undefined
      ? text([shapedText], !answer.ok)
      : { text: shapedText, isError: !answer.ok, image };
  }

  return {
    call(name, args) {
      const parsed = parseBrowserCall(name, args);
      if (!parsed.ok) {
        return Promise.resolve(text([parsed.why], true));
      }
      const runId = deps.runId();
      if (runId === null) {
        return Promise.resolve(text(["Not done: OnCue's browser works only during a run."], true));
      }
      const result = chain.then(async () => {
        if (counts.runId !== runId) {
          counts = { runId, calls: 0, saved: 0, shown: 0 };
        }
        if (counts.calls >= BROWSER_LIMITS.callsPerRun) {
          return text(
            [
              `Not done: this run has made ${BROWSER_LIMITS.callsPerRun} browser calls, the most one run may.`,
            ],
            true,
          );
        }
        const call = parsed.call;
        if (
          call.tool !== "open" &&
          call.snapshot !== null &&
          lastSnapshot !== null &&
          call.snapshot !== lastSnapshot
        ) {
          return text(
            [
              `Not done: references from snapshot ${call.snapshot} are out of date; the latest is ${lastSnapshot}. Call browser_read for a fresh snapshot.`,
            ],
            true,
          );
        }
        counts.calls += 1;
        armIdle();
        try {
          return await run(call);
        } catch (error) {
          deps.log(
            `bridge: a browser call failed: ${error instanceof Error ? error.message : "unknown"}`,
          );
          return text(["Not done: OnCue's browser failed."], true);
        }
      });
      // `result` never rejects: every failure inside is answered as text.
      chain = result;
      return result;
    },
    ports: () => (listenerPort === null ? [] : [listenerPort]),
    pushRules() {
      const running = link;
      if (running !== null) {
        chain = chain
          .then(() => running.request(rulesCall(), HOST_ANSWER_GRACE_MS))
          .catch(() => {});
      }
    },
    stop,
  };
}
