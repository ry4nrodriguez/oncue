import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveUserId, deriveWorkspaceId } from "../auth/register";
import { checkChoices } from "../connections/session-choice";
import { deriveInstallationRowId } from "../github/store";
import { createClerkDouble } from "../test/clerk-double";
import { seedSessionIndex } from "../test/session-world";
import {
  handleSessionConnections,
  matchSessionConnectionsRoute,
  type SessionConnectionsRoute,
} from "./session-connections";

const NOW = "2026-12-03T09:00:00.000Z";
let counter = 0;

async function seedWorkspace(subject: string): Promise<string> {
  const userId = await deriveUserId(subject);
  const workspaceId = await deriveWorkspaceId(subject);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(userId, NOW, NOW),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(workspaceId, userId, NOW, NOW),
  ]);
  return workspaceId;
}

async function seedConnection(
  workspaceId: string,
  options: { status?: string; provider?: string } = {},
): Promise<string> {
  counter += 1;
  const connectionId = `tc_route_${counter}`;
  await env.DB.prepare(
    `INSERT INTO tool_connection (connection_id, workspace_id, provider, auth_kind, status, created_at, updated_at)
     VALUES (?, ?, ?, 'oauth', ?, ?, ?)`,
  )
    .bind(
      connectionId,
      workspaceId,
      options.provider ?? "notion",
      options.status ?? "active",
      NOW,
      NOW,
    )
    .run();
  return connectionId;
}

async function seedRepository(workspaceId: string): Promise<string> {
  counter += 1;
  const rowId = await deriveInstallationRowId(workspaceId, 7000 + counter);
  const repositoryId = `rc_conn_${counter}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO github_installation (
         installation_row_id, workspace_id, github_installation_id, github_user_id,
         account_login, account_type, status, user_token_reference, refresh_token_reference,
         user_token_expires_at, refresh_token_expires_at, last_verified_at, created_at, updated_at
       ) VALUES (?, ?, ?, 42, 'acme', 'Organization', 'active', 'r.c', 'r.r', ?, ?, ?, ?, ?)`,
    ).bind(rowId, workspaceId, 7000 + counter, NOW, NOW, NOW, NOW, NOW),
    env.DB.prepare(
      `INSERT INTO repository_connection (
         repository_connection_id, workspace_id, installation_row_id, github_repository_id,
         full_name, default_branch, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'acme/widgets', 'main', 'verified', ?, ?)`,
    ).bind(repositoryId, workspaceId, rowId, 9000 + counter, NOW, NOW),
  ]);
  return repositoryId;
}

async function signedIn(subject: string) {
  const double = await createClerkDouble();
  const objectCalls: Array<{ url: string; init: RequestInit }> = [];
  let objectAnswer: () => Response = () => Response.json({ connections: [] });
  const objectEnv = (extra: Record<string, unknown> = {}): Env =>
    ({
      ...env,
      CLERK_JWT_KEY: double.jwtKey,
      ONCUE_USER_ALLOWLIST: subject,
      ONCUE_CONNECTIONS: "notion",
      SESSION: {
        idFromName: (name: string) => env.SESSION.idFromName(name),
        get: () => ({
          fetch: async (url: string, init: RequestInit) => {
            objectCalls.push({ url, init });
            return objectAnswer();
          },
        }),
      },
      ...extra,
    }) as unknown as Env;
  const send = async (
    route: SessionConnectionsRoute,
    method: string,
    body?: unknown,
    extra: Record<string, unknown> = {},
  ) => {
    const url =
      route.kind === "session"
        ? `https://oncue.example/api/sessions/${route.sessionId}/connections`
        : `https://oncue.example/api/repositories/${route.repositoryConnectionId}/connection-defaults`;
    const request = await double.requestAs(subject, url, {
      method,
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return handleSessionConnections(route, request, objectEnv(extra), createAllowlistCache());
  };
  return {
    send,
    objectCalls,
    answerWith(answer: () => Response) {
      objectAnswer = answer;
    },
  };
}

describe("matchSessionConnectionsRoute", () => {
  it("matches the two paths for GET and PUT, and nothing else", () => {
    expect(matchSessionConnectionsRoute("/api/sessions/s1/connections", "GET")).toEqual({
      kind: "session",
      sessionId: "s1",
    });
    expect(
      matchSessionConnectionsRoute("/api/repositories/rc_1/connection-defaults", "PUT"),
    ).toEqual({ kind: "repository", repositoryConnectionId: "rc_1" });
    expect(matchSessionConnectionsRoute("/api/sessions/s1/connections", "POST")).toBeNull();
    expect(matchSessionConnectionsRoute("/api/sessions/s1/other", "GET")).toBeNull();
  });
});

describe("a session's connections", () => {
  it("sets the owner's checked choice in the object, and reads it back", async () => {
    const subject = "conn_route_owner";
    const workspaceId = await seedWorkspace(subject);
    await seedSessionIndex("sess_conn_route", workspaceId);
    const connectionId = await seedConnection(workspaceId);
    const needsReconnect = await seedConnection(workspaceId, { status: "reauth_required" });
    const { send, objectCalls, answerWith } = await signedIn(subject);
    const route = { kind: "session", sessionId: "sess_conn_route" } as const;
    const choices = [
      { connectionId, access: "read" },
      { connectionId: needsReconnect, access: "read_write" },
    ];
    answerWith(() => Response.json({ connections: choices }));
    const put = await send(route, "PUT", { connections: choices });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ connections: choices });
    expect(objectCalls[0]?.url).toBe("https://session/internal/connections");
    expect(objectCalls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(objectCalls[0]?.init.body))).toEqual(choices);
    const get = await send(route, "GET");
    expect(get.status).toBe(200);
    expect(objectCalls[1]?.init.method).toBe("GET");
  });

  it("refuses another workspace's connection, a disconnected one, a turned-off provider, and a malformed body", async () => {
    const subject = "conn_route_refuse";
    const workspaceId = await seedWorkspace(subject);
    const otherWorkspace = await seedWorkspace("conn_route_other");
    await seedSessionIndex("sess_conn_refuse", workspaceId);
    const theirs = await seedConnection(otherWorkspace);
    const revoked = await seedConnection(workspaceId, { status: "revoked" });
    const mine = await seedConnection(workspaceId);
    const unknown = await seedConnection(workspaceId, { provider: "elsewhere" });
    const { send, objectCalls } = await signedIn(subject);
    const route = { kind: "session", sessionId: "sess_conn_refuse" } as const;
    for (const connectionId of [theirs, revoked, unknown]) {
      const response = await send(route, "PUT", {
        connections: [{ connectionId, access: "read" }],
      });
      expect(response.status).toBe(400);
    }
    const off = await send(
      route,
      "PUT",
      { connections: [{ connectionId: mine, access: "read" }] },
      { ONCUE_CONNECTIONS: "" },
    );
    expect(off.status).toBe(400);
    for (const body of ["not json", { connections: "x" }, null]) {
      expect((await send(route, "PUT", body)).status).toBe(400);
    }
    expect(objectCalls).toEqual([]);
  });

  it("turns every connection off with an empty list", async () => {
    const subject = "conn_route_empty";
    const workspaceId = await seedWorkspace(subject);
    await seedSessionIndex("sess_conn_empty", workspaceId);
    const { send, objectCalls } = await signedIn(subject);
    const response = await send({ kind: "session", sessionId: "sess_conn_empty" }, "PUT", {
      connections: [],
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(String(objectCalls[0]?.init.body))).toEqual([]);
  });

  it("denies a session that is not the caller's, and says when the object cannot be reached", async () => {
    const subject = "conn_route_deny";
    const workspaceId = await seedWorkspace(subject);
    await seedSessionIndex("sess_conn_not_mine", await seedWorkspace("conn_route_victim"));
    await seedSessionIndex("sess_conn_mine", workspaceId);
    const { send, answerWith } = await signedIn(subject);
    expect((await send({ kind: "session", sessionId: "sess_conn_not_mine" }, "GET")).status).toBe(
      403,
    );
    answerWith(() => new Response("no", { status: 500 }));
    expect((await send({ kind: "session", sessionId: "sess_conn_mine" }, "GET")).status).toBe(502);
    answerWith(() => {
      throw new Error("unreachable");
    });
    expect((await send({ kind: "session", sessionId: "sess_conn_mine" }, "GET")).status).toBe(502);
  });

  it("denies a request with no sign-in", async () => {
    const response = await handleSessionConnections(
      { kind: "session", sessionId: "sess_any" },
      new Request("https://oncue.example/api/sessions/sess_any/connections"),
      env,
      createAllowlistCache(),
    );
    expect(response.status).toBe(401);
    const repository = await handleSessionConnections(
      { kind: "repository", repositoryConnectionId: "rc_any" },
      new Request("https://oncue.example/api/repositories/rc_any/connection-defaults"),
      env,
      createAllowlistCache(),
    );
    expect(repository.status).toBe(401);
  });

  it("denies a signed-in person who is not on the allowlist", async () => {
    const double = await createClerkDouble();
    const request = await double.requestAs(
      "conn_route_stranger",
      "https://oncue.example/api/repositories/rc_any/connection-defaults",
    );
    const response = await handleSessionConnections(
      { kind: "repository", repositoryConnectionId: "rc_any" },
      request,
      {
        ...env,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: "someone_else",
      } as unknown as Env,
      createAllowlistCache(),
    );
    expect(response.status).toBe(403);
  });
});

describe("a repository's preselected connections", () => {
  it("replaces the preselection, reads it back, and drops a disconnected one", async () => {
    const subject = "conn_route_repo";
    const workspaceId = await seedWorkspace(subject);
    const repositoryId = await seedRepository(workspaceId);
    const first = await seedConnection(workspaceId);
    const second = await seedConnection(workspaceId);
    const { send } = await signedIn(subject);
    const route = { kind: "repository", repositoryConnectionId: repositoryId } as const;
    expect(await (await send(route, "GET")).json()).toEqual({ connections: [] });
    const put = await send(route, "PUT", {
      connections: [
        { connectionId: first, access: "read" },
        { connectionId: second, access: "read_write" },
      ],
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { connections: unknown[] }).connections).toHaveLength(2);
    await send(route, "PUT", { connections: [{ connectionId: second, access: "read" }] });
    await env.DB.prepare("UPDATE tool_connection SET status = 'revoked' WHERE connection_id = ?")
      .bind(first)
      .run();
    expect(await (await send(route, "GET")).json()).toEqual({
      connections: [{ connectionId: second, access: "read" }],
    });
  });

  it("refuses another workspace's repository, and a choice it cannot check", async () => {
    const subject = "conn_route_repo_refuse";
    const workspaceId = await seedWorkspace(subject);
    const theirRepository = await seedRepository(await seedWorkspace("conn_route_repo_other"));
    const mine = await seedRepository(workspaceId);
    const { send } = await signedIn(subject);
    expect(
      (await send({ kind: "repository", repositoryConnectionId: theirRepository }, "GET")).status,
    ).toBe(404);
    const route = { kind: "repository", repositoryConnectionId: mine } as const;
    expect(
      (await send(route, "PUT", { connections: [{ connectionId: "tc_nope", access: "read" }] }))
        .status,
    ).toBe(400);
    expect((await send(route, "PUT", "{")).status).toBe(400);
  });
});

describe("checkChoices", () => {
  it("accepts no choices without reading anything", async () => {
    expect(await checkChoices(env.DB, "wsp_none", "notion", [])).toEqual({ ok: true, choices: [] });
  });

  it("refuses another workspace's connection id, and takes the same id in its own workspace", async () => {
    const mineWorkspace = await seedWorkspace("conn_check_mine");
    const otherWorkspace = await seedWorkspace("conn_check_other");
    const theirs = await seedConnection(otherWorkspace);
    const choice = [{ connectionId: theirs, access: "read" as const }];
    expect(await checkChoices(env.DB, mineWorkspace, "notion", choice)).toMatchObject({
      ok: false,
    });
    expect(await checkChoices(env.DB, otherWorkspace, "notion", choice)).toEqual({
      ok: true,
      choices: choice,
    });
  });
});
