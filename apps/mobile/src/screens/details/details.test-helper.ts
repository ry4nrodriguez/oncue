/**
 * What the session-details tests share: a detail made from a view, with the
 * ledger's states set by the test and every send recorded; services whose
 * request wrapper answers from a table; and views folded from the protocol's
 * and the client package's fixtures.
 */
import type { SessionListRow, SideChannel, TerminalChannel } from "@oncue/client";
import {
  applyEvent,
  type CommittedEvent,
  emptyView,
  type SessionView,
  type SideFrame,
} from "@oncue/protocol";
import { createElement, type ReactNode } from "react";
import { type ActionState, IDLE } from "../../actions/command-ledger";
import type { SessionAction } from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import type { ApiAnswer, HttpMethod, RawAnswer } from "../../api/request";
import type { EventCache } from "../../cache/cache";
import { type Services, ServicesProvider } from "../../services";
import { fixture } from "../../timeline/fixtures.test-helper";
import type { SessionDetail } from "./DetailSession";

export function viewFrom(events: readonly CommittedEvent[]): SessionView {
  return events.reduce((view, event) => applyEvent(view, event), emptyView());
}

/** The protocol fixture's durable events, folded. */
export function fixtureView(name: string): SessionView {
  return viewFrom(
    fixture(name)
      .filter((fed) => fed.committed)
      .map((fed) => fed.event as CommittedEvent),
  );
}

export const ROW: SessionListRow = {
  sessionId: "sess_fixture",
  title: "Add a retry helper",
  state: "active",
  lastActivityAt: null,
  createdAt: "2026-09-02T00:00:00.000Z",
  repositoryFullName: "acme/api",
  taskBranch: "oncue/retry-budget",
  baseBranch: "main",
  waitingForUser: false,
  currentRunId: null,
  currentRunState: null,
};

export type FakeDetail = SessionDetail & {
  /** Delivers one side-chat frame to whoever subscribed. */
  readonly sideFrame: (frame: SideFrame) => void;
  readonly sent: SessionAction[];
  readonly retried: string[];
  readonly states: Map<string, ActionState>;
  readonly frames: string[];
  readonly listeners: Set<(frame: string) => void>;
};

export function fakeDetail(
  view: SessionView,
  options: {
    readonly row?: SessionListRow | null;
    readonly states?: Map<string, ActionState>;
  } = {},
): FakeDetail {
  const sent: SessionAction[] = [];
  const retried: string[] = [];
  const states = options.states ?? new Map<string, ActionState>();
  const frames: string[] = [];
  const listeners = new Set<(frame: string) => void>();
  const actions: SessionActions = {
    send: (action) => {
      sent.push(action);
      return states.get(action.key) ?? IDLE;
    },
    retry: (key) => {
      retried.push(key);
      return states.get(key) ?? IDLE;
    },
    stateOf: (key) => states.get(key) ?? IDLE,
    forget: () => undefined,
    version: 0,
  };
  const terminal: TerminalChannel = {
    epoch: 1,
    send: (frame) => {
      frames.push(frame);
      return true;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const sideListeners = new Set<(frame: SideFrame) => void>();
  const side: SideChannel = {
    epoch: 1,
    subscribe: (listener) => {
      sideListeners.add(listener);
      return () => sideListeners.delete(listener);
    },
  };
  return {
    sessionId: "sess_fixture",
    view,
    connection: "live",
    actions,
    terminal,
    side,
    sideFrame: (frame) => {
      for (const listener of [...sideListeners]) {
        listener(frame);
      }
    },
    row: options.row === undefined ? ROW : options.row,
    sent,
    retried,
    states,
    frames,
    listeners,
  };
}

export type Call = { readonly path: string; readonly method: HttpMethod; readonly body: unknown };

/** Answers by path (and method), recording each call; anything unlisted is unreachable. */
export function fakeServices(
  answers: Record<string, ApiAnswer | ((call: Call) => ApiAnswer)> = {},
  raw: Record<string, RawAnswer> = {},
): Services & { readonly calls: Call[] } {
  const calls: Call[] = [];
  const pick = (call: Call): ApiAnswer => {
    const found = answers[`${call.method} ${call.path}`] ?? answers[call.path];
    return found === undefined
      ? { kind: "unreachable" }
      : typeof found === "function"
        ? found(call)
        : found;
  };
  return {
    calls,
    config: { origin: "http://localhost:6573", signIn: "stand-in" },
    auth: {
      available: true,
      state: () => "signed_in",
      subscribe: () => () => undefined,
      restore: async () => undefined,
      signIn: async () => true,
      token: async () => "tok",
      refresh: async () => true,
      signOut: async () => undefined,
    },
    api: {
      request: async (path, options = {}) => {
        const call = { path, method: options.method ?? "GET", body: options.body };
        calls.push(call);
        return pick(call);
      },
      requestRaw: async (path, options = {}) => {
        calls.push({ path, method: options.method ?? "GET", body: options.body });
        return raw[path] ?? { kind: "unreachable" };
      },
    },
    cache: {} as EventCache,
    network: { isOffline: () => false, subscribe: () => () => undefined },
  };
}

export function withServices(services: Services, children: ReactNode) {
  return createElement(ServicesProvider, { value: services, children });
}

/** A raw answer whose body reads as text. */
export function textAnswer(text: string, headers: Record<string, string> = {}): RawAnswer {
  return {
    kind: "answered",
    status: 200,
    response: {
      status: 200,
      json: async () => null,
      text: async () => text,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    },
  };
}

export const answered = (status: number, body: unknown = {}): ApiAnswer => ({
  kind: "answered",
  status,
  body,
});
