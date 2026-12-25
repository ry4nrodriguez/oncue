/**
 * What a screen test needs: an API that answers from a table and records
 * every call, and the services around it. The router is the test's own mock.
 */
import { type ComponentType, createElement, type ReactNode } from "react";
import type { ApiAnswer, PhoneApi } from "../api/request";
import { createEventCache, type EventCache } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { type Services, ServicesProvider } from "../services";

export type Reply = { readonly status: number; readonly body?: unknown };

export type Call = {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
};

/**
 * Answers `"METHOD /path"` from `replies`: one reply, a list used in turn
 * (the last repeats), or a function of the body. Anything else is a 404.
 */
export function fakeApi(
  replies: Record<string, Reply | readonly Reply[] | ((body: unknown) => Reply)>,
) {
  const calls: Call[] = [];
  const used = new Map<string, number>();
  const api: PhoneApi = {
    async request(path, options = {}): Promise<ApiAnswer> {
      const method = options.method ?? "GET";
      const key = `${method} ${path}`;
      calls.push({ method, path, body: options.body });
      const entry = replies[key];
      let reply: Reply;
      if (entry === undefined) {
        reply = { status: 404, body: { error: "not_found" } };
      } else if (typeof entry === "function") {
        reply = entry(options.body);
      } else if (Array.isArray(entry)) {
        const index = used.get(key) ?? 0;
        used.set(key, index + 1);
        reply = entry[Math.min(index, entry.length - 1)] as Reply;
      } else {
        reply = entry as Reply;
      }
      return { kind: "answered", status: reply.status, body: reply.body ?? null };
    },
    async requestRaw() {
      return { kind: "unreachable" };
    },
  };
  return { api, calls };
}

export async function servicesWith(
  api: PhoneApi,
  overrides: Partial<Services> = {},
): Promise<Services & { readonly cache: EventCache }> {
  return {
    config: { origin: "http://localhost:6273", signIn: "stand-in" },
    auth: {
      available: true,
      state: () => "signed_in",
      subscribe: () => () => undefined,
      restore: async () => undefined,
      signIn: async () => true,
      token: async () => "tok_test",
      refresh: async () => true,
      signOut: async () => undefined,
    },
    api,
    cache: await createEventCache(memoryDatabase()),
    network: { isOffline: () => false, subscribe: () => () => undefined },
    ...overrides,
  };
}

export function withServices(services: Services, node: ReactNode) {
  // The provider types its children as required, which `createElement`'s third argument fills.
  const Provider = ServicesProvider as ComponentType<{ value: Services; children?: ReactNode }>;
  return createElement(Provider, { value: services }, node);
}

/** A list row as `GET /api/sessions` sends it. */
export function listRow(sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    title: `Title ${sessionId}`,
    state: "active",
    lastActivityAt: "2026-11-30T11:55:00.000Z",
    createdAt: "2026-11-30T10:00:00.000Z",
    repositoryFullName: "acme/app",
    taskBranch: null,
    waitingForUser: false,
    currentRunId: null,
    currentRunState: null,
    ...overrides,
  };
}

export const NO_PREFERENCES = {
  preferences: {
    folderOrder: [],
    collapsedFolders: [],
    folderSort: "last_active",
    sessionSort: "last_active",
    showWorking: true,
    showArchived: true,
    pins: [],
  },
};
