/**
 * What the bridge and the browser host send each other: one JSON object per
 * line over one loopback connection, which the host opens with the key the
 * bridge gave the supervisor. The host parses hostile pages, so the bridge
 * reads everything it sends as untrusted: fixed fields, bounded sizes, and
 * no free-form objects.
 */

import type { BrowserAction } from "./browser-tool";

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export type HostRequest =
  | {
      readonly id: number;
      readonly op: "open";
      readonly url: string;
      readonly viewport: Viewport;
      readonly waitMs: number;
    }
  | {
      readonly id: number;
      readonly op: "act";
      readonly actions: readonly BrowserAction[];
      readonly waitMs: number;
    }
  | {
      readonly id: number;
      readonly op: "read";
      readonly what: "snapshot" | "text" | "console" | "failed_requests";
      readonly ref: string | null;
      readonly waitMs: number;
    }
  | {
      readonly id: number;
      readonly op: "screenshot";
      readonly ref: string | null;
      readonly fullPage: boolean;
      readonly waitMs: number;
    }
  | {
      readonly id: number;
      readonly op: "rules";
      readonly oncuePorts: readonly number[];
      readonly refusedHosts: readonly string[];
    };

/** What the host says about the current tab. Every string is the page's. */
export interface HostPage {
  readonly url: string;
  readonly title: string;
  readonly tab: number;
  readonly tabs: number;
}

/** One action's outcome; `error` is Playwright's words, which can quote the page. */
export interface HostStep {
  readonly action: string;
  readonly ok: boolean;
  readonly error: string | null;
}

export interface HostAnswer {
  readonly id: number;
  readonly ok: boolean;
  /** Why the operation failed as a whole, in Playwright's words; null when `ok`. */
  readonly error: string | null;
  readonly page: HostPage | null;
  /** The status of the main document an `open` loaded, when there was one. */
  readonly status: number | null;
  /** The call's wait ran out before the page settled. */
  readonly loading: boolean;
  /** A snapshot, the page's text, or log lines, by what was asked. */
  readonly content: string | null;
  /** The number of the snapshot `content` holds, when it holds one. */
  readonly snapshot: number | null;
  readonly steps: readonly HostStep[];
  /** A picture as base64 JPEG. */
  readonly image: string | null;
  /** Hosts the gate refused since the last answer, as `host:port reason`. */
  readonly refusals: readonly string[];
  /** Dialogs the page opened since the last answer, and how they were answered. */
  readonly dialogs: readonly string[];
}

/** The host's first line: proof that it is the process the supervisor started. */
export interface HostHello {
  readonly type: "hello";
  readonly key: string;
}

/** The longest line either side sends: one picture and its words. */
export const MAX_HOST_LINE_BYTES = 2 * 1024 * 1024;
/** The base64 of the largest picture the bridge takes, with room for its padding. */
const MAX_IMAGE_CHARS = Math.ceil((1024 * 1024 * 4) / 3) + 4;
/** What the host may send as content; the bridge cuts it far shorter. */
export const MAX_HOST_CONTENT_CHARS = 256 * 1024;
const MAX_SHORT_CHARS = 4096;
const MAX_LIST = 64;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedString(value: unknown, max: number): string | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" && value.length <= max ? value : undefined;
}

function boundedInt(value: unknown, min: number, max: number): number | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : undefined;
}

function stringList(value: unknown): string[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_LIST) {
    return null;
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > MAX_SHORT_CHARS) {
      return null;
    }
    out.push(item);
  }
  return out;
}

function parsePage(value: unknown): HostPage | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  const record = asRecord(value);
  if (record === null) {
    return undefined;
  }
  const url = boundedString(record.url, MAX_SHORT_CHARS);
  const title = boundedString(record.title, MAX_SHORT_CHARS);
  const tab = boundedInt(record.tab, 0, MAX_LIST);
  const tabs = boundedInt(record.tabs, 0, MAX_LIST);
  if (
    url === undefined ||
    url === null ||
    title === undefined ||
    typeof tab !== "number" ||
    typeof tabs !== "number"
  ) {
    return undefined;
  }
  return { url, title: title ?? "", tab, tabs };
}

function parseSteps(value: unknown): HostStep[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_LIST) {
    return null;
  }
  const out: HostStep[] = [];
  for (const item of value) {
    const record = asRecord(item);
    const action = boundedString(record?.action, 40);
    const error = boundedString(record?.error, MAX_SHORT_CHARS);
    if (
      record === null ||
      typeof action !== "string" ||
      typeof record.ok !== "boolean" ||
      error === undefined
    ) {
      return null;
    }
    out.push({ action, ok: record.ok, error });
  }
  return out;
}

/** One answer line from the host, or null when it is not one: the bridge then ends the browser. */
export function parseHostAnswer(line: string): HostAnswer | null {
  if (line.length > MAX_HOST_LINE_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (record === null || typeof record.ok !== "boolean") {
    return null;
  }
  const id = boundedInt(record.id, 0, Number.MAX_SAFE_INTEGER);
  const error = boundedString(record.error, MAX_SHORT_CHARS);
  const page = parsePage(record.page);
  const status = boundedInt(record.status, 0, 999);
  const content = boundedString(record.content, MAX_HOST_CONTENT_CHARS);
  const snapshot = boundedInt(record.snapshot, 0, Number.MAX_SAFE_INTEGER);
  const image = boundedString(record.image, MAX_IMAGE_CHARS);
  const steps = parseSteps(record.steps);
  const refusals = stringList(record.refusals);
  const dialogs = stringList(record.dialogs);
  if (
    typeof id !== "number" ||
    error === undefined ||
    page === undefined ||
    status === undefined ||
    content === undefined ||
    snapshot === undefined ||
    image === undefined ||
    (image !== null && !BASE64.test(image)) ||
    steps === null ||
    refusals === null ||
    dialogs === null ||
    (record.loading !== undefined && typeof record.loading !== "boolean")
  ) {
    return null;
  }
  return {
    id,
    ok: record.ok,
    error,
    page,
    status,
    loading: record.loading === true,
    content,
    snapshot,
    steps,
    image,
    refusals,
    dialogs,
  };
}

/** The host's first line, or null when it is not a hello. */
export function parseHostHello(line: string): HostHello | null {
  if (line.length > MAX_SHORT_CHARS) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (record?.type !== "hello" || typeof record.key !== "string") {
    return null;
  }
  return { type: "hello", key: record.key };
}
