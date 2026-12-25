// A world for the connections module's tests: two people with their own
// workspaces, a throwaway keyring, the Notion double, and one clock the
// double and OnCue share. `connect` walks the real sign-in from start to
// finish, so tests start from a grant made the way production makes one.

import { env } from "cloudflare:test";
import { deriveKeyring, type Keyring } from "../broker/envelope";
import { finishSignIn, receiveCallback, startSignIn } from "../connections/flow";
import { forgetMcpEras } from "../connections/mcp-client";
import type { ConnectionDeps, ConnectionSummary } from "../connections/store";
import { createNotionDouble, type NotionDouble } from "./notion-double";

export const DOUBLE_ORIGIN = "http://127.0.0.1:5196";
export const APP_ORIGIN = "http://127.0.0.1:8787";

let worldCounter = 0;

export interface ConnectionWorld {
  readonly double: NotionDouble;
  readonly keyring: Keyring<"credential">;
  readonly workspaceId: string;
  readonly userId: string;
  readonly otherWorkspaceId: string;
  readonly otherUserId: string;
  /** Moves both clocks. */
  advance(ms: number): void;
  now(): Date;
  deps(overrides?: Partial<ConnectionDeps>): ConnectionDeps;
  connect(options?: {
    readonly workspace?: 0 | 1;
    readonly reconnects?: string | null;
    readonly origin?: string;
  }): Promise<ConnectionSummary>;
}

function keyText(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function createConnectionWorld(): Promise<ConnectionWorld> {
  worldCounter += 1;
  forgetMcpEras();
  const tag = `${worldCounter}_${crypto.randomUUID().slice(0, 8)}`;
  const userId = `usr_conn_${tag}`;
  const otherUserId = `usr_conn_other_${tag}`;
  const workspaceId = `wsp_conn_${tag}`;
  const otherWorkspaceId = `wsp_conn_other_${tag}`;
  const at = "2026-12-03T09:00:00.000Z";
  await env.DB.batch([
    // Each world's double is new and has registered no client yet.
    env.DB.prepare("DELETE FROM tool_oauth_client WHERE issuer = ?").bind(DOUBLE_ORIGIN),
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)",
    ).bind(userId, at, at),
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)",
    ).bind(otherUserId, at, at),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?)",
    ).bind(workspaceId, userId, at, at),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?)",
    ).bind(otherWorkspaceId, otherUserId, at, at),
  ]);
  const derived = await deriveKeyring(`1:${keyText()}`, "credential");
  if (derived.kind !== "ok") {
    throw new Error("test keyring");
  }
  const keyring = derived.keyring;
  const double = createNotionDouble(DOUBLE_ORIGIN);
  let clock = Date.parse(at);
  let ids = 0;

  const deps = (overrides: Partial<ConnectionDeps> = {}): ConnectionDeps => ({
    db: env.DB,
    keyring,
    fetch: double.fetch,
    now: () => new Date(clock),
    newId: () => {
      ids += 1;
      return `tc_${tag}_${ids}`;
    },
    envName: "local",
    release: "test",
    doubleOrigin: DOUBLE_ORIGIN,
    sleep: async () => undefined,
    ...overrides,
  });

  const world: ConnectionWorld = {
    double,
    keyring,
    workspaceId,
    userId,
    otherWorkspaceId,
    otherUserId,
    advance(ms) {
      clock += ms;
      double.advance(ms);
    },
    now: () => new Date(clock),
    deps,
    async connect(options = {}) {
      const origin = options.origin ?? APP_ORIGIN;
      const started = await startSignIn(deps(), {
        workspaceId,
        userId,
        providerId: "notion",
        enabledSetting: "notion",
        origin,
        returnTo: "web",
        returnAddress: undefined,
        reconnects: options.reconnects ?? null,
      });
      if (started.kind !== "started") {
        throw new Error(`start: ${started.kind}`);
      }
      const back = new URL(
        double.consent(started.authorizeUrl, { workspace: options.workspace ?? 0 }),
      );
      const callback = await receiveCallback(deps(), {
        providerId: "notion",
        origin,
        params: back.searchParams,
      });
      const fragment = new URLSearchParams(new URL(callback.location).hash.slice(1));
      const finished = await finishSignIn(deps(), {
        workspaceId,
        userId,
        flowId: fragment.get("flow") ?? "",
        finish: fragment.get("finish") ?? "",
        enabledSetting: "notion",
      });
      if (finished.kind !== "connected") {
        throw new Error(`finish: ${finished.kind}`);
      }
      return finished.connection;
    },
  };
  return world;
}

/**
 * The database with `hook` run before each statement executes, so a test can
 * change a row between a read and the conditional write that follows it: the
 * races the lease and version checks exist for.
 */
export function hookedDb(db: D1Database, hook: (sql: string) => Promise<void> | void): D1Database {
  const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) => wrap(sql, target.bind(...values));
        }
        if (property === "run" || property === "first" || property === "all") {
          return async (...args: unknown[]) => {
            await hook(sql);
            return (target[property] as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => wrap(sql, target.prepare(sql));
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A fetch that answers chosen paths itself and sends the rest to the double. */
export function overriding(
  double: NotionDouble,
  answers: Readonly<Record<string, (init: RequestInit) => Response | Promise<Response>>>,
): (input: string, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const answer = answers[new URL(input).pathname];
    return answer === undefined ? double.fetch(input, init) : answer(init ?? {});
  };
}
