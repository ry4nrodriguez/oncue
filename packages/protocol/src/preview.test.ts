import { describe, expect, it } from "vitest";
import {
  BRIDGE_PREVIEW_FRAME_PREFIX,
  encodePreviewFrame,
  encodeToBridgePreview,
  isFrameAncestor,
  isPreviewPath,
  isTicketHash,
  PREVIEW_FRAME_PREFIX,
  PREVIEW_LIMITS,
  parseBridgePreviewFrame,
  parseToBridgePreview,
  type ToBridgePreview,
} from "./preview";
import { makeCommittedEvent } from "./testing";
import { applyEvent, emptyView } from "./view";

const HASH = "ab".repeat(32);

const TICKET: ToBridgePreview = {
  action: "ticket",
  generation: 3,
  ticketHash: HASH,
  mode: "frame",
  path: "/",
  ttlMs: 60_000,
  frameAncestor: "https://oncue.example",
};

describe("preview frame prefixes", () => {
  it("every encoded frame starts with its prefix, so the object can route it unread", () => {
    expect(encodeToBridgePreview(TICKET).startsWith(BRIDGE_PREVIEW_FRAME_PREFIX)).toBe(true);
    for (const frame of [
      { type: "preview.activity" } as const,
      { type: "preview.ticket", ticketHash: HASH, outcome: "held" } as const,
      {
        type: "preview.ticket",
        ticketHash: HASH,
        outcome: "refused",
        reason: "wrong_generation",
      } as const,
    ]) {
      const encoded = encodePreviewFrame(frame);
      expect(encoded.startsWith(PREVIEW_FRAME_PREFIX)).toBe(true);
      expect(parseBridgePreviewFrame(encoded)).toEqual(frame);
    }
  });
});

describe("isTicketHash", () => {
  it("accepts 64 lowercase hex characters only", () => {
    expect(isTicketHash(HASH)).toBe(true);
    expect(isTicketHash(HASH.toUpperCase())).toBe(false);
    expect(isTicketHash(HASH.slice(1))).toBe(false);
    expect(isTicketHash(7)).toBe(false);
  });
});

describe("isPreviewPath", () => {
  it("accepts absolute, printable paths", () => {
    expect(isPreviewPath("/")).toBe(true);
    expect(isPreviewPath("/about?x=1#top")).toBe(true);
  });

  it("refuses what a browser could read as another origin or header", () => {
    for (const path of [
      "about",
      "//evil.example/",
      "/a\\b",
      "/a b",
      "/a\r\nSet-Cookie: x",
      "/\u0000",
      "/é",
      "",
    ]) {
      expect(isPreviewPath(path)).toBe(false);
    }
    expect(isPreviewPath(42)).toBe(false);
  });

  it("refuses a path longer than the limit", () => {
    expect(isPreviewPath(`/${"a".repeat(PREVIEW_LIMITS.maxPathBytes - 1)}`)).toBe(true);
    expect(isPreviewPath(`/${"a".repeat(PREVIEW_LIMITS.maxPathBytes)}`)).toBe(false);
  });
});

describe("isFrameAncestor", () => {
  it("accepts an https origin and a loopback http origin", () => {
    expect(isFrameAncestor("https://oncue.example")).toBe(true);
    expect(isFrameAncestor("https://oncue.example:8443")).toBe(true);
    expect(isFrameAncestor("http://localhost:6873")).toBe(true);
    expect(isFrameAncestor("http://127.0.0.1:6873")).toBe(true);
  });

  it("refuses anything with a path, another scheme, or a non-loopback http host", () => {
    for (const origin of [
      "https://oncue.example/",
      "https://ONCUE.example",
      "http://oncue.example",
      "http://localhost",
      "javascript:alert(1)",
      "https://a b",
      `https://${"a".repeat(300)}`,
    ]) {
      expect(isFrameAncestor(origin)).toBe(false);
    }
    expect(isFrameAncestor(null)).toBe(false);
  });
});

describe("parseBridgePreviewFrame", () => {
  it("refuses what is not a frame object", () => {
    expect(parseBridgePreviewFrame("not json")).toBeNull();
    expect(parseBridgePreviewFrame("[]")).toBeNull();
    expect(parseBridgePreviewFrame("null")).toBeNull();
    expect(parseBridgePreviewFrame(JSON.stringify({ type: "preview.other" }))).toBeNull();
    expect(
      parseBridgePreviewFrame(JSON.stringify({ type: "preview.activity", pad: "x".repeat(5000) })),
    ).toBeNull();
  });

  it("refuses a ticket answer with a bad hash, outcome, or reason", () => {
    expect(
      parseBridgePreviewFrame(
        JSON.stringify({ type: "preview.ticket", ticketHash: "x", outcome: "held" }),
      ),
    ).toBeNull();
    expect(
      parseBridgePreviewFrame(
        JSON.stringify({ type: "preview.ticket", ticketHash: HASH, outcome: "maybe" }),
      ),
    ).toBeNull();
    expect(
      parseBridgePreviewFrame(
        JSON.stringify({
          type: "preview.ticket",
          ticketHash: HASH,
          outcome: "refused",
          reason: "because",
        }),
      ),
    ).toBeNull();
    expect(
      parseBridgePreviewFrame(
        JSON.stringify({ type: "preview.ticket", ticketHash: HASH, outcome: "refused", reason: 1 }),
      ),
    ).toBeNull();
  });

  it("drops fields a peer added", () => {
    expect(
      parseBridgePreviewFrame(JSON.stringify({ type: "preview.activity", extra: true })),
    ).toEqual({ type: "preview.activity" });
  });
});

describe("parseToBridgePreview", () => {
  it("round-trips a ticket", () => {
    expect(parseToBridgePreview(JSON.parse(encodeToBridgePreview(TICKET)))).toEqual(TICKET);
  });

  it("refuses non-objects and other types or actions", () => {
    expect(parseToBridgePreview(null)).toBeNull();
    expect(parseToBridgePreview("x")).toBeNull();
    expect(parseToBridgePreview([])).toBeNull();
    expect(parseToBridgePreview({ ...TICKET, type: "bridge.terminal" })).toBeNull();
    expect(
      parseToBridgePreview({ ...TICKET, type: "bridge.preview", action: "revoke" }),
    ).toBeNull();
  });

  it.each([
    ["generation", -1],
    ["generation", 1.5],
    ["ticketHash", "nope"],
    ["mode", "window"],
    ["path", "//evil"],
    ["ttlMs", "60000"],
    ["ttlMs", 0],
    ["ttlMs", 1.5],
    ["ttlMs", PREVIEW_LIMITS.ticketTtlMs + 1],
    ["frameAncestor", "http://evil.example"],
  ])("refuses a ticket whose %s is %p", (field, value) => {
    expect(parseToBridgePreview({ ...TICKET, type: "bridge.preview", [field]: value })).toBeNull();
  });
});

describe("the preview view", () => {
  const app = (generation: number, state: "starting" | "ready", sequence: number) =>
    makeCommittedEvent(
      "environment.app",
      {
        sandboxGeneration: generation,
        payload: {
          appRunId: `app_${sequence}`,
          state,
          port: 5173,
          durationMs: null,
          exitCode: null,
          reason: null,
          outputTail: null,
        },
      },
      { sessionSequence: sequence },
    );
  const preview = (generation: number, declared: boolean, sequence: number) =>
    makeCommittedEvent(
      "environment.preview",
      {
        sandboxGeneration: generation,
        payload: {
          relay: "available",
          declared,
          port: declared ? 5173 : null,
          source: declared ? "start" : null,
        },
      },
      { sessionSequence: sequence },
    );

  it("folds the relay's facts and the app's latest state for one generation", () => {
    let view = emptyView();
    expect(view.preview).toBeNull();
    view = applyEvent(view, app(2, "starting", 1));
    expect(view.preview).toMatchObject({ generation: 2, relay: null, app: { state: "starting" } });
    view = applyEvent(view, preview(2, true, 2));
    expect(view.preview).toMatchObject({
      generation: 2,
      relay: "available",
      declared: true,
      port: 5173,
      source: "start",
      app: { state: "starting" },
    });
    view = applyEvent(view, app(2, "ready", 3));
    expect(view.preview?.app?.state).toBe("ready");
  });

  it("starts over on a newer generation and ignores an older one", () => {
    let view = applyEvent(emptyView(), app(2, "ready", 1));
    view = applyEvent(view, preview(3, false, 2));
    expect(view.preview).toMatchObject({ generation: 3, declared: false, app: null });
    view = applyEvent(view, app(2, "starting", 3));
    expect(view.preview).toMatchObject({ generation: 3, app: null });
  });
});
