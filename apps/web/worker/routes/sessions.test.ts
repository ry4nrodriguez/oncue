import { env, runInDurableObject } from "cloudflare:test";
import { RUNTIME_CATALOG } from "@oncue/protocol";
import { withHarnessNotInstalled } from "@oncue/protocol/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveUserId, deriveWorkspaceId } from "../auth/register";
import { deriveKeyring, sealCredential } from "../broker/envelope";
import { PROVIDER_ADAPTERS } from "../broker/providers/adapter";
import { TITLE_MAX_CHARS, TITLE_SYSTEM, titlePrompt } from "../broker/title";
import type { UsageReport } from "../broker/usage-ledger";
import { runDeletion } from "../deletion/job";
import { releasedRefHash } from "../deletion/released-refs";
import { deriveInstallationRowId } from "../github/store";
import { modalTokenContext } from "../modal/envelope-context";
import { taskBranchName } from "../session/branch-naming";
import { type ClerkDouble, createClerkDouble } from "../test/clerk-double";
import { createGitHubDouble, githubTestSettings } from "../test/github-double";
import { openListSocket } from "../test/list-socket";
import { createProviderDouble, type DoubleMode } from "../test/provider-double";
import { createBody } from "../test/session-world";
import { deriveSessionId } from "./create-session-request";
import {
  BRANCH_HOLDER_SQL,
  CREATING_DELETE_SQL,
  CREATING_SWEEP_BATCH,
  CREATING_SWEEP_MAX_AGE_MS,
  CREATING_SWEEP_SQL,
  handleCreateSession,
  nameSessionInBackground,
  type ObjectCaller,
  preflightModelKey,
  realObjectCaller,
  realSessionProbe,
  refuseHostedStandIn,
  sameBranchChoice,
  sweepCreatingSessions,
} from "./sessions";

/** A probe for ids no object ever committed a session under. */
const noSession = async () => false;

const url = "https://worker/api/sessions";

let sharedClerkDouble: Promise<ClerkDouble> | undefined;

/**
 * One Clerk double for the whole file. Each double generates two RSA-2048
 * keys, which is synchronous CPU work that can take seconds on a loaded
 * machine, and no test here needs keys of its own.
 */
function clerkDouble(): Promise<ClerkDouble> {
  sharedClerkDouble ??= createClerkDouble();
  return sharedClerkDouble;
}

interface RawInstruction {
  readonly messageId: string;
  readonly text: string;
  readonly attachments: readonly unknown[];
}

// `unknown` so cases can send a number or empty string and prove the route
// refuses them.
interface RawCreateSessionRequest {
  readonly commandId: string;
  readonly instruction: RawInstruction;
  readonly fake?: { readonly scriptName: string; readonly framePacingMs: number | null };
  readonly repositoryConnectionId?: unknown;
  readonly [field: string]: unknown;
}

function requestBody(overrides: Partial<RawCreateSessionRequest> = {}): RawCreateSessionRequest {
  return {
    commandId: "cmd_1",
    instruction: { messageId: "msg_1", text: "Fix it", attachments: [] },
    ...overrides,
  };
}

async function postRequestAs(
  double: ClerkDouble,
  subject: string,
  bodyText: string,
): Promise<Request> {
  const authed = await double.requestAs(subject, url);
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: authed.headers.get("cookie") ?? "" },
    body: bodyText,
  });
}

async function postJsonAs(double: ClerkDouble, subject: string, body: unknown): Promise<Request> {
  return postRequestAs(double, subject, JSON.stringify(body));
}

function okCaller(): ObjectCaller {
  return {
    async callCreate(sessionId) {
      return Response.json({ sessionId, runId: "run_1", plan: "accept" });
    },
  };
}

function capturingCaller(): { caller: ObjectCaller; bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  const caller: ObjectCaller = {
    async callCreate(sessionId, body) {
      bodies.push(body);
      return Response.json({ sessionId, runId: "run_1", plan: "accept" });
    },
  };
  return { caller, bodies };
}

function envWith(overrides: {
  CLERK_JWT_KEY?: string;
  ONCUE_USER_ALLOWLIST?: string;
  ONCUE_ENV?: string;
  ONCUE_BROKER_KEYRING?: string;
  ONCUE_SANDBOX_CONTROLLER_ORIGIN?: string;
  ONCUE_SANDBOX_CONTROLLER_TOKEN?: string;
  ONCUE_MODEL_ALLOWLIST?: string;
}): Env {
  return { ...env, ...overrides } as unknown as Env;
}

/** What a deployment that can really create sandboxes has set. */
const CONTROLLER_CONFIGURED = {
  ONCUE_SANDBOX_CONTROLLER_ORIGIN: "https://oncue--controller.modal.run",
  ONCUE_SANDBOX_CONTROLLER_TOKEN: "controller-token",
} as const;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM session_index").run();
  await env.DB.prepare("DELETE FROM model_connection").run();
  await env.DB.prepare("DELETE FROM modal_connection").run();
});

const CONNECTED_SUBJECT = "user_with_a_key";

// Registers the subject and gives its workspace one active connection, doing
// the two inserts `registerActor` would, since the connection needs the
// workspace first.
async function giveWorkspaceAConnection(
  subject: string,
  connectionId: string,
  status: string = "active",
): Promise<string> {
  const userId = await deriveUserId(subject);
  const workspaceId = await deriveWorkspaceId(subject);
  const now = "2026-09-05T00:00:00.000Z";
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(userId, now, now),
    env.DB.prepare(
      "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
    ).bind(workspaceId, userId, now, now),
  ]);
  await env.DB.prepare(
    `INSERT INTO model_connection (
       connection_id, workspace_id, provider, auth_type, credential_reference,
       status, provider_account_hint, expires_at, last_validated_at, created_at, updated_at
     ) VALUES (?, ?, 'anthropic', 'api_key', 'oncue1.1.n.c', ?, '...0001', NULL, ?, ?, ?)`,
  )
    .bind(connectionId, workspaceId, status, now, now, now)
    .run();
  return workspaceId;
}

describe("the outside connections a session is created with", () => {
  async function seedToolConnection(subject: string, status = "active"): Promise<string> {
    const workspaceId = await deriveWorkspaceId(subject);
    const userId = await deriveUserId(subject);
    const connectionId = `tc_create_${subject}_${status}`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', 'x', 'x') ON CONFLICT DO NOTHING",
      ).bind(userId),
      env.DB.prepare(
        "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', 'x', 'x') ON CONFLICT DO NOTHING",
      ).bind(workspaceId, userId),
      env.DB.prepare(
        `INSERT INTO tool_connection (connection_id, workspace_id, provider, auth_kind, status, created_at, updated_at)
         VALUES (?, ?, 'notion', 'oauth', ?, 'x', 'x') ON CONFLICT DO NOTHING`,
      ).bind(connectionId, workspaceId, status),
    ]);
    return connectionId;
  }

  it("passes the checked choice to the object, and none when the body names none", async () => {
    const double = await clerkDouble();
    const subject = "user_tc_create";
    const connectionId = await seedToolConnection(subject);
    const connections = [{ connectionId, access: "read" }];
    const { caller, bodies } = capturingCaller();
    const env_ = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });
    const withConnections = { ...env_, ONCUE_CONNECTIONS: "notion" } as unknown as Env;
    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody({ connections })),
      withConnections,
      caller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    expect(bodies[0]?.connections).toEqual(connections);
    await handleCreateSession(
      await postJsonAs(double, subject, requestBody({ commandId: "cmd_tc_none" })),
      withConnections,
      caller,
      createAllowlistCache(),
    );
    expect(bodies[1]).not.toHaveProperty("connections");
  });

  it("refuses a connection that is not usable here, and makes nothing", async () => {
    const double = await clerkDouble();
    const subject = "user_tc_refuse";
    const revoked = await seedToolConnection(subject, "revoked");
    const { caller, bodies } = capturingCaller();
    const response = await handleCreateSession(
      await postJsonAs(
        double,
        subject,
        requestBody({ connections: [{ connectionId: revoked, access: "read" }] }),
      ),
      {
        ...envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
        ONCUE_CONNECTIONS: "notion",
      } as unknown as Env,
      caller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request", reason: "connections" });
    expect(bodies).toEqual([]);
  });
});

describe("the model a session is created with", () => {
  // A workspace with no key still submits on the fake driver locally; a hosted
  // Worker refuses it (see "a hosted deployment's refusal of stand-ins").
  it("uses the fake driver's model when the workspace has no connection", async () => {
    const double = await clerkDouble();
    const allowed = "user_no_key";
    const request = await postJsonAs(double, allowed, requestBody());
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(201);
    expect(bodies[0]?.model).toEqual({
      provider: "oncue-fake",
      modelId: "fake-driver",
      modelConnectionId: "placeholder",
      authenticationType: "api_key",
      contextWindow: null,
      effort: null,
    });
  });

  // Falling back here would run a scripted transcript for someone with real
  // provider access configured.
  it("refuses a request that names no connection once the workspace has one", async () => {
    const double = await clerkDouble();
    const allowed = CONNECTED_SUBJECT;
    await giveWorkspaceAConnection(allowed, "mc_1");
    const request = await postJsonAs(double, allowed, requestBody());

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
      okCaller(),
      createAllowlistCache(),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_request",
      reason: "connection_required",
    });
  });

  it("records the real model when the request names an active connection", async () => {
    const double = await clerkDouble();
    const allowed = CONNECTED_SUBJECT;
    await giveWorkspaceAConnection(allowed, "mc_1");
    const request = await postJsonAs(double, allowed, {
      ...requestBody(),
      modelConnectionId: "mc_1",
    });
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(201);
    expect(bodies[0]?.model).toEqual({
      provider: "anthropic",
      modelId: PROVIDER_ADAPTERS.anthropic.defaultModel.modelId,
      modelConnectionId: "mc_1",
      authenticationType: "api_key",
      contextWindow: PROVIDER_ADAPTERS.anthropic.defaultModel.contextWindow,
      effort: PROVIDER_ADAPTERS.anthropic.defaultModel.defaultEffort,
    });
  });

  it("records the model and effort the request names", async () => {
    const double = await clerkDouble();
    const allowed = CONNECTED_SUBJECT;
    await giveWorkspaceAConnection(allowed, "mc_1");
    const request = await postJsonAs(double, allowed, {
      ...requestBody(),
      modelConnectionId: "mc_1",
      modelId: "claude-sonnet-5",
      effort: "xhigh",
    });
    const { caller, bodies } = capturingCaller();
    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
      caller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    expect(bodies[0]?.model).toMatchObject({ modelId: "claude-sonnet-5", effort: "xhigh" });
  });

  it("answers 400 for a model off the catalog and for an effort the model does not document", async () => {
    const double = await clerkDouble();
    const allowed = CONNECTED_SUBJECT;
    await giveWorkspaceAConnection(allowed, "mc_1");
    for (const [extra, reason] of [
      [{ modelId: "gpt-6-sol" }, "model_unavailable"],
      [{ effort: "none" }, "effort_unsupported"],
    ] as const) {
      const request = await postJsonAs(double, allowed, {
        ...requestBody(),
        modelConnectionId: "mc_1",
        ...extra,
      });
      const response = await handleCreateSession(
        request,
        envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
        capturingCaller().caller,
        createAllowlistCache(),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request", reason });
    }
  });

  it("refuses a model the local cost guard does not list, naming what it allows", async () => {
    const double = await clerkDouble();
    const allowed = CONNECTED_SUBJECT;
    await giveWorkspaceAConnection(allowed, "mc_1");
    const guarded = envWith({
      CLERK_JWT_KEY: double.jwtKey,
      ONCUE_USER_ALLOWLIST: allowed,
      ONCUE_MODEL_ALLOWLIST: "claude-haiku-4-5-20251001",
    });
    // The recommended model is not on the list.
    const refused = await handleCreateSession(
      await postJsonAs(double, allowed, { ...requestBody(), modelConnectionId: "mc_1" }),
      guarded,
      capturingCaller().caller,
      createAllowlistCache(),
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: "invalid_request",
      reason: "model_not_allowed",
      allowed: ["claude-haiku-4-5-20251001"],
    });
    // The listed one starts, at null effort because it has no effort parameter.
    const { caller, bodies } = capturingCaller();
    const started = await handleCreateSession(
      await postJsonAs(double, allowed, {
        ...requestBody(),
        modelConnectionId: "mc_1",
        modelId: "claude-haiku-4-5-20251001",
      }),
      guarded,
      caller,
      createAllowlistCache(),
    );
    expect(started.status).toBe(201);
    expect(bodies[0]?.model).toMatchObject({ modelId: "claude-haiku-4-5-20251001", effort: null });
  });

  it("runs OpenCode when the request names no harness, and records it on the index and the object", async () => {
    const double = await clerkDouble();
    const allowed = CONNECTED_SUBJECT;
    await giveWorkspaceAConnection(allowed, "mc_1");
    const { caller, bodies } = capturingCaller();
    const response = await handleCreateSession(
      await postJsonAs(double, allowed, { ...requestBody(), modelConnectionId: "mc_1" }),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
      caller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    expect(bodies[0]?.runtime).toEqual({
      id: "opencode",
      version: RUNTIME_CATALOG.opencode.pinnedVersion,
    });
    const row = await env.DB.prepare("SELECT runtime FROM session_index").first<{
      runtime: string;
    }>();
    expect(row?.runtime).toBe("opencode");
  });

  it.each([
    [
      "a harness the catalog does not name",
      { runtime: "cursor" },
      {},
      400,
      "runtime_unknown_runtime",
      null,
    ],
    [
      "a harness the operator has not allowed",
      { runtime: "opencode" },
      { ONCUE_RUNTIME_ALLOWLIST: "something-else" },
      403,
      "runtime_not_allowed",
      null,
    ],
    [
      "a harness the allowlist names but the image does not install",
      { runtime: "claude" },
      { ONCUE_RUNTIME_ALLOWLIST: "opencode,claude" },
      400,
      "runtime_not_in_image",
      "claude",
    ],
  ] as const)(
    "refuses %s, and creates nothing",
    async (_name, extra, envExtra, status, reason, notInstalled) => {
      const create = async () => {
        const double = await clerkDouble();
        const allowed = CONNECTED_SUBJECT;
        await giveWorkspaceAConnection(allowed, "mc_1");
        const { caller, bodies } = capturingCaller();
        const response = await handleCreateSession(
          await postJsonAs(double, allowed, {
            ...requestBody(),
            modelConnectionId: "mc_1",
            ...extra,
          }),
          {
            ...envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
            ...envExtra,
          } as Env,
          caller,
          createAllowlistCache(),
        );
        expect(response.status).toBe(status);
        expect(await response.json()).toMatchObject({ error: "invalid_request", reason });
        expect(bodies).toEqual([]);
        expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM session_index").first()).toEqual({
          n: 0,
        });
      };
      await (notInstalled === null ? create() : withHarnessNotInstalled(notInstalled, create));
    },
  );

  it("answers 403 for a connection id that is not the caller's", async () => {
    const double = await clerkDouble();
    const allowed = CONNECTED_SUBJECT;
    await giveWorkspaceAConnection(allowed, "mc_1");
    const request = await postJsonAs(double, allowed, {
      ...requestBody(),
      modelConnectionId: "mc_someone_elses",
    });

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
      okCaller(),
      createAllowlistCache(),
    );

    expect(response.status).toBe(403);
  });

  it("answers 409 for the caller's own connection that is no longer active", async () => {
    const double = await clerkDouble();
    const allowed = CONNECTED_SUBJECT;
    await giveWorkspaceAConnection(allowed, "mc_dead", "invalid");
    const request = await postJsonAs(double, allowed, {
      ...requestBody(),
      modelConnectionId: "mc_dead",
    });

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
      okCaller(),
      createAllowlistCache(),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "invalid_request", reason: "not_active" });
  });

  it("answers 400 for a connection id that is not a string", async () => {
    const double = await clerkDouble();
    const allowed = "user_no_key";
    const request = await postJsonAs(double, allowed, {
      ...requestBody(),
      modelConnectionId: 7,
    });

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed }),
      okCaller(),
      createAllowlistCache(),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request", reason: "malformed" });
  });
});

describe("checking the model key before a session is created", () => {
  const SUBJECT = "user_key_check";
  const CONNECTION = "mc_checked";
  const LONG_AGO = "2026-09-05T00:00:00.000Z";
  /** Short enough for the secret scanner, distinctive enough to search for. */
  const KEY = "sk-fake-preflight01";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A connection whose key really opens, as a connected workspace's does.
  async function giveWorkspaceARealKey(
    options: { provider?: "anthropic" | "openai"; lastValidatedAt?: string; status?: string } = {},
  ): Promise<string> {
    const provider = options.provider ?? "anthropic";
    const userId = await deriveUserId(SUBJECT);
    const workspaceId = await deriveWorkspaceId(SUBJECT);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
      ).bind(userId, LONG_AGO, LONG_AGO),
      env.DB.prepare(
        "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
      ).bind(workspaceId, userId, LONG_AGO, LONG_AGO),
    ]);
    const keyringResult = await deriveKeyring(env.ONCUE_BROKER_KEYRING, "credential");
    if (keyringResult.kind !== "ok") {
      throw new Error("the test runner always configures a keyring");
    }
    const sealed = await sealCredential(
      keyringResult.keyring,
      { connectionId: CONNECTION, workspaceId, provider },
      KEY,
    );
    await env.DB.prepare(
      `INSERT INTO model_connection (
         connection_id, workspace_id, provider, auth_type, credential_reference,
         status, provider_account_hint, expires_at, last_validated_at, created_at, updated_at
       ) VALUES (?, ?, ?, 'api_key', ?, ?, '...ht01', NULL, ?, ?, ?)`,
    )
      .bind(
        CONNECTION,
        workspaceId,
        provider,
        sealed,
        options.status ?? "active",
        options.lastValidatedAt ?? LONG_AGO,
        LONG_AGO,
        LONG_AGO,
      )
      .run();
    return workspaceId;
  }

  async function create(
    overrides: Parameters<typeof envWith>[0] = {},
  ): Promise<{ response: Response; created: number }> {
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();
    const response = await handleCreateSession(
      await postJsonAs(double, SUBJECT, { ...requestBody(), modelConnectionId: CONNECTION }),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: SUBJECT, ...overrides }),
      caller,
      createAllowlistCache(),
    );
    return { response, created: bodies.length };
  }

  async function connectionRow(): Promise<{ status: string; last_validated_at: string }> {
    const row = await env.DB.prepare(
      "SELECT status, last_validated_at FROM model_connection WHERE connection_id = ?",
    )
      .bind(CONNECTION)
      .first<{ status: string; last_validated_at: string }>();
    if (row === null) {
      throw new Error("expected the connection row");
    }
    return row;
  }

  it.each(["anthropic", "openai"] as const)(
    "refuses the create, marks the connection, and makes nothing when %s rejects the key",
    async (provider) => {
      await giveWorkspaceARealKey({ provider });
      const providerDouble = createProviderDouble(provider, "auth_failed");
      vi.stubGlobal("fetch", providerDouble.fetchImpl);

      const { response, created } = await create();

      expect(response.status).toBe(409);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({
        error: "model_key_rejected",
        provider,
        modelConnectionId: CONNECTION,
      });
      expect(text.includes(KEY)).toBe(false);
      // Nothing was requested of the session object, and no row was written.
      expect(created).toBe(0);
      const sessions = await env.DB.prepare("SELECT COUNT(*) AS n FROM session_index").first<{
        n: number;
      }>();
      expect(sessions?.n).toBe(0);
      expect((await connectionRow()).status).toBe("invalid");
      expect(providerDouble.calls.map((call) => new URL(call.url).pathname)).toEqual([
        "/v1/models",
      ]);
    },
  );

  it("starts the session and records the validation when the provider accepts the key", async () => {
    await giveWorkspaceARealKey();
    const providerDouble = createProviderDouble("anthropic");
    vi.stubGlobal("fetch", providerDouble.fetchImpl);

    const { response, created } = await create();

    expect(response.status).toBe(201);
    expect(created).toBe(1);
    expect(providerDouble.calls).toHaveLength(1);
    const row = await connectionRow();
    expect(row.status).toBe("active");
    expect(row.last_validated_at > LONG_AGO).toBe(true);
  });

  it.each([
    "rate_limited",
    "overloaded",
    "usage_limit",
    "model_unavailable",
  ] as const satisfies readonly DoubleMode[])(
    "starts anyway when the provider answers %s, which says nothing about the key",
    async (mode) => {
      await giveWorkspaceARealKey();
      vi.stubGlobal("fetch", createProviderDouble("anthropic", mode).fetchImpl);

      const { response, created } = await create();

      expect(response.status).toBe(201);
      expect(created).toBe(1);
      expect(await connectionRow()).toEqual({ status: "active", last_validated_at: LONG_AGO });
    },
  );

  it("starts anyway when the provider cannot be reached", async () => {
    await giveWorkspaceARealKey();
    vi.stubGlobal("fetch", () => Promise.reject(new Error("no route to provider")));

    const { response } = await create();

    expect(response.status).toBe(201);
    expect(await connectionRow()).toEqual({ status: "active", last_validated_at: LONG_AGO });
  });

  it("does not ask the provider about a key validated a moment ago", async () => {
    await giveWorkspaceARealKey({ lastValidatedAt: new Date(Date.now() - 60_000).toISOString() });
    const providerDouble = createProviderDouble("anthropic", "auth_failed");
    vi.stubGlobal("fetch", providerDouble.fetchImpl);

    const { response } = await create();

    expect(response.status).toBe(201);
    expect(providerDouble.calls).toEqual([]);
    expect((await connectionRow()).status).toBe("active");
  });

  it("asks once for sessions started one after another", async () => {
    await giveWorkspaceARealKey();
    const providerDouble = createProviderDouble("anthropic");
    vi.stubGlobal("fetch", providerDouble.fetchImpl);

    expect((await create()).response.status).toBe(201);
    expect((await create()).response.status).toBe(201);

    expect(providerDouble.calls).toHaveLength(1);
  });

  it("starts without a check when no keyring can open the key", async () => {
    await giveWorkspaceARealKey();
    const providerDouble = createProviderDouble("anthropic", "auth_failed");
    vi.stubGlobal("fetch", providerDouble.fetchImpl);

    const { response } = await create({ ONCUE_BROKER_KEYRING: "" });

    expect(response.status).toBe(201);
    expect(providerDouble.calls).toEqual([]);
  });

  it("asks no provider anything for a workspace on the fake driver", async () => {
    const providerDouble = createProviderDouble("anthropic", "auth_failed");
    vi.stubGlobal("fetch", providerDouble.fetchImpl);
    const double = await clerkDouble();
    const subject = "user_no_key_no_check";

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );

    expect(response.status).toBe(201);
    expect(providerDouble.calls).toEqual([]);
  });

  it("does not reach the provider while admission is stopped", async () => {
    await giveWorkspaceARealKey();
    const providerDouble = createProviderDouble("anthropic", "auth_failed");
    vi.stubGlobal("fetch", providerDouble.fetchImpl);
    await env.DB.prepare(
      "UPDATE platform_control SET run_admission = 'stopped' WHERE id = 1",
    ).run();
    try {
      const { response } = await create();
      expect(response.status).toBe(503);
    } finally {
      await env.DB.prepare("UPDATE platform_control SET run_admission = 'open' WHERE id = 1").run();
    }
    expect(providerDouble.calls).toEqual([]);
    expect((await connectionRow()).status).toBe("active");
  });

  // `resolveModel` has already answered for these when the route runs; the
  // check reads the row again, so a revoke in between is still refused.
  it("answers as an inactive connection when the key was revoked or is gone by the time it is checked", async () => {
    const workspaceId = await giveWorkspaceARealKey({ status: "revoked" });
    const providerDouble = createProviderDouble("anthropic");
    vi.stubGlobal("fetch", providerDouble.fetchImpl);

    for (const modelConnectionId of [CONNECTION, "mc_gone"]) {
      const refusal = await preflightModelKey(envWith({}), workspaceId, {
        provider: "anthropic",
        modelConnectionId,
      });
      expect(refusal?.status).toBe(409);
      expect(await refusal?.json()).toEqual({ error: "invalid_request", reason: "not_active" });
    }
    expect(providerDouble.calls).toEqual([]);
  });
});

describe("naming a new session", () => {
  const SUBJECT = "user_named_session";
  const CONNECTION = "mc_named";
  const LONG_AGO = "2026-09-05T00:00:00.000Z";
  /** Plainly fake, and no shape the secret scanner knows. */
  const KEY = "sk-fake-naming01";
  const FIRST_LINE = "The login page redirects forever after sign-in";
  const OPENING = `${FIRST_LINE}\nPlease find out why and fix it.`;
  const NAME = "Fix the login redirect loop";
  const MODEL_ID = PROVIDER_ADAPTERS.anthropic.defaultModel.modelId;
  const NAMING_OPERATION = "api.sessions.create.title";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A connection whose key really opens, so the naming call has a key to send.
  async function giveWorkspaceARealKey(subject: string = SUBJECT): Promise<string> {
    const userId = await deriveUserId(subject);
    const workspaceId = await deriveWorkspaceId(subject);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?) ON CONFLICT DO NOTHING",
      ).bind(userId, LONG_AGO, LONG_AGO),
      env.DB.prepare(
        "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES (?, ?, 'private', ?, ?) ON CONFLICT DO NOTHING",
      ).bind(workspaceId, userId, LONG_AGO, LONG_AGO),
    ]);
    const keyringResult = await deriveKeyring(env.ONCUE_BROKER_KEYRING, "credential");
    if (keyringResult.kind !== "ok") {
      throw new Error("the test runner always configures a keyring");
    }
    const sealed = await sealCredential(
      keyringResult.keyring,
      { connectionId: CONNECTION, workspaceId, provider: "anthropic" },
      KEY,
    );
    await env.DB.prepare(
      `INSERT INTO model_connection (
         connection_id, workspace_id, provider, auth_type, credential_reference,
         status, provider_account_hint, expires_at, last_validated_at, created_at, updated_at
       ) VALUES (?, ?, 'anthropic', 'api_key', ?, 'active', '...ng01', NULL, ?, ?, ?)`,
    )
      .bind(CONNECTION, workspaceId, sealed, LONG_AGO, LONG_AGO, LONG_AGO)
      .run();
    return workspaceId;
  }

  /** A whole, non-streamed Messages answer saying `text`. */
  const saying = (text: string) => () =>
    Response.json({
      id: "msg_01name",
      type: "message",
      role: "assistant",
      model: MODEL_ID,
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 70, output_tokens: 8 },
    });

  interface ProviderCall {
    readonly path: string;
    readonly method: string;
    readonly key: string | null;
    readonly body: Record<string, unknown> | null;
  }

  /**
   * Stands in for the provider behind the global `fetch`, which is what the
   * route's own dependencies call. The key check before creation lists
   * models and is accepted; the naming call posts and gets `answer`.
   */
  function providerAnswering(answer: () => Response | Promise<Response>): {
    calls: ProviderCall[];
    namingCalls: () => ProviderCall[];
  } {
    const calls: ProviderCall[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = init?.method ?? "GET";
      calls.push({
        path: target.pathname,
        method,
        key: new Headers(init?.headers).get("x-api-key"),
        body:
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : null,
      });
      return method === "POST" ? answer() : Response.json({ data: [] });
    });
    return { calls, namingCalls: () => calls.filter((call) => call.method === "POST") };
  }

  async function indexTitle(sessionId: string): Promise<string | null> {
    const row = await env.DB.prepare("SELECT title FROM session_index WHERE session_id = ?")
      .bind(sessionId)
      .first<{ title: string | null }>();
    if (row === null) {
      throw new Error("expected the index row");
    }
    return row.title;
  }

  interface Retitle {
    readonly sessionId: string;
    readonly title: string;
    /** What the index row said when the object was asked, to prove the object comes first. */
    readonly indexTitleThen: string | null;
  }

  function retitlingCaller(
    answer: () => Response | Promise<Response> = () => Response.json({ applied: true }),
    create: ObjectCaller = okCaller(),
  ): { caller: ObjectCaller; retitles: Retitle[] } {
    const retitles: Retitle[] = [];
    const caller: ObjectCaller = {
      callCreate: (sessionId, body) => create.callCreate(sessionId, body),
      async callRetitle(sessionId, title) {
        retitles.push({ sessionId, title, indexTitleThen: await indexTitle(sessionId) });
        return answer();
      },
    };
    return { caller, retitles };
  }

  /** The ledger's reading of the counters `saying` answers with, for a call made with `modelId`. */
  /** A report as the broker makes it; `costNanoUsd` is the list price the broker put on the call, where it priced one. */
  function reportFor(
    modelId: string,
    tokens: Partial<UsageReport["tokens"]> = { inputTokens: 70, outputTokens: 8 },
    costNanoUsd?: number,
  ): UsageReport {
    return {
      provider: "anthropic",
      modelId,
      tokens: {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        ...tokens,
      },
      cacheWrite1hTokens: 0,
      interrupted: false,
      longContext: false,
      ...(costNanoUsd === undefined
        ? {}
        : { costNanoUsd, costSource: "list" as const, priceFrom: "2026-01-01" }),
    };
  }

  interface Recorded {
    readonly sessionId: string;
    readonly report: UsageReport;
    /** What the index row said when the report was made, to prove it comes before the name. */
    readonly indexTitleThen: string | null;
  }

  /** A caller that renames as `retitlingCaller` does and also takes usage reports, noting the order of the two. */
  function countingCaller(
    usageAnswer: () => Response | Promise<Response> = () =>
      Response.json({ kind: "recorded", emitted: true }),
    retitleAnswer?: () => Response | Promise<Response>,
  ): { caller: ObjectCaller; retitles: Retitle[]; recorded: Recorded[]; order: string[] } {
    const { caller: renaming, retitles } = retitlingCaller(retitleAnswer);
    const recorded: Recorded[] = [];
    const order: string[] = [];
    const caller: ObjectCaller = {
      callCreate: (sessionId, body) => renaming.callCreate(sessionId, body),
      async callRetitle(sessionId, title) {
        order.push("retitle");
        if (renaming.callRetitle === undefined) {
          throw new Error("the renaming caller can rename");
        }
        return renaming.callRetitle(sessionId, title);
      },
      async callRecordUsage(sessionId, report) {
        order.push("usage");
        recorded.push({ sessionId, report, indexTitleThen: await indexTitle(sessionId) });
        return usageAnswer();
      },
    };
    return { caller, retitles, recorded, order };
  }

  type Background = (work: Promise<unknown>) => void;

  async function create(options: {
    readonly caller: ObjectCaller;
    readonly background?: Background;
    readonly subject?: string;
    readonly body?: Record<string, unknown>;
  }): Promise<Response> {
    const subject = options.subject ?? SUBJECT;
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, {
      ...requestBody({
        commandId: "cmd_named_1",
        instruction: { messageId: "msg_1", text: OPENING, attachments: [] },
      }),
      modelConnectionId: CONNECTION,
      ...options.body,
    });
    const testEnv = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });
    return options.background === undefined
      ? handleCreateSession(request, testEnv, options.caller, createAllowlistCache())
      : handleCreateSession(
          request,
          testEnv,
          options.caller,
          createAllowlistCache(),
          options.background,
        );
  }

  /** A session made the ordinary way, with nothing naming it, so its row holds the first-line name. */
  async function createdSession(): Promise<{ sessionId: string; workspaceId: string }> {
    const workspaceId = await giveWorkspaceARealKey();
    providerAnswering(() => new Response("unexpected naming call", { status: 500 }));
    const response = await create({ caller: okCaller() });
    expect(response.status).toBe(201);
    const { sessionId } = (await response.json()) as { sessionId: string };
    expect(await indexTitle(sessionId)).toBe(FIRST_LINE);
    vi.unstubAllGlobals();
    return { sessionId, workspaceId };
  }

  function targetFor(session: { sessionId: string; workspaceId: string }) {
    return {
      ...session,
      provider: "anthropic",
      modelConnectionId: CONNECTION,
      modelId: "claude-sonnet-4-5-20250929",
      text: OPENING,
    };
  }

  /** Runs the naming and returns what it logged about itself, which must never be the user's words or the key. */
  async function naming(
    caller: ObjectCaller,
    target: ReturnType<typeof targetFor>,
    overrides: Parameters<typeof envWith>[0] = {},
  ): Promise<Record<string, unknown>[]> {
    const logged = vi.spyOn(console, "log");
    try {
      await expect(
        nameSessionInBackground(envWith(overrides), caller, target),
      ).resolves.toBeUndefined();
      const lines = logged.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes(NAMING_OPERATION));
      for (const line of lines) {
        expect(line.includes(NAME)).toBe(false);
        expect(line.includes(FIRST_LINE)).toBe(false);
        expect(line.includes("find out why")).toBe(false);
        expect(line.includes("naming01")).toBe(false);
      }
      return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    } finally {
      logged.mockRestore();
    }
  }

  describe("from handleCreateSession", () => {
    it("answers 201 before the name is back, then names the object and the index row", async () => {
      await giveWorkspaceARealKey();
      let release: (response: Response) => void = () => undefined;
      const provider = providerAnswering(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      );
      const { caller, retitles } = retitlingCaller();
      const background = vi.fn<Background>();

      const response = await create({ caller, background });

      expect(response.status).toBe(201);
      const { sessionId } = (await response.json()) as { sessionId: string };
      expect(background).toHaveBeenCalledTimes(1);
      const work = background.mock.calls[0]?.[0];
      expect(work).toBeInstanceOf(Promise);
      // The provider has not answered: the session exists under its first-line name.
      expect(retitles).toEqual([]);
      expect(await indexTitle(sessionId)).toBe(FIRST_LINE);

      await vi.waitFor(() => expect(provider.namingCalls()).toHaveLength(1));
      release(saying(`"${NAME}."`)());
      await expect(work).resolves.toBeUndefined();

      expect(retitles).toEqual([{ sessionId, title: NAME, indexTitleThen: FIRST_LINE }]);
      expect(await indexTitle(sessionId)).toBe(NAME);
      // One tool-less request to the session's own model, with the whole opening message between task tags.
      expect(provider.namingCalls()).toEqual([
        {
          path: PROVIDER_ADAPTERS.anthropic.requestPath,
          method: "POST",
          key: KEY,
          body: {
            model: MODEL_ID,
            max_tokens: expect.any(Number),
            system: TITLE_SYSTEM,
            messages: [{ role: "user", content: titlePrompt(OPENING) }],
          },
        },
      ]);
    });

    it("names with the model the request chose", async () => {
      await giveWorkspaceARealKey();
      const provider = providerAnswering(saying(NAME));
      const { caller } = retitlingCaller();
      const background = vi.fn<Background>();

      const response = await create({
        caller,
        background,
        body: { modelId: "claude-haiku-4-5-20251001" },
      });
      await background.mock.calls[0]?.[0];

      expect(response.status).toBe(201);
      expect(provider.namingCalls().map((call) => call.body?.model)).toEqual([
        "claude-haiku-4-5-20251001",
      ]);
    });

    it("reports the naming call's tokens to the new session, under the session's model", async () => {
      await giveWorkspaceARealKey();
      providerAnswering(saying(NAME));
      const { caller, retitles, recorded, order } = countingCaller();
      const background = vi.fn<Background>();

      const response = await create({ caller, background });

      expect(response.status).toBe(201);
      const { sessionId } = (await response.json()) as { sessionId: string };
      // Nothing is counted before creation has answered: the report is the background's work.
      await expect(background.mock.calls[0]?.[0]).resolves.toBeUndefined();
      expect(recorded).toEqual([
        // 70 input at $4 and 8 output at $20 per million.
        { sessionId, report: reportFor(MODEL_ID, undefined, 440_000), indexTitleThen: FIRST_LINE },
      ]);
      expect(retitles).toHaveLength(1);
      expect(order).toEqual(["usage", "retitle"]);
    });

    it("does not name again when the same command is retried and answered 200", async () => {
      await giveWorkspaceARealKey();
      const provider = providerAnswering(saying(NAME));
      let creates = 0;
      const { caller, retitles } = retitlingCaller(undefined, {
        async callCreate(sessionId) {
          creates += 1;
          const plan = creates === 1 ? "accept" : "already_processed";
          return Response.json({ sessionId, runId: "run_1", plan });
        },
      });
      const background = vi.fn<Background>();

      const first = await create({ caller, background });
      expect(first.status).toBe(201);
      expect(background).toHaveBeenCalledTimes(1);
      await background.mock.calls[0]?.[0];
      expect(retitles).toHaveLength(1);

      const second = await create({ caller, background });

      expect(second.status).toBe(200);
      expect(((await second.json()) as { plan: string }).plan).toBe("already_processed");
      expect(background).toHaveBeenCalledTimes(1);
      expect(retitles).toHaveLength(1);
      expect(provider.namingCalls()).toHaveLength(1);
    });

    it("names nothing for a session on the fake driver, which has no provider to ask", async () => {
      const provider = providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller();
      const background = vi.fn<Background>();
      const double = await clerkDouble();
      const subject = "user_named_no_key";

      const response = await handleCreateSession(
        await postJsonAs(
          double,
          subject,
          requestBody({ instruction: { messageId: "msg_1", text: OPENING, attachments: [] } }),
        ),
        envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
        caller,
        createAllowlistCache(),
        background,
      );

      expect(response.status).toBe(201);
      expect(background).not.toHaveBeenCalled();
      expect(retitles).toEqual([]);
      expect(provider.calls).toEqual([]);
    });

    const refusals: readonly (readonly [
      string,
      number,
      {
        readonly body?: Record<string, unknown>;
        readonly create?: ObjectCaller;
        readonly rejectKey?: boolean;
        readonly subject?: string;
      },
    ])[] = [
      ["the request is refused", 400, { body: { modelId: "gpt-6-sol" } }],
      ["the subject is not allowed", 403, { subject: "user_named_stranger" }],
      ["the provider rejects the key", 409, { rejectKey: true }],
      [
        "the object rejects the creation",
        502,
        { create: { callCreate: async () => new Response("no", { status: 500 }) } },
      ],
      [
        "the object cannot be reached",
        502,
        {
          create: {
            callCreate: async () => {
              throw new Error("unreachable");
            },
          },
        },
      ],
      [
        "the session was deleted first",
        410,
        {
          create: {
            callCreate: async (sessionId) =>
              Response.json({ sessionId, runId: "run_1", plan: "deleted" }),
          },
        },
      ],
    ];

    it.each(refusals)("names nothing when %s (%i)", async (_what, status, arranged) => {
      await giveWorkspaceARealKey();
      const calls: ProviderCall[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ path: new URL(String(input)).pathname, method, key: null, body: null });
        if (method === "POST") {
          return saying(NAME)();
        }
        return arranged.rejectKey === true
          ? Response.json(
              { type: "error", error: { type: "authentication_error", message: "invalid" } },
              { status: 401 },
            )
          : Response.json({ data: [] });
      });
      const { caller, retitles } = retitlingCaller(undefined, arranged.create);
      const background = vi.fn<Background>();
      const double = await clerkDouble();
      const request = await postJsonAs(double, arranged.subject ?? SUBJECT, {
        ...requestBody({
          commandId: "cmd_named_refused",
          instruction: { messageId: "msg_1", text: OPENING, attachments: [] },
        }),
        modelConnectionId: CONNECTION,
        ...arranged.body,
      });

      const response = await handleCreateSession(
        request,
        envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: SUBJECT }),
        caller,
        createAllowlistCache(),
        background,
      );

      expect(response.status).toBe(status);
      expect(background).not.toHaveBeenCalled();
      expect(retitles).toEqual([]);
      expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    });

    it("creates the session, and names nothing, when no background is given", async () => {
      await giveWorkspaceARealKey();
      const provider = providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller();

      const response = await create({ caller });

      expect(response.status).toBe(201);
      const { sessionId } = (await response.json()) as { sessionId: string };
      // Long enough for a naming that was wrongly started to reach the provider.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(provider.namingCalls()).toEqual([]);
      expect(retitles).toEqual([]);
      expect(await indexTitle(sessionId)).toBe(FIRST_LINE);
    });

    it("still answers 201 when the naming it hands to the background fails", async () => {
      await giveWorkspaceARealKey();
      providerAnswering(() => Promise.reject(new Error("no route to provider")));
      const { caller, retitles } = retitlingCaller();
      const background = vi.fn<Background>();

      const response = await create({ caller, background });

      expect(response.status).toBe(201);
      const { sessionId } = (await response.json()) as { sessionId: string };
      await expect(background.mock.calls[0]?.[0]).resolves.toBeUndefined();
      expect(retitles).toEqual([]);
      expect(await indexTitle(sessionId)).toBe(FIRST_LINE);
    });
  });

  describe("nameSessionInBackground", () => {
    it("gives the object the cleaned name first, then writes it to the index row", async () => {
      const session = await createdSession();
      const provider = providerAnswering(saying(`Title: "${NAME}."`));
      const { caller, retitles } = retitlingCaller();

      const logged = await naming(caller, targetFor(session));

      expect(retitles).toEqual([
        { sessionId: session.sessionId, title: NAME, indexTitleThen: FIRST_LINE },
      ]);
      expect(await indexTitle(session.sessionId)).toBe(NAME);
      expect(provider.calls).toEqual([
        {
          path: PROVIDER_ADAPTERS.anthropic.requestPath,
          method: "POST",
          key: KEY,
          body: {
            model: "claude-sonnet-4-5-20250929",
            max_tokens: expect.any(Number),
            system: TITLE_SYSTEM,
            messages: [{ role: "user", content: titlePrompt(OPENING) }],
          },
        },
      ]);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({
        operation: NAMING_OPERATION,
        result: "named",
        sessionId: session.sessionId,
        provider: "anthropic",
      });
    });

    it("cuts a long answer to a name before the object or the index sees it", async () => {
      const session = await createdSession();
      providerAnswering(
        saying("Find out why the login page redirects forever after sign-in and then fix it"),
      );
      const { caller, retitles } = retitlingCaller();

      await naming(caller, targetFor(session));

      expect(retitles).toHaveLength(1);
      const title = retitles[0]?.title ?? "";
      expect(title).toBe("Find out why the login page redirects forever after sign-in");
      expect(title.length).toBeLessThanOrEqual(TITLE_MAX_CHARS);
      expect(await indexTitle(session.sessionId)).toBe(title);
    });

    it.each([
      ["answers applied false", () => Response.json({ applied: false })],
      ["answers with no applied field", () => Response.json({})],
      ["answers applied as something other than true", () => Response.json({ applied: "true" })],
      [
        "answers a 500, whatever its body says",
        () => Response.json({ applied: true }, { status: 500 }),
      ],
      ["answers a 404", () => new Response("no such object", { status: 404 })],
    ])("keeps the first-line name in the index when the object %s", async (_what, answer) => {
      const session = await createdSession();
      providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller(answer);

      const logged = await naming(caller, targetFor(session));

      expect(retitles).toEqual([
        { sessionId: session.sessionId, title: NAME, indexTitleThen: FIRST_LINE },
      ]);
      expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
      expect(logged.map((line) => line.result)).toEqual(["not_applied"]);
    });

    it.each([
      [
        "an event stream",
        "no_title",
        () =>
          new Response(
            `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"${NAME}"}}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          ),
      ],
      ["an answer with no text", "no_title", () => Response.json({ type: "message", content: [] })],
      ["text that is no name", "no_title", saying(".")],
      ["a refusal", "provider_failed", () => Response.json({ type: "error" }, { status: 529 })],
      ["no answer at all", "provider_failed", () => Promise.reject(new Error("no route"))],
    ] as const)(
      "asks the object nothing and keeps the first-line name when the provider gives %s",
      async (_what, result, answer) => {
        const session = await createdSession();
        const provider = providerAnswering(answer);
        const { caller, retitles } = retitlingCaller();

        const logged = await naming(caller, targetFor(session));

        expect(provider.namingCalls()).toHaveLength(1);
        expect(retitles).toEqual([]);
        expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
        expect(logged.map((line) => line.result)).toEqual([result]);
      },
    );

    describe("counting the naming call", () => {
      const SESSION_MODEL = "claude-sonnet-4-5-20250929";

      it("reports the call's tokens once, before the object is given the name", async () => {
        const session = await createdSession();
        providerAnswering(saying(NAME));
        const { caller, retitles, recorded, order } = countingCaller();

        const logged = await naming(caller, targetFor(session));

        // The answer named the provider's default model; the report names the session's.
        expect(MODEL_ID).not.toBe(SESSION_MODEL);
        expect(recorded).toEqual([
          {
            sessionId: session.sessionId,
            // 70 input at $3 and 8 output at $15 per million.
            report: reportFor(SESSION_MODEL, undefined, 330_000),
            indexTitleThen: FIRST_LINE,
          },
        ]);
        expect(order).toEqual(["usage", "retitle"]);
        expect(retitles).toEqual([
          { sessionId: session.sessionId, title: NAME, indexTitleThen: FIRST_LINE },
        ]);
        expect(await indexTitle(session.sessionId)).toBe(NAME);
        expect(logged.map((line) => line.result)).toEqual(["named"]);
      });

      it.each([
        ["text that is no name", saying("."), { inputTokens: 70, outputTokens: 8 }, 330_000],
        [
          "an answer with no text",
          () =>
            Response.json({
              type: "message",
              content: [],
              usage: {
                input_tokens: 70,
                cache_read_input_tokens: 400,
                cache_creation_input_tokens: 30,
                output_tokens: 1,
              },
            }),
          { inputTokens: 70, cachedInputTokens: 400, cacheWriteTokens: 30, outputTokens: 1 },
          // 70 × $3 + 400 × $0.30 + 30 × $3.75 + 1 × $15 per million.
          457_500,
        ],
        [
          "an event stream that names no counters",
          () =>
            new Response(
              `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"${NAME}"}}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            ),
          {},
          0,
        ],
      ] as const)(
        "reports the call's tokens once, and names nothing, when the provider gives %s",
        async (_what, answer, tokens, cost) => {
          const session = await createdSession();
          providerAnswering(answer);
          const { caller, retitles, recorded, order } = countingCaller();

          const logged = await naming(caller, targetFor(session));

          // The tokens were spent on the session's behalf whether or not a name came of them.
          expect(recorded).toEqual([
            {
              sessionId: session.sessionId,
              report: reportFor(SESSION_MODEL, tokens, cost),
              indexTitleThen: FIRST_LINE,
            },
          ]);
          expect(order).toEqual(["usage"]);
          expect(retitles).toEqual([]);
          expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
          expect(logged.map((line) => line.result)).toEqual(["no_title"]);
        },
      );

      it.each([
        [
          "refuses",
          "provider_failed",
          () =>
            Response.json(
              { type: "error", usage: { input_tokens: 70, output_tokens: 8 } },
              { status: 529 },
            ),
        ],
        ["cannot be reached", "provider_failed", () => Promise.reject(new Error("no route"))],
      ] as const)("reports nothing when the provider %s", async (_what, result, answer) => {
        const session = await createdSession();
        const provider = providerAnswering(answer);
        const { caller, retitles, recorded } = countingCaller();

        const logged = await naming(caller, targetFor(session));

        expect(provider.namingCalls()).toHaveLength(1);
        expect(recorded).toEqual([]);
        expect(retitles).toEqual([]);
        expect(logged.map((line) => line.result)).toEqual([result]);
      });

      it("reports nothing when there is no active key to ask with", async () => {
        const session = await createdSession();
        await env.DB.prepare(
          "UPDATE model_connection SET status = 'revoked', credential_reference = '' WHERE connection_id = ?",
        )
          .bind(CONNECTION)
          .run();
        const provider = providerAnswering(saying(NAME));
        const { caller, recorded } = countingCaller();

        const logged = await naming(caller, targetFor(session));

        expect(provider.calls).toEqual([]);
        expect(recorded).toEqual([]);
        expect(logged.map((line) => line.result)).toEqual(["no_key"]);
      });

      it("reports nothing when the stored key will not open", async () => {
        const session = await createdSession();
        await env.DB.prepare(
          "UPDATE model_connection SET credential_reference = 'oncue1.1.nonce.cipher' WHERE connection_id = ?",
        )
          .bind(CONNECTION)
          .run();
        const provider = providerAnswering(saying(NAME));
        const { caller, recorded } = countingCaller();

        const logged = await naming(caller, targetFor(session));

        expect(provider.calls).toEqual([]);
        expect(recorded).toEqual([]);
        expect(logged.map((line) => line.result)).toEqual(["unusable_key"]);
      });

      it("reports nothing when the keyring is unset", async () => {
        const session = await createdSession();
        providerAnswering(saying(NAME));
        const { caller, recorded } = countingCaller();

        await naming(caller, targetFor(session), { ONCUE_BROKER_KEYRING: "" });

        expect(recorded).toEqual([]);
      });

      it.each([
        [
          "cannot be reached",
          () => Promise.reject<Response>(new Error("the object is unreachable")),
        ],
        ["answers a 500", () => new Response("no", { status: 500 })],
        ["answers a 404", () => new Response(null, { status: 404 })],
        ["refuses the report", () => Response.json({ kind: "refused", reason: "malformed" })],
        ["has no session", () => Response.json({ kind: "no_session" })],
      ])("still applies the name when the object %s for the report", async (_what, usageAnswer) => {
        const session = await createdSession();
        providerAnswering(saying(NAME));
        const { caller, retitles, recorded, order } = countingCaller(usageAnswer);

        const logged = await naming(caller, targetFor(session));

        // Only this one call's count is lost; it is not tried again.
        expect(recorded).toHaveLength(1);
        expect(order).toEqual(["usage", "retitle"]);
        expect(retitles).toEqual([
          { sessionId: session.sessionId, title: NAME, indexTitleThen: FIRST_LINE },
        ]);
        expect(await indexTitle(session.sessionId)).toBe(NAME);
        expect(logged.map((line) => line.result)).toEqual(["named"]);
      });

      it("does not leave the object's answer to the report unread", async () => {
        const session = await createdSession();
        providerAnswering(saying(NAME));
        let cancelled = false;
        const { caller } = countingCaller(
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                cancel() {
                  cancelled = true;
                },
              }),
            ),
        );

        const logged = await naming(caller, targetFor(session));

        expect(cancelled).toBe(true);
        expect(logged.map((line) => line.result)).toEqual(["named"]);
      });

      it("reports once when the object then turns the name down", async () => {
        const session = await createdSession();
        providerAnswering(saying(NAME));
        const { caller, recorded, order } = countingCaller(undefined, () =>
          Response.json({ applied: false }),
        );

        const logged = await naming(caller, targetFor(session));

        expect(recorded).toHaveLength(1);
        expect(order).toEqual(["usage", "retitle"]);
        expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
        expect(logged.map((line) => line.result)).toEqual(["not_applied"]);
      });

      it("still names for a caller that takes no usage reports", async () => {
        const session = await createdSession();
        providerAnswering(saying(NAME));
        const { caller, retitles } = retitlingCaller();
        expect(caller.callRecordUsage).toBeUndefined();

        const logged = await naming(caller, targetFor(session));

        expect(retitles).toEqual([
          { sessionId: session.sessionId, title: NAME, indexTitleThen: FIRST_LINE },
        ]);
        expect(await indexTitle(session.sessionId)).toBe(NAME);
        expect(logged.map((line) => line.result)).toEqual(["named"]);
      });
    });

    it("asks nobody anything when the connection is no longer active", async () => {
      const session = await createdSession();
      await env.DB.prepare(
        "UPDATE model_connection SET status = 'revoked', credential_reference = '' WHERE connection_id = ?",
      )
        .bind(CONNECTION)
        .run();
      const provider = providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller();

      const logged = await naming(caller, targetFor(session));

      expect(provider.calls).toEqual([]);
      expect(retitles).toEqual([]);
      expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
      expect(logged.map((line) => line.result)).toEqual(["no_key"]);
    });

    it.each([
      ["unset", ""],
      ["malformed", "not-a-keyring"],
    ])("asks nobody anything when the keyring is %s", async (_what, keyring) => {
      const session = await createdSession();
      const provider = providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller();

      const logged = await naming(caller, targetFor(session), { ONCUE_BROKER_KEYRING: keyring });

      expect(provider.calls).toEqual([]);
      expect(retitles).toEqual([]);
      expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
      expect(logged.map((line) => line.result)).toEqual(["no_keyring"]);
    });

    it("does nothing at all for a caller that cannot rename", async () => {
      const session = await createdSession();
      const provider = providerAnswering(saying(NAME));

      const logged = await naming(okCaller(), targetFor(session));

      expect(provider.calls).toEqual([]);
      expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
      expect(logged).toEqual([]);
    });

    it.each([
      [
        "the object cannot be reached",
        () => {
          throw new Error("unreachable");
        },
      ],
      ["the object's answer is not JSON", () => new Response("<html>bad gateway</html>")],
      ["the object's answer is a JSON null", () => new Response("null")],
    ])("never rejects, and keeps the first-line name, when %s", async (_what, answer) => {
      const session = await createdSession();
      providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller(answer);

      const logged = await naming(caller, targetFor(session));

      expect(retitles).toHaveLength(1);
      expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
      expect(logged.map((line) => line.result)).toEqual(["failed"]);
    });

    it("never rejects when the index cannot be written, after the object took the name", async () => {
      const session = await createdSession();
      providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller();
      const logged = vi.spyOn(console, "log");
      const brokenDb = {
        prepare: (sql: string) => {
          if (sql.startsWith("UPDATE session_index")) {
            throw new Error("D1 is unavailable");
          }
          return env.DB.prepare(sql);
        },
      };
      try {
        await expect(
          nameSessionInBackground(
            { ...envWith({}), DB: brokenDb } as unknown as Env,
            caller,
            targetFor(session),
          ),
        ).resolves.toBeUndefined();
        expect(
          logged.mock.calls
            .map((call) => String(call[0]))
            .filter((line) => line.includes(NAMING_OPERATION))
            .map((line) => (JSON.parse(line) as { result: string }).result),
        ).toEqual(["failed"]);
      } finally {
        logged.mockRestore();
      }
      expect(retitles).toHaveLength(1);
      expect(await indexTitle(session.sessionId)).toBe(FIRST_LINE);
    });

    it("keeps the new name in the index when a snapshot planned before the rename drains after it", async () => {
      const session = await createdSession();
      const stub = env.SESSION.get(env.SESSION.idFromName(session.sessionId));
      const planned = "2026-09-05T00:05:00.000Z";
      // What the object owed the index while the session still had its first-line name.
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          `INSERT INTO outbox (id, session_id, sequence, fact_type, schema_version, payload_json, created_at, attempts)
           VALUES ('outbox_before_rename', ?, 7, 'session_index.snapshot', 1, ?, ?, 0)`,
          session.sessionId,
          JSON.stringify({
            state: "active",
            title: FIRST_LINE,
            lastActivityAt: planned,
            sandboxProviderRef: null,
            sandboxGeneration: 0,
            endedSandboxGeneration: null,
            waitingForUser: true,
            currentRunId: null,
            currentRunState: null,
          }),
          planned,
        );
      });
      const pendingRows = () =>
        runInDurableObject(stub, (_instance, state) => [
          ...state.storage.sql.exec<{ id: string }>("SELECT id FROM outbox"),
        ]);
      const indexRow = () =>
        env.DB.prepare(
          `SELECT title, state, last_projected_sequence AS sequence,
                  last_activity_at AS lastActivityAt, waiting_for_user AS waiting
             FROM session_index WHERE session_id = ?`,
        )
          .bind(session.sessionId)
          .first<Record<string, unknown>>();

      providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller();
      const list = await openListSocket(session.workspaceId);
      await vi.waitFor(() => expect(list.frames).toHaveLength(1));
      const logged = await naming(caller, targetFor(session));
      // The workspace's open lists are told once the row carries the name.
      await vi.waitFor(() => expect(list.paces()).toEqual(["now"]));

      // The naming step wrote the row itself; the older snapshot has not reached it yet.
      expect(logged.map((line) => line.result)).toEqual(["named"]);
      expect(retitles).toHaveLength(1);
      expect(await pendingRows()).toEqual([{ id: "outbox_before_rename" }]);
      expect(await indexRow()).toMatchObject({ title: NAME, state: "creating", sequence: 0 });

      await runInDurableObject(stub, (instance) =>
        (instance as unknown as { drainOutboxNow: () => Promise<void> }).drainOutboxNow(),
      );

      // The snapshot was applied whole, apart from the name it was planned with.
      expect(await pendingRows()).toEqual([]);
      expect(await indexRow()).toEqual({
        title: NAME,
        state: "active",
        sequence: 7,
        lastActivityAt: planned,
        waiting: 1,
      });
    });

    it("leaves another workspace's index row alone, whatever the object answers", async () => {
      const workspaceId = await giveWorkspaceARealKey();
      await env.DB.prepare(
        `INSERT INTO session_index (session_id, workspace_id, task_id, state, title, created_at, updated_at)
         VALUES ('ses_named_elsewhere', 'wsp_named_elsewhere', NULL, 'active', 'Their own name', ?, ?)`,
      )
        .bind(LONG_AGO, LONG_AGO)
        .run();
      providerAnswering(saying(NAME));
      const { caller, retitles } = retitlingCaller();

      await naming(caller, targetFor({ sessionId: "ses_named_elsewhere", workspaceId }));

      expect(retitles).toHaveLength(1);
      expect(await indexTitle("ses_named_elsewhere")).toBe("Their own name");
    });
  });

  describe("the real object caller", () => {
    it("renames a session its object holds, and is told no for an id with none", async () => {
      const sessionId = "ses_named_real_object";
      const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
      await runInDurableObject(stub, async (instance) => {
        await instance.createSession(createBody(sessionId, { workspaceId: "ws_named_real" }));
      });
      const caller = realObjectCaller(env);
      if (caller.callRetitle === undefined) {
        throw new Error("the real caller can rename");
      }

      const renamed = await caller.callRetitle(sessionId, NAME);
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toEqual({ applied: true });
      expect(await runInDurableObject(stub, (instance) => instance.readSession()?.title)).toBe(
        NAME,
      );

      const refused = await caller.callRetitle(sessionId, "Two\nlines");
      expect(await refused.json()).toEqual({ applied: false });
      expect(await runInDurableObject(stub, (instance) => instance.readSession()?.title)).toBe(
        NAME,
      );

      const absent = await caller.callRetitle("ses_named_real_never", NAME);
      expect(absent.status).toBe(200);
      expect(await absent.json()).toEqual({ applied: false });
    });

    it("adds a naming call to the ledger of a session its object holds, and writes nothing for an id with none", async () => {
      const sessionId = "ses_named_real_usage";
      const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
      await runInDurableObject(stub, async (instance) => {
        await instance.createSession(createBody(sessionId, { workspaceId: "ws_named_real" }));
      });
      const ledgerOf = (target: typeof stub) =>
        runInDurableObject(target, (_instance, state) =>
          state.storage.sql
            .exec<Record<string, string | number>>(
              "SELECT * FROM model_usage ORDER BY provider, model_id",
            )
            .toArray(),
        );
      const caller = realObjectCaller(env);
      if (caller.callRecordUsage === undefined) {
        throw new Error("the real caller can report usage");
      }
      const report = reportFor("claude-sonnet-4-5-20250929", {
        inputTokens: 70,
        cachedInputTokens: 400,
        cacheWriteTokens: 30,
        outputTokens: 8,
      });
      expect(await ledgerOf(stub)).toEqual([]);

      const recorded = await caller.callRecordUsage(sessionId, report);

      expect(recorded.status).toBe(200);
      // No run is working yet, so the object states the total at once.
      expect(await recorded.json()).toEqual({ kind: "recorded", emitted: true });
      const row = {
        provider: "anthropic",
        model_id: "claude-sonnet-4-5-20250929",
        calls: 1,
        interrupted_calls: 0,
        long_context_calls: 0,
        input_tokens: 70,
        cached_input_tokens: 400,
        cache_write_tokens: 30,
        cache_write_1h_tokens: 0,
        output_tokens: 8,
        reasoning_tokens: 0,
      };
      expect(await ledgerOf(stub)).toEqual([row]);

      // A second report is a second call: the naming step sends each call once.
      const again = await caller.callRecordUsage(sessionId, report);
      expect(((await again.json()) as { kind: string }).kind).toBe("recorded");
      expect(await ledgerOf(stub)).toEqual([
        {
          ...row,
          calls: 2,
          input_tokens: 140,
          cached_input_tokens: 800,
          cache_write_tokens: 60,
          output_tokens: 16,
        },
      ]);

      const absent = await caller.callRecordUsage("ses_named_real_usage_never", report);
      expect(absent.status).toBe(200);
      expect(await absent.json()).toEqual({ kind: "no_session" });
    });
  });
});

describe("handleCreateSession", () => {
  it("denies an unauthenticated request", async () => {
    const response = await handleCreateSession(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody()),
      }),
      env,
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(401);
  });

  it("denies a verified subject that is not on the allowlist", async () => {
    const double = await clerkDouble();
    const request = await postJsonAs(double, "user_blocked", requestBody());

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "someone_else" }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(403);
  });

  it("rejects malformed JSON with 400 malformed_json", async () => {
    const subject = "user_sends_garbage";
    const double = await clerkDouble();
    const request = await postRequestAs(double, subject, "{not json");

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "malformed_json" });
  });

  it("rejects a JSON body that is not an object with reason not_an_object", async () => {
    const subject = "user_sends_an_array";
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, [1, 2, 3]);

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request", reason: "not_an_object" });
  });

  it("rejects a missing commandId with reason command_id", async () => {
    const subject = "user_omits_command_id";
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, {
      instruction: { messageId: "msg_1", text: "Fix it", attachments: [] },
    });

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request", reason: "command_id" });
  });

  it("rejects an instruction the protocol schema rejects, with reason instruction", async () => {
    const subject = "user_sends_bad_instruction";
    const double = await clerkDouble();
    const request = await postJsonAs(
      double,
      subject,
      requestBody({
        instruction: { messageId: "msg_1", attachments: [] } as unknown as RawInstruction,
      }),
    );

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(400);
    const result = (await response.json()) as { error: string; reason: string };
    expect(result.error).toBe("invalid_request");
    expect(result.reason).toBe("instruction");
  });

  it("refuses a fake driver hint from a hosted environment with reason fake_driver", async () => {
    const subject = "user_tries_fake_hosted";
    const double = await clerkDouble();
    const request = await postJsonAs(
      double,
      subject,
      requestBody({ fake: { scriptName: "seven-event", framePacingMs: 50 } }),
    );

    const response = await handleCreateSession(
      request,
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ONCUE_ENV: "hosted",
      }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request", reason: "fake_driver" });
  });

  it("refuses a malformed fake driver hint locally with reason fake_driver", async () => {
    const subject = "user_sends_bad_fake_hint";
    const double = await clerkDouble();
    const request = await postJsonAs(
      double,
      subject,
      requestBody({ fake: { scriptName: "not-a-real-script", framePacingMs: 50 } }),
    );

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request", reason: "fake_driver" });
  });

  it("honours a valid fake driver hint locally, overriding the default script and pacing", async () => {
    const subject = "user_honours_fake_hint_locally";
    const { caller, bodies } = capturingCaller();
    const double = await clerkDouble();
    const request = await postJsonAs(
      double,
      subject,
      requestBody({ fake: { scriptName: "long-stream", framePacingMs: 5 } }),
    );

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      caller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.scriptName).toBe("long-stream");
    expect(bodies[0]?.framePacingMs).toBe(5);
  });

  it("falls back to the seven-event default at 120ms when no fake hint is given", async () => {
    const subject = "user_gets_the_default_driver";
    const { caller, bodies } = capturingCaller();
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, requestBody());

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      caller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    expect(bodies[0]?.scriptName).toBe("seven-event");
    expect(bodies[0]?.framePacingMs).toBe(120);
  });

  it("carries the user's request to skip the required checks to the object, false when absent", async () => {
    const subject = "user_skips_required_checks";
    const { caller, bodies } = capturingCaller();
    const double = await clerkDouble();
    const env = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });

    const skipping = await handleCreateSession(
      await postJsonAs(double, subject, requestBody({ skipRequiredChecks: true })),
      env,
      caller,
      createAllowlistCache(),
    );
    expect(skipping.status).toBe(201);
    expect(bodies[0]?.skipRequiredChecks).toBe(true);

    const plain = await handleCreateSession(
      await postJsonAs(double, subject, requestBody({ commandId: "cmd_2" })),
      env,
      caller,
      createAllowlistCache(),
    );
    expect(plain.status).toBe(201);
    expect(bodies[1]?.skipRequiredChecks).toBe(false);

    const refused = await handleCreateSession(
      await postJsonAs(double, subject, requestBody({ skipRequiredChecks: "yes" })),
      env,
      caller,
      createAllowlistCache(),
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: "invalid_request",
      reason: "skip_required_checks",
    });
    expect(bodies).toHaveLength(2);
  });

  it("claims the first message's uploads for the new session and hands the object the Worker's record of each (composer attachments)", async () => {
    const subject = "user_attaches_on_home";
    const workspaceId = await deriveWorkspaceId(subject);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO message_attachment (attachment_id, workspace_id, uploaded_by_user_id, session_id, name,
         content_type, kind, byte_size, sha256, object_key, created_at, claimed_at)
       VALUES (?, ?, 'u', NULL, 'screen.png', 'image/png', 'image', 12, 'x', ?, '2026-09-27T00:00:00.000Z', NULL)`,
    )
      .bind(id, workspaceId, `workspaces/${workspaceId}/attachments/${id}`)
      .run();
    const { caller, bodies } = capturingCaller();
    const double = await clerkDouble();
    const testEnv = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });
    const claimed = {
      artifactId: id,
      kind: "file",
      contentType: "text/html",
      byteSize: 1,
      label: "not the name",
    };

    const response = await handleCreateSession(
      await postJsonAs(
        double,
        subject,
        requestBody({
          commandId: "cmd_attach",
          instruction: { messageId: "msg_1", text: "Look", attachments: [claimed] },
        }),
      ),
      testEnv,
      caller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    const { sessionId } = (await response.json()) as { sessionId: string };
    const sent = bodies[0] as { instruction: { attachments: unknown[] } };
    expect(sent.instruction.attachments).toEqual([
      { artifactId: id, kind: "file", contentType: "image/png", byteSize: 12, label: "screen.png" },
    ]);
    const row = await env.DB.prepare(
      "SELECT session_id FROM message_attachment WHERE attachment_id = ?",
    )
      .bind(id)
      .first<{ session_id: string }>();
    expect(row?.session_id).toBe(sessionId);

    // One the workspace never uploaded refuses the launch and creates nothing.
    const refused = await handleCreateSession(
      await postJsonAs(
        double,
        subject,
        requestBody({
          commandId: "cmd_attach_missing",
          instruction: {
            messageId: "msg_1",
            text: "Look",
            attachments: [{ ...claimed, artifactId: "att_never_uploaded" }],
          },
        }),
      ),
      testEnv,
      caller,
      createAllowlistCache(),
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: "invalid_request",
      reason: "attachments",
      detail: "an attachment is not available; upload it again",
    });
    expect(bodies).toHaveLength(1);
  });

  it("mints a UUIDv5-shaped session id, inserts a creating row with the VERIFIED workspace id and a derived title, and returns 201 on success", async () => {
    const subject = "user_creates_session";
    const double = await clerkDouble();
    const request = await postJsonAs(
      double,
      subject,
      requestBody({
        instruction: { messageId: "msg_1", text: "Fix the bug\nmore detail", attachments: [] },
      }),
    );

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    const result = (await response.json()) as { sessionId: string; plan: string };
    expect(result.plan).toBe("accept");
    expect(result.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    const row = await env.DB.prepare(
      "SELECT state, workspace_id, title FROM session_index WHERE session_id = ?",
    )
      .bind(result.sessionId)
      .first<{ state: string; workspace_id: string; title: string | null }>();
    expect(row).toEqual({
      state: "creating",
      workspace_id: await deriveWorkspaceId(subject),
      title: "Fix the bug",
    });
  });

  it("derives the same session id for a retry with the same commandId, and the object's already_processed answer becomes a 200", async () => {
    const subject = "user_retries_create";
    let calls = 0;
    const idempotentCaller: ObjectCaller = {
      async callCreate(sessionId) {
        calls += 1;
        const plan = calls === 1 ? "accept" : "already_processed";
        return Response.json({ sessionId, runId: "run_1", plan });
      },
    };
    const double = await clerkDouble();
    const body = requestBody({ commandId: "cmd_retry_1" });

    const first = await handleCreateSession(
      await postJsonAs(double, subject, body),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      idempotentCaller,
      createAllowlistCache(),
    );
    expect(first.status).toBe(201);
    const firstResult = (await first.json()) as { sessionId: string; plan: string };
    expect(firstResult.plan).toBe("accept");

    const second = await handleCreateSession(
      await postJsonAs(double, subject, body),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      idempotentCaller,
      createAllowlistCache(),
    );
    expect(second.status).toBe(200);
    const secondResult = (await second.json()) as { sessionId: string; plan: string };
    expect(secondResult.plan).toBe("already_processed");
    expect(secondResult.sessionId).toBe(firstResult.sessionId);
  });

  it("ignores any body-supplied workspaceId or ownerUserId, using the verified actor instead", async () => {
    const subject = "user_cannot_forge_workspace";
    const double = await clerkDouble();
    const forgedBody = {
      ...requestBody(),
      workspaceId: "wsp_attacker_controlled",
      ownerUserId: "usr_attacker_controlled",
    };
    const request = await postJsonAs(double, subject, forgedBody);

    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      caller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.workspaceId).toBe(await deriveWorkspaceId(subject));
    expect(bodies[0]?.ownerUserId).toBe(await deriveUserId(subject));
  });

  it("fails closed with the literal 'admission stopped' body when run admission is stopped", async () => {
    await env.DB.prepare(
      "UPDATE platform_control SET run_admission = 'stopped' WHERE id = 1",
    ).run();

    const subject = "user_admission_stopped";
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, requestBody());

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(503);
    const result = (await response.json()) as { error: string };
    expect(result.error).toBe("admission stopped");

    await env.DB.prepare("UPDATE platform_control SET run_admission = 'open' WHERE id = 1").run();
  });

  it("reports another refusal reason distinctly from admission_stopped", async () => {
    await env.DB.prepare(
      "UPDATE platform_control SET workspace_concurrent_sandbox_cap = 0 WHERE id = 1",
    ).run();

    const subject = "user_workspace_cap";
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, requestBody());

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      okCaller(),
      createAllowlistCache(),
    );
    expect(response.status).toBe(503);
    const result = (await response.json()) as { error: string };
    expect(result.error).toBe("admission refused: workspace_cap_reached");

    await env.DB.prepare(
      "UPDATE platform_control SET workspace_concurrent_sandbox_cap = 3 WHERE id = 1",
    ).run();
  });

  it("leaves the creating row in place when the call to the object throws, and the sweep later removes it (step-3 failure)", async () => {
    const subject = "user_object_throws";
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, requestBody());
    const throwingCaller: ObjectCaller = {
      async callCreate() {
        throw new Error("network error reaching the object");
      },
    };

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      throwingCaller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(502);
    const result = (await response.json()) as { sessionId: string; error: string };
    expect(result.error).toBe("failed to reach the session object");

    const beforeSweep = await env.DB.prepare("SELECT state FROM session_index WHERE session_id = ?")
      .bind(result.sessionId)
      .first<{ state: string }>();
    expect(beforeSweep).toEqual({ state: "creating" });

    // The row is fresh, so a sweep "now" does not remove it yet.
    const removedNow = await sweepCreatingSessions(env.DB, noSession, new Date());
    expect(removedNow).toBe(0);
    const stillThere = await env.DB.prepare("SELECT state FROM session_index WHERE session_id = ?")
      .bind(result.sessionId)
      .first<{ state: string }>();
    expect(stillThere).toEqual({ state: "creating" });

    // Sweeping from far enough in the future age it past the bounded window.
    const farFuture = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const removedLater = await sweepCreatingSessions(env.DB, noSession, farFuture);
    expect(removedLater).toBe(1);
    const afterSweep = await env.DB.prepare("SELECT state FROM session_index WHERE session_id = ?")
      .bind(result.sessionId)
      .first<{ state: string }>();
    expect(afterSweep).toBeNull();
  });

  it("answers 410 and keeps no row when a delete reached the session's object first", async () => {
    const subject = "user_object_tombstoned";
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, requestBody());
    const tombstoned: ObjectCaller = {
      async callCreate(sessionId) {
        return Response.json({ sessionId, runId: "run_x", plan: "deleted" });
      },
    };

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      tombstoned,
      createAllowlistCache(),
    );

    expect(response.status).toBe(410);
    const result = (await response.json()) as { sessionId: string; error: string };
    expect(result.error).toBe("session_deleted");
    expect(
      await env.DB.prepare("SELECT state FROM session_index WHERE session_id = ?")
        .bind(result.sessionId)
        .first(),
    ).toBeNull();
  });

  it("hands a refused create's uploads back only when its own row went, never those of a session still being deleted", async () => {
    const subject = "user_retries_deleted";
    const workspaceId = await deriveWorkspaceId(subject);
    const double = await clerkDouble();
    const testEnv = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });
    const upload = async (): Promise<string> => {
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO message_attachment (attachment_id, workspace_id, uploaded_by_user_id, session_id, name,
           content_type, kind, byte_size, sha256, object_key, created_at, claimed_at)
         VALUES (?, ?, 'u', NULL, 'screen.png', 'image/png', 'image', 12, 'x', ?, '2026-09-27T00:00:00.000Z', NULL)`,
      )
        .bind(id, workspaceId, `workspaces/${workspaceId}/attachments/${id}`)
        .run();
      return id;
    };
    const create = async (commandId: string, attachmentId: string, caller: ObjectCaller) =>
      handleCreateSession(
        await postJsonAs(
          double,
          subject,
          requestBody({
            commandId,
            instruction: {
              messageId: "msg_1",
              text: "Look",
              attachments: [
                {
                  artifactId: attachmentId,
                  kind: "file",
                  contentType: "text/html",
                  byteSize: 1,
                  label: "not the name",
                },
              ],
            },
          }),
        ),
        testEnv,
        caller,
        createAllowlistCache(),
      );
    const claimedBy = async (attachmentId: string) =>
      (
        await env.DB.prepare("SELECT session_id FROM message_attachment WHERE attachment_id = ?")
          .bind(attachmentId)
          .first<{ session_id: string | null }>()
      )?.session_id;
    const tombstoned: ObjectCaller = {
      async callCreate(sessionId) {
        return Response.json({ sessionId, runId: "run_x", plan: "deleted" });
      },
    };

    // A session that was made, then deleted: its row and its uploads are the deletion job's.
    const kept = await upload();
    const made = await create("cmd_retry_deleted", kept, capturingCaller().caller);
    expect(made.status).toBe(201);
    const { sessionId } = (await made.json()) as { sessionId: string };
    await env.DB.prepare("UPDATE session_index SET state = 'deletion_pending' WHERE session_id = ?")
      .bind(sessionId)
      .run();

    const retried = await create("cmd_retry_deleted", kept, tombstoned);

    expect(retried.status).toBe(410);
    expect(await claimedBy(kept)).toBe(sessionId);
    expect(
      await env.DB.prepare("SELECT state FROM session_index WHERE session_id = ?")
        .bind(sessionId)
        .first(),
    ).toEqual({ state: "deletion_pending" });

    // A create that made nothing: its own row goes, and its uploads go back to the workspace.
    const released = await upload();
    const refused = await create("cmd_never_made", released, tombstoned);

    expect(refused.status).toBe(410);
    expect(await claimedBy(released)).toBeNull();
  });

  it("reports a 502 when the object answers but rejects creation", async () => {
    const subject = "user_object_rejects";
    const double = await clerkDouble();
    const request = await postJsonAs(double, subject, requestBody());
    const rejectingCaller: ObjectCaller = {
      async callCreate() {
        return Response.json({ error: "nope" }, { status: 500 });
      },
    };

    const response = await handleCreateSession(
      request,
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      rejectingCaller,
      createAllowlistCache(),
    );
    expect(response.status).toBe(502);
    const result = (await response.json()) as { error: string };
    expect(result.error).toBe("the session object rejected creation");
  });
});

describe("sweepCreatingSessions", () => {
  const OLD = "2026-01-01T00:00:00.000Z";
  async function seed(sessionId: string, state: string, createdAt: string): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO session_index (session_id, workspace_id, task_id, state, created_at, updated_at)
       VALUES (?, 'ws_sweep', NULL, ?, ?, ?)`,
    )
      .bind(sessionId, state, createdAt, createdAt)
      .run();
  }
  async function remaining(): Promise<string[]> {
    const rows = await env.DB.prepare(
      "SELECT session_id FROM session_index WHERE workspace_id = 'ws_sweep' ORDER BY session_id",
    ).all<{ session_id: string }>();
    return rows.results.map((row) => row.session_id);
  }

  it("returns 0 when there is nothing to sweep", async () => {
    const removed = await sweepCreatingSessions(
      env.DB,
      noSession,
      new Date(Date.now() + 24 * 60 * 60 * 1000),
    );
    expect(removed).toBe(0);
  });

  it("removes only stale creating rows, never a session that left creating", async () => {
    const now = new Date("2026-09-27T12:00:00.000Z");
    await seed("ses_stale", "creating", OLD);
    await seed("ses_fresh", "creating", new Date(now.getTime() - 60_000).toISOString());
    await seed("ses_active", "active", OLD);
    await seed("ses_archived", "archived", OLD);
    await seed("ses_deleting", "deletion_pending", OLD);

    expect(await sweepCreatingSessions(env.DB, noSession, now)).toBe(1);
    expect(await remaining()).toEqual(["ses_active", "ses_archived", "ses_deleting", "ses_fresh"]);
  });

  // The window is an hour, so a session whose first projection a D1 outage
  // delayed keeps its row unless the outage lasted that long.
  it("keeps a creating row for an hour and sweeps it after", async () => {
    expect(CREATING_SWEEP_MAX_AGE_MS).toBe(60 * 60 * 1000);
    const now = new Date("2026-09-27T12:00:00.000Z");
    const minutesAgo = (minutes: number) =>
      new Date(now.getTime() - minutes * 60 * 1000).toISOString();
    await seed("ses_59_minutes", "creating", minutesAgo(59));
    await seed("ses_61_minutes", "creating", minutesAgo(61));

    expect(await sweepCreatingSessions(env.DB, noSession, now)).toBe(1);
    expect(await remaining()).toEqual(["ses_59_minutes"]);
  });

  it("deletes at most one batch per run, oldest first, and drains a backlog over runs", async () => {
    const now = new Date("2026-09-27T12:00:00.000Z");
    const extra = 5;
    for (let index = 0; index < CREATING_SWEEP_BATCH + extra; index += 1) {
      // Oldest first by created_at; the ids sort the same way.
      const at = new Date(Date.parse(OLD) + index * 1000).toISOString();
      await seed(`ses_${String(index).padStart(4, "0")}`, "creating", at);
    }

    expect(await sweepCreatingSessions(env.DB, noSession, now)).toBe(CREATING_SWEEP_BATCH);
    const left = await remaining();
    expect(left).toHaveLength(extra);
    // The newest survived the first run: the batch took the oldest.
    expect(left[0]).toBe(`ses_${String(CREATING_SWEEP_BATCH).padStart(4, "0")}`);

    expect(await sweepCreatingSessions(env.DB, noSession, now)).toBe(extra);
    expect(await remaining()).toEqual([]);
  });

  it("keeps a stale row whose object committed a session, and one whose object cannot answer", async () => {
    const now = new Date("2026-09-27T12:00:00.000Z");
    await seed("ses_committed", "creating", OLD);
    await seed("ses_unreachable", "creating", OLD);
    await seed("ses_never", "creating", OLD);
    const asked: string[] = [];
    const probe = async (sessionId: string) => {
      asked.push(sessionId);
      if (sessionId === "ses_unreachable") {
        throw new Error("the object did not answer");
      }
      return sessionId === "ses_committed";
    };

    expect(await sweepCreatingSessions(env.DB, probe, now)).toBe(1);
    expect(await remaining()).toEqual(["ses_committed", "ses_unreachable"]);
    expect(asked.sort()).toEqual(["ses_committed", "ses_never", "ses_unreachable"]);
  });

  it("asks the real object: one that committed keeps its row, an id never used loses it", async () => {
    const now = new Date(Date.now() + 2 * 60 * 60 * 1000);
    await seed("ses_probe_real_never", "creating", OLD);
    await seed("ses_probe_real_committed", "creating", OLD);
    await runInDurableObject(
      env.SESSION.get(env.SESSION.idFromName("ses_probe_real_committed")),
      async (instance) => {
        await instance.createSession(
          createBody("ses_probe_real_committed", { workspaceId: "ws_sweep" }),
        );
      },
    );
    // Its first projection would have moved the row; put it back to stuck.
    await env.DB.prepare(
      "UPDATE session_index SET state = 'creating', last_projected_sequence = 0 WHERE session_id = ?",
    )
      .bind("ses_probe_real_committed")
      .run();

    expect(await sweepCreatingSessions(env.DB, realSessionProbe(env), now)).toBe(1);
    expect(await remaining()).toEqual(["ses_probe_real_committed"]);
  });

  it("treats an object that answers with an error as unable to tell", async () => {
    const failing = {
      ...env,
      SESSION: {
        idFromName: () => "x",
        get: () => ({ fetch: async () => new Response("no", { status: 500 }) }),
      },
    } as unknown as Env;
    await expect(realSessionProbe(failing)("ses_any")).rejects.toThrow("answered 500");
  });

  // Timer work must be bounded and indexed: SQLite's plan shows the select
  // walks the partial index and the delete finds rows by key.
  it("reads through the partial creating index and deletes by primary key", async () => {
    const plan = async (sql: string, ...params: unknown[]) =>
      (
        await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...params)
          .all<{ detail: string }>()
      ).results.map((row) => row.detail);
    const select = await plan(CREATING_SWEEP_SQL, OLD, CREATING_SWEEP_BATCH);
    const remove = await plan(CREATING_DELETE_SQL, "ses_x");

    expect(select.some((detail) => detail.includes("idx_session_index_creating_sweep"))).toBe(true);
    expect(remove.some((detail) => /PRIMARY KEY|sqlite_autoindex_session_index/.test(detail))).toBe(
      true,
    );
    expect([...select, ...remove].filter((detail) => /^SCAN session_index$/.test(detail))).toEqual(
      [],
    );
  });
});

// Record 07 at the route. Cases seed a real installation and repository
// connection and reach GitHub through `worker/test/github-double.ts` via a
// stubbed global `fetch`. A request naming no repository behaves as before.
const GITHUB_ENV = {
  ...(await githubTestSettings()),
  ONCUE_GITHUB_API_ORIGIN: "https://github.double",
};

describe("creating a session with a repository", () => {
  const BRANCH_SUBJECT = "user_with_a_repo";
  const INSTALLATION_ID = 4001;
  const REPOSITORY_ID = 501;
  const BASE_SHA = "3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39";
  const NOW = "2026-09-05T00:00:00.000Z";

  async function seedRepository(
    subject: string,
    options: {
      repositoryStatus?: string;
      installationStatus?: string;
      repositoryConnectionId?: string;
      /** The verified GitHub user's login (migration 0025); absent leaves it NULL, as on an older row. */
      login?: string;
    } = {},
  ): Promise<{ workspaceId: string; repositoryConnectionId: string }> {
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
    const rowId = await deriveInstallationRowId(workspaceId, INSTALLATION_ID);
    // `last_verified_at` is NOW-as-in-the-test's clock, so `verifyInstallation`
    // takes its inside-the-window path and makes no network call. The refresh
    // path has its own coverage in `worker/github/install.test.ts`.
    await env.DB.prepare(
      `INSERT INTO github_installation (
         installation_row_id, workspace_id, github_installation_id, github_user_id, github_user_login,
         account_login, account_type, status, user_token_reference, refresh_token_reference,
         user_token_expires_at, refresh_token_expires_at, last_verified_at, created_at, updated_at
       ) VALUES (?, ?, ?, 42, ?, 'acme', 'Organization', ?, 'oncue1.1.n.c', 'oncue1.1.n.r', ?, ?, ?, ?, ?)`,
    )
      .bind(
        rowId,
        workspaceId,
        INSTALLATION_ID,
        options.login ?? null,
        options.installationStatus ?? "active",
        new Date(Date.now() + 3_600_000).toISOString(),
        new Date(Date.now() + 86_400_000).toISOString(),
        new Date().toISOString(),
        NOW,
        NOW,
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO repository_connection (
         repository_connection_id, workspace_id, installation_row_id, github_repository_id,
         full_name, default_branch, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'acme/widgets', 'main', ?, ?, ?)`,
    )
      .bind(
        options.repositoryConnectionId ?? "rc_1",
        workspaceId,
        rowId,
        REPOSITORY_ID,
        options.repositoryStatus ?? "verified",
        NOW,
        NOW,
      )
      .run();
    return { workspaceId, repositoryConnectionId: options.repositoryConnectionId ?? "rc_1" };
  }

  function githubDouble(): ReturnType<typeof createGitHubDouble> {
    return createGitHubDouble({
      users: [{ id: 42, login: "octocat" }],
      installations: [
        {
          installationId: INSTALLATION_ID,
          account: { login: "acme", type: "Organization" },
          appSlug: "oncue-local",
          visibleToUserIds: [42],
        },
      ],
      repositoriesByInstallation: {
        [INSTALLATION_ID]: [{ id: REPOSITORY_ID, fullName: "acme/widgets", defaultBranch: "main" }],
      },
      refsByRepository: { "acme/widgets": { main: BASE_SHA } },
    });
  }

  async function create(
    body: Record<string, unknown>,
    overrides: Record<string, string | undefined> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const double = await clerkDouble();
    const request = await postJsonAs(double, BRANCH_SUBJECT, body);
    const response = await handleCreateSession(
      request,
      {
        ...env,
        ...GITHUB_ENV,
        ...overrides,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: BRANCH_SUBJECT,
      } as unknown as Env,
      okCaller(),
      createAllowlistCache(),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  /** The same request, returning what the session object was handed. */
  async function createCapturing(
    body: Record<string, unknown>,
  ): Promise<{ status: number; sent: Record<string, unknown> | undefined }> {
    const double = await clerkDouble();
    const request = await postJsonAs(double, BRANCH_SUBJECT, body);
    const { caller, bodies } = capturingCaller();
    const response = await handleCreateSession(
      request,
      {
        ...env,
        ...GITHUB_ENV,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: BRANCH_SUBJECT,
      } as unknown as Env,
      caller,
      createAllowlistCache(),
    );
    return { status: response.status, sent: bodies[0] };
  }

  beforeEach(async () => {
    await env.DB.batch([
      // First: both reference a repository connection.
      env.DB.prepare("DELETE FROM repository_secret_disclosure"),
      env.DB.prepare("DELETE FROM development_secret"),
      env.DB.prepare("DELETE FROM repository_connection"),
      env.DB.prepare("DELETE FROM github_installation"),
    ]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("leaves a new branch unnamed at creation, and creates nothing on GitHub", async () => {
    await seedRepository(BRANCH_SUBJECT);
    const double = githubDouble();
    vi.stubGlobal("fetch", double.fetchImpl);

    const result = await create(requestBody({ repositoryConnectionId: "rc_1" }));

    expect(result.status).toBe(201);
    const row = await env.DB.prepare(
      "SELECT repository_connection_id, task_branch, base_commit_sha, branch_mode FROM session_index WHERE session_id = ?",
    )
      .bind(result.body.sessionId)
      .first<{
        repository_connection_id: string;
        task_branch: string | null;
        base_commit_sha: string;
        branch_mode: string;
      }>();
    expect(row?.repository_connection_id).toBe("rc_1");
    // Record 07: the first push names the branch from what the work became,
    // so a session that never pushes holds and leaves no name.
    expect(row?.task_branch).toBeNull();
    expect(row?.branch_mode).toBe("new_branch");
    expect(row?.base_commit_sha).toBe(BASE_SHA);
    expect(double.calls.filter((call) => call.path.endsWith("/git/refs"))).toEqual([]);
  });

  it("hands the base branch and the commit to the session object, and no branch name", async () => {
    await seedRepository(BRANCH_SUBJECT);
    vi.stubGlobal("fetch", githubDouble().fetchImpl);
    const { caller, bodies } = capturingCaller();
    const double = await clerkDouble();

    await handleCreateSession(
      await postJsonAs(double, BRANCH_SUBJECT, requestBody({ repositoryConnectionId: "rc_1" })),
      {
        ...env,
        ...GITHUB_ENV,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: BRANCH_SUBJECT,
      } as unknown as Env,
      caller,
      createAllowlistCache(),
    );

    expect(bodies.at(0)?.taskBranch).toBeNull();
    expect(bodies.at(0)?.baseCommitSha).toBe(BASE_SHA);
    // The identifiers the object mints the git grant from travel too. An
    // installation with no login yet sends no author: OnCue writes the commits.
    expect(bodies.at(0)?.repository).toEqual({
      installationId: INSTALLATION_ID,
      repositoryId: REPOSITORY_ID,
      fullName: "acme/widgets",
      cloneUrl: "https://github.double/acme/widgets.git",
      taskBranch: null,
      baseSha: BASE_SHA,
      // What the clone and a draft pull request need: the base branch, and this app's own origin.
      baseBranch: "main",
      appOrigin: "https://worker",
    });
  });

  it("names the verified GitHub user, at their no-reply address, as the author of the session's commits", async () => {
    await seedRepository(BRANCH_SUBJECT, { login: "octocat" });
    vi.stubGlobal("fetch", githubDouble().fetchImpl);
    const { caller, bodies } = capturingCaller();
    const double = await clerkDouble();
    await handleCreateSession(
      await postJsonAs(double, BRANCH_SUBJECT, requestBody({ repositoryConnectionId: "rc_1" })),
      {
        ...env,
        ...GITHUB_ENV,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: BRANCH_SUBJECT,
      } as unknown as Env,
      caller,
      createAllowlistCache(),
    );
    expect(bodies.at(0)?.repository).toMatchObject({
      commitAuthor: { name: "octocat", email: "42+octocat@users.noreply.github.com" },
    });
  });

  it("answers a retried create with the same session, and refuses nothing over a name another session holds", async () => {
    await seedRepository(BRANCH_SUBJECT);
    vi.stubGlobal("fetch", githubDouble().fetchImpl);
    const first = await create(
      requestBody({ repositoryConnectionId: "rc_1", commandId: "cmd_named" }),
    );
    expect(first.status).toBe(201);
    const sessionId = String(first.body.sessionId);
    const again = await create(
      requestBody({ repositoryConnectionId: "rc_1", commandId: "cmd_named" }),
    );
    expect(again.body.sessionId).toBe(sessionId);

    // Another session already holds the name the next session's first push
    // would try first. Creation names nothing, so nothing is refused.
    const nextId = await deriveSessionId(await deriveWorkspaceId(BRANCH_SUBJECT), "cmd_named_2");
    await env.DB.prepare(
      `INSERT INTO session_index (session_id, workspace_id, task_id, state, repository_connection_id, task_branch, created_at, updated_at)
       VALUES ('ses_name_holder', ?, NULL, 'active', 'rc_1', ?, ?, ?)`,
    )
      .bind(await deriveWorkspaceId(BRANCH_SUBJECT), taskBranchName("Fix it", nextId, 0), NOW, NOW)
      .run();
    const second = await create(
      requestBody({ repositoryConnectionId: "rc_1", commandId: "cmd_named_2" }),
    );
    expect(second.status).toBe(201);
    expect(second.body.sessionId).toBe(nextId);
    const unnamed = await env.DB.prepare(
      "SELECT task_branch FROM session_index WHERE session_id = ?",
    )
      .bind(nextId)
      .first<{ task_branch: string | null }>();
    expect(unnamed?.task_branch).toBeNull();
  });

  // Record 07: GitHub reads an empty `repository_ids` as every repository, so
  // this asserts on what the double actually received.
  it("mints one token narrowed to that one repository, read for the project file, and revokes it", async () => {
    await seedRepository(BRANCH_SUBJECT);
    const double = githubDouble();
    vi.stubGlobal("fetch", double.fetchImpl);

    await create(requestBody({ repositoryConnectionId: "rc_1" }));

    const mints = double.calls.filter((call) => call.path.includes("access_tokens"));
    expect(mints.map((call) => call.tokenNarrowing)).toEqual([
      // The declaration is read before anything is created, with no write token:
      // the branch is pushed later under the push grant's own token.
      { repositoryIds: [REPOSITORY_ID], permissions: { contents: "read" } },
    ]);
    const revocations = double.calls.filter((call) => call.path === "/installation/token");
    expect(revocations.map((call) => call.tokenRevoked)).toEqual([true]);
  });

  describe("with a project file that declares secrets", () => {
    const FILE = "secrets:\n  required:\n    - DATABASE_URL\n  optional:\n    - STRIPE_TEST_KEY\n";

    async function declaring(saved: readonly string[]) {
      const { workspaceId } = await seedRepository(BRANCH_SUBJECT);
      await env.DB.prepare("DELETE FROM repository_secret_disclosure").run();
      await env.DB.prepare("DELETE FROM development_secret").run();
      for (const name of saved) {
        await env.DB.prepare(
          `INSERT INTO development_secret (
             secret_id, workspace_id, repository_connection_id, name, value_reference, status, created_at, updated_at
           ) VALUES (?, ?, 'rc_1', ?, 'oncue1.1.n.v', 'active', ?, ?)`,
        )
          .bind(`dsc_${name}`, workspaceId, name, NOW, NOW)
          .run();
      }
      const double = githubDouble();
      double.setFile("acme/widgets", ".oncue/project.yaml", FILE);
      vi.stubGlobal("fetch", double.fetchImpl);
      return double;
    }

    const branchesCreated = (double: ReturnType<typeof githubDouble>) =>
      double.calls.filter((call) => call.method === "POST" && call.path.endsWith("/git/refs"));

    it("refuses a launch that never saw the card, and creates nothing", async () => {
      const double = await declaring(["DATABASE_URL"]);

      const created = await create(requestBody({ repositoryConnectionId: "rc_1" }));

      expect(created).toEqual({
        status: 409,
        body: { error: "secrets_disclosure", reason: "disclosure_required", baseSha: BASE_SHA },
      });
      expect(branchesCreated(double)).toEqual([]);
      const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM session_index").first();
      expect(rows).toEqual({ n: 0 });
    });

    it("launches with the card's answer and hands the object names only", async () => {
      await declaring(["DATABASE_URL", "STRIPE_TEST_KEY"]);
      const created = await createCapturing(
        requestBody({
          repositoryConnectionId: "rc_1",
          secrets: { baseSha: BASE_SHA, optional: ["STRIPE_TEST_KEY"] },
        }),
      );

      expect(created.status).toBe(201);
      expect(created.sent?.secrets).toEqual({
        baseSha: BASE_SHA,
        pinned: [
          { name: "DATABASE_URL", kind: "required", selected: true },
          { name: "STRIPE_TEST_KEY", kind: "optional", selected: true },
        ],
        missingRequired: [],
        declarationInvalid: false,
      });
      expect(JSON.stringify(created.sent)).not.toContain("oncue1.");
      const remembered = await env.DB.prepare(
        "SELECT names_json FROM repository_secret_disclosure WHERE repository_connection_id = 'rc_1'",
      ).first<{ names_json: string }>();
      expect(JSON.parse(remembered?.names_json ?? "[]")).toEqual([
        "DATABASE_URL",
        "STRIPE_TEST_KEY",
      ]);
    });

    it.each([
      ["a name the file does not declare", { optional: ["DEPLOY_KEY"] }, 400, "undeclared_name"],
      ["a name with nothing saved", { optional: ["STRIPE_TEST_KEY"] }, 400, "unsaved_name"],
    ])("refuses %s, whatever the browser claims", async (_label, answer, status, reason) => {
      const double = await declaring(["DATABASE_URL"]);
      const created = await create(
        requestBody({ repositoryConnectionId: "rc_1", secrets: { baseSha: BASE_SHA, ...answer } }),
      );
      expect(created).toMatchObject({ status, body: { reason } });
      expect(branchesCreated(double)).toEqual([]);
    });

    it("needs an explicit start-anyway when a required secret is missing, and records which", async () => {
      await declaring([]);
      const answer = { baseSha: BASE_SHA, optional: [] };
      expect(
        await create(requestBody({ repositoryConnectionId: "rc_1", secrets: answer })),
      ).toMatchObject({ status: 409, body: { reason: "missing_required" } });

      const created = await createCapturing(
        requestBody({
          repositoryConnectionId: "rc_1",
          secrets: { ...answer, startWithoutMissing: true },
        }),
      );
      expect(created.status).toBe(201);
      expect(created.sent?.secrets).toMatchObject({ missingRequired: ["DATABASE_URL"] });
    });

    it("refuses when the base moved since the card was drawn", async () => {
      const double = await declaring(["DATABASE_URL"]);
      const shown = "9".repeat(40);
      double.setFile("acme/widgets", ".oncue/project.yaml", FILE, { ref: shown });

      const created = await create(
        requestBody({ repositoryConnectionId: "rc_1", secrets: { baseSha: shown, optional: [] } }),
      );

      // Its own code, naming the tip the card should be read at again.
      expect(created).toEqual({
        status: 409,
        body: { error: "base_moved", baseSha: expect.stringMatching(/^[0-9a-f]{40}$/) },
      });
    });

    it("refuses a launch when the file cannot be read, rather than starting without the card", async () => {
      const double = await declaring([]);
      double.setFile("acme/widgets", ".oncue/project.yaml", "elsewhere", { kind: "symlink" });
      expect(await create(requestBody({ repositoryConnectionId: "rc_1" }))).toEqual({
        status: 502,
        body: { error: "secrets_unreadable" },
      });
      expect(branchesCreated(double)).toEqual([]);
    });

    it("launches without secrets when the reader refuses the file", async () => {
      const double = await declaring([]);
      double.setFile("acme/widgets", ".oncue/project.yaml", "secrets:\n  required:\n    - PATH\n");
      const created = await createCapturing(requestBody({ repositoryConnectionId: "rc_1" }));
      expect(created.status).toBe(201);
      // Not "declares nothing": the session is degraded for a file nobody could read.
      expect(created.sent?.secrets).toEqual({
        baseSha: expect.any(String),
        pinned: [],
        missingRequired: [],
        declarationInvalid: true,
      });
    });
  });

  describe("choosing the branch", () => {
    const RELEASE_SHA = "7".repeat(40);
    const FEATURE_SHA = "8".repeat(40);

    function branchesDouble(
      options: { protected?: readonly string[] } = {},
    ): ReturnType<typeof createGitHubDouble> {
      return createGitHubDouble({
        users: [{ id: 42, login: "octocat" }],
        installations: [
          {
            installationId: INSTALLATION_ID,
            account: { login: "acme", type: "Organization" },
            appSlug: "oncue-local",
            visibleToUserIds: [42],
          },
        ],
        repositoriesByInstallation: {
          [INSTALLATION_ID]: [
            { id: REPOSITORY_ID, fullName: "acme/widgets", defaultBranch: "main" },
          ],
        },
        refsByRepository: {
          "acme/widgets": {
            main: BASE_SHA,
            "release/1.4": RELEASE_SHA,
            "feature/login": FEATURE_SHA,
          },
        },
        protectedBranchesByRepository: { "acme/widgets": options.protected ?? [] },
      });
    }

    async function indexRow(sessionId: unknown) {
      return env.DB.prepare(
        "SELECT task_branch, base_branch, branch_mode, base_commit_sha FROM session_index WHERE session_id = ?",
      )
        .bind(sessionId)
        .first<{
          task_branch: string | null;
          base_branch: string | null;
          branch_mode: string | null;
          base_commit_sha: string;
        }>();
    }

    /** A session already on `branch`, in `workspaceId`, through the given connection. */
    async function holder(
      workspaceId: string,
      repositoryConnectionId: string,
      state: string,
      branch = "feature/login",
    ): Promise<void> {
      await env.DB.prepare(
        `INSERT INTO session_index (session_id, workspace_id, state, repository_connection_id, task_branch, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(`ses_holder_${state}`, workspaceId, state, repositoryConnectionId, branch, NOW, NOW)
        .run();
    }

    it("starts from a chosen branch's tip, leaving the new task branch for its first push to name", async () => {
      await seedRepository(BRANCH_SUBJECT);
      const double = branchesDouble({ protected: ["release/1.4"] });
      vi.stubGlobal("fetch", double.fetchImpl);

      const created = await createCapturing(
        requestBody({ repositoryConnectionId: "rc_1", branch: "release/1.4" }),
      );

      expect(created.status).toBe(201);
      // A protected branch is a fine place to start from; nothing pushes to it.
      expect(created.sent?.baseCommitSha).toBe(RELEASE_SHA);
      expect(created.sent?.taskBranch).toBeNull();
      expect(created.sent?.repository).toMatchObject({
        taskBranch: null,
        baseSha: RELEASE_SHA,
        baseBranch: "release/1.4",
      });
      expect(created.sent?.repository).not.toHaveProperty("existingBranch");
      expect(await indexRow(created.sent?.sessionId)).toEqual({
        task_branch: null,
        base_branch: "release/1.4",
        branch_mode: "new_branch",
        base_commit_sha: RELEASE_SHA,
      });
    });

    it("records the default branch and a new task branch when the request names neither", async () => {
      await seedRepository(BRANCH_SUBJECT);
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      const created = await createCapturing(requestBody({ repositoryConnectionId: "rc_1" }));
      expect(await indexRow(created.sent?.sessionId)).toMatchObject({
        task_branch: null,
        base_branch: "main",
        branch_mode: "new_branch",
      });
    });

    it("works directly on an existing branch: it is the task branch from creation, and a pull request targets the default", async () => {
      await seedRepository(BRANCH_SUBJECT);
      const double = branchesDouble();
      vi.stubGlobal("fetch", double.fetchImpl);

      const created = await createCapturing(
        requestBody({
          repositoryConnectionId: "rc_1",
          branch: "feature/login",
          branchMode: "existing_branch",
        }),
      );

      expect(created.status).toBe(201);
      expect(created.sent?.taskBranch).toBe("feature/login");
      expect(created.sent?.baseCommitSha).toBe(FEATURE_SHA);
      expect(created.sent?.repository).toMatchObject({
        taskBranch: "feature/login",
        baseSha: FEATURE_SHA,
        baseBranch: "main",
        existingBranch: true,
      });
      // Written with the row, so the push webhook knows the branch from the start.
      expect(await indexRow(created.sent?.sessionId)).toEqual({
        task_branch: "feature/login",
        base_branch: "feature/login",
        branch_mode: "existing_branch",
        base_commit_sha: FEATURE_SHA,
      });
      // The default branch was read live, under the same single read token.
      const mints = double.calls.filter((call) => call.tokenNarrowing !== undefined);
      expect(mints.map((call) => call.tokenNarrowing)).toEqual([
        { repositoryIds: [REPOSITORY_ID], permissions: { contents: "read" } },
      ]);
      expect(double.calls.some((call) => call.path === "/repos/acme/widgets")).toBe(true);
    });

    it("refuses to work directly on the default branch", async () => {
      await seedRepository(BRANCH_SUBJECT);
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      expect(
        await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "main",
            branchMode: "existing_branch",
          }),
        ),
      ).toEqual({ status: 409, body: { error: "branch_refused", reason: "default" } });
    });

    it("refuses a branch that became the default on GitHub since the install cached it", async () => {
      await seedRepository(BRANCH_SUBJECT);
      const double = branchesDouble();
      double.setDefaultBranch("acme/widgets", "feature/login");
      vi.stubGlobal("fetch", double.fetchImpl);
      expect(
        await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "feature/login",
            branchMode: "existing_branch",
          }),
        ),
      ).toEqual({ status: 409, body: { error: "branch_refused", reason: "default" } });
    });

    it("refuses to work directly on a protected branch, and writes no row", async () => {
      await seedRepository(BRANCH_SUBJECT);
      vi.stubGlobal("fetch", branchesDouble({ protected: ["feature/login"] }).fetchImpl);
      expect(
        await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "feature/login",
            branchMode: "existing_branch",
          }),
        ),
      ).toEqual({ status: 409, body: { error: "branch_refused", reason: "protected" } });
      const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM session_index").first<{
        count: number;
      }>();
      expect(rows?.count).toBe(0);
    });

    it.each(["new_branch", "existing_branch"])(
      "refuses a branch GitHub no longer has (%s)",
      async (branchMode) => {
        await seedRepository(BRANCH_SUBJECT);
        vi.stubGlobal("fetch", branchesDouble().fetchImpl);
        expect(
          await create(requestBody({ repositoryConnectionId: "rc_1", branch: "gone", branchMode })),
        ).toEqual({ status: 409, body: { error: "branch_refused", reason: "missing" } });
      },
    );

    it("refuses a branch another of the caller's sessions holds, and names it", async () => {
      const { workspaceId } = await seedRepository(BRANCH_SUBJECT);
      await holder(workspaceId, "rc_1", "active");
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      expect(
        await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "feature/login",
            branchMode: "existing_branch",
          }),
        ),
      ).toEqual({
        status: 409,
        body: { error: "branch_refused", reason: "in_use", sessionId: "ses_holder_active" },
      });
    });

    it.each(["creating", "archived"])(
      "counts a %s session as holding its branch",
      async (state) => {
        const { workspaceId } = await seedRepository(BRANCH_SUBJECT);
        await holder(workspaceId, "rc_1", state);
        vi.stubGlobal("fetch", branchesDouble().fetchImpl);
        const result = await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "feature/login",
            branchMode: "existing_branch",
          }),
        );
        expect(result.body).toMatchObject({ error: "branch_refused", reason: "in_use" });
      },
    );

    it("keeps holding a branch whose session is being deleted, since its object may still push", async () => {
      const { workspaceId } = await seedRepository(BRANCH_SUBJECT);
      await holder(workspaceId, "rc_1", "deletion_pending");
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      const result = await create(
        requestBody({
          repositoryConnectionId: "rc_1",
          branch: "feature/login",
          branchMode: "existing_branch",
        }),
      );
      // Worded as its own case and not linked: nobody continues in a session being deleted.
      expect(result).toEqual({
        status: 409,
        body: { error: "branch_refused", reason: "deleting" },
      });
    });

    it("releases the branch when the deletion's receipt removes the holder's row, so another session can work on it", async () => {
      const { workspaceId } = await seedRepository(BRANCH_SUBJECT);
      await holder(workspaceId, "rc_1", "deletion_pending");
      await env.DB.prepare(
        `INSERT INTO deletion_request (id, session_id, workspace_id, requested_by_user_id, requested_at)
         VALUES ('del_holder', 'ses_holder_deletion_pending', ?, 'user_x', ?)`,
      )
        .bind(workspaceId, NOW)
        .run();
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      const body = requestBody({
        repositoryConnectionId: "rc_1",
        branch: "feature/login",
        branchMode: "existing_branch",
      });
      expect((await create(body)).body).toMatchObject({ reason: "deleting" });

      // The real job, with the object's two answers scripted.
      const outcome = await runDeletion(
        env,
        {
          marked: async () => true,
          close: async () => ({ kind: "deleting", sandbox: "stopped" }),
          erase: async () => ({ kind: "erased" }),
        },
        "del_holder",
      );
      expect(outcome).toEqual({ kind: "completed" });

      const created = await create(body);
      expect(created.status).toBe(201);
      const taken = await env.DB.prepare(
        "SELECT session_id, branch_mode FROM session_index WHERE task_branch = 'feature/login'",
      ).all<{ session_id: string; branch_mode: string }>();
      expect(taken.results).toEqual([
        { session_id: created.body.sessionId, branch_mode: "existing_branch" },
      ]);
      // The receipt remembers the branch it released, as a hash.
      expect(
        await env.DB.prepare(
          "SELECT released_ref_hash FROM deletion_request WHERE id = 'del_holder'",
        ).first(),
      ).toEqual({
        released_ref_hash: await releasedRefHash(REPOSITORY_ID, "refs/heads/feature/login"),
      });
    });

    it("refuses a branch a ruleset guards, which the branch API does not call protected", async () => {
      await seedRepository(BRANCH_SUBJECT);
      const double = branchesDouble();
      double.setRulesets("acme/widgets", [
        {
          id: 7,
          name: "Feature branches",
          target: "branch",
          enforcement: "active",
          include: ["refs/heads/feature/**"],
          exclude: [],
          rules: ["non_fast_forward"],
          source: "Organization",
        },
      ]);
      vi.stubGlobal("fetch", double.fetchImpl);
      expect(
        await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "feature/login",
            branchMode: "existing_branch",
          }),
        ),
      ).toEqual({ status: 409, body: { error: "branch_refused", reason: "protected" } });
    });

    it("works on a branch whose only rulesets do not guard pushes or exclude it", async () => {
      await seedRepository(BRANCH_SUBJECT);
      const double = branchesDouble();
      double.setRulesets("acme/widgets", [
        {
          id: 1,
          name: "Branch names",
          target: "branch",
          enforcement: "active",
          include: ["~ALL"],
          exclude: [],
          rules: ["creation", "branch_name_pattern"],
        },
        {
          id: 2,
          name: "Everything but features",
          target: "branch",
          enforcement: "active",
          include: ["~ALL"],
          exclude: ["refs/heads/feature/*"],
          rules: ["update"],
        },
        {
          id: 3,
          name: "Only evaluated",
          target: "branch",
          enforcement: "evaluate",
          include: ["~ALL"],
          exclude: [],
          rules: ["update"],
        },
      ]);
      vi.stubGlobal("fetch", double.fetchImpl);
      const result = await create(
        requestBody({
          repositoryConnectionId: "rc_1",
          branch: "feature/login",
          branchMode: "existing_branch",
        }),
      );
      expect(result.status).toBe(201);
    });

    it("refuses, failing closed, when GitHub will not say which rules apply to the branch", async () => {
      await seedRepository(BRANCH_SUBJECT);
      const double = branchesDouble();
      vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes("/rules/branches/")
          ? new Response("", { status: 500 })
          : double.fetchImpl(input, init)) as typeof fetch);
      expect(
        await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "feature/login",
            branchMode: "existing_branch",
          }),
        ),
      ).toEqual({ status: 502, body: { error: "branch_refused", reason: "unconfirmed" } });
    });

    it("refuses a retry that reuses the command id for another branch or repository", async () => {
      await seedRepository(BRANCH_SUBJECT);
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      expect(
        (
          await create(
            requestBody({
              repositoryConnectionId: "rc_1",
              branch: "feature/login",
              branchMode: "existing_branch",
            }),
          )
        ).status,
      ).toBe(201);
      const reused = { error: "invalid_request", reason: "command_reused" };
      expect(
        await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "release/1.4",
            branchMode: "existing_branch",
          }),
        ),
      ).toEqual({ status: 409, body: reused });
      expect(
        await create(requestBody({ repositoryConnectionId: "rc_1", branch: "feature/login" })),
      ).toEqual({ status: 409, body: reused });
      expect(await create(requestBody({ repositoryConnectionId: "rc_1" }))).toEqual({
        status: 409,
        body: reused,
      });
    });

    it("refuses a branch another workspace's session holds on the same GitHub repository, without naming it", async () => {
      await seedRepository(BRANCH_SUBJECT);
      const theirs = await seedRepository("user_someone_else", {
        repositoryConnectionId: "rc_theirs",
      });
      await holder(theirs.workspaceId, "rc_theirs", "active");
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      expect(
        await create(
          requestBody({
            repositoryConnectionId: "rc_1",
            branch: "feature/login",
            branchMode: "existing_branch",
          }),
        ),
      ).toEqual({ status: 409, body: { error: "branch_refused", reason: "in_use" } });
    });

    it("lets another session start from a held branch, since it pushes elsewhere", async () => {
      const { workspaceId } = await seedRepository(BRANCH_SUBJECT);
      await holder(workspaceId, "rc_1", "active");
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      const result = await create(
        requestBody({ repositoryConnectionId: "rc_1", branch: "feature/login" }),
      );
      expect(result.status).toBe(201);
    });

    it("answers a retry of the same session rather than refusing it as held", async () => {
      await seedRepository(BRANCH_SUBJECT);
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      const body = requestBody({
        repositoryConnectionId: "rc_1",
        branch: "feature/login",
        branchMode: "existing_branch",
      });
      expect((await create(body)).status).toBe(201);
      expect((await create(body)).status).toBe(201);
    });

    // The check before the claim can pass while another create takes the branch;
    // the insert judges and takes it in one statement.
    it("refuses when another session takes the branch between the check and the insert, and hands back its uploads", async () => {
      const { workspaceId } = await seedRepository(BRANCH_SUBJECT);
      const upload = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO message_attachment (attachment_id, workspace_id, uploaded_by_user_id, session_id, name,
           content_type, kind, byte_size, sha256, object_key, created_at, claimed_at)
         VALUES (?, ?, 'u', NULL, 'screen.png', 'image/png', 'image', 12, 'x', ?, '2026-09-27T00:00:00.000Z', NULL)`,
      )
        .bind(upload, workspaceId, `workspaces/${workspaceId}/attachments/${upload}`)
        .run();
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      const racing = new Proxy(env.DB, {
        get(target, property) {
          if (property !== "prepare") {
            return Reflect.get(target, property);
          }
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.trimStart().startsWith("INSERT INTO session_index")) {
              return statement;
            }
            return {
              bind: (...values: unknown[]) => ({
                run: async () => {
                  await holder(workspaceId, "rc_1", "active");
                  return statement.bind(...values).run();
                },
              }),
            };
          };
        },
      });
      const result = await create(
        requestBody({
          repositoryConnectionId: "rc_1",
          branch: "feature/login",
          branchMode: "existing_branch",
          instruction: {
            messageId: "msg_1",
            text: "Fix it",
            attachments: [
              {
                artifactId: upload,
                kind: "file",
                contentType: "image/png",
                byteSize: 12,
                label: "s",
              },
            ],
          },
        }),
        { DB: racing as unknown as string },
      );
      expect(result).toEqual({
        status: 409,
        body: { error: "branch_refused", reason: "in_use", sessionId: "ses_holder_active" },
      });
      const mine = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM session_index WHERE session_id <> 'ses_holder_active'",
      ).first<{ count: number }>();
      expect(mine?.count).toBe(0);
      // Unclaimed again, so sending the message once more can carry it.
      expect(
        await env.DB.prepare(
          "SELECT session_id, claimed_at FROM message_attachment WHERE attachment_id = ?",
        )
          .bind(upload)
          .first(),
      ).toEqual({ session_id: null, claimed_at: null });
    });

    it.each([
      ["a name OnCue cannot push to", { branch: "has space" }],
      ["a name that reads as an option", { branch: "-x" }],
      ["a mode it does not know", { branch: "feature/login", branchMode: "sideways" }],
      ["working on a branch without naming one", { branchMode: "existing_branch" }],
      ["a branch that is not a string", { branch: 7 }],
    ])("refuses %s", async (_, fields) => {
      await seedRepository(BRANCH_SUBJECT);
      vi.stubGlobal("fetch", branchesDouble().fetchImpl);
      expect(await create(requestBody({ repositoryConnectionId: "rc_1", ...fields }))).toEqual({
        status: 400,
        body: { error: "invalid_request", reason: "branch" },
      });
    });

    it("refuses a branch with no repository to hold it", async () => {
      expect(await create(requestBody({ branch: "feature/login" }))).toEqual({
        status: 400,
        body: { error: "invalid_request", reason: "branch" },
      });
    });

    it("judges a retry against the stored choice, and does not judge a row from before the choice", () => {
      const record = {
        repositoryConnectionId: "rc_1",
        githubRepositoryId: REPOSITORY_ID,
        taskBranch: null,
        baseBranch: "main",
        branchMode: "new_branch" as const,
        baseCommitSha: BASE_SHA,
        repository: null,
        secrets: null,
      };
      const row = {
        repository_connection_id: "rc_1",
        task_branch: "oncue/named-since-1a2b",
        base_branch: "main",
        branch_mode: "new_branch",
      };
      // A task branch named since creation is not a different choice.
      expect(sameBranchChoice(row, record)).toBe(true);
      expect(sameBranchChoice({ ...row, branch_mode: null, base_branch: null }, record)).toBe(true);
      expect(sameBranchChoice({ ...row, repository_connection_id: "rc_9" }, record)).toBe(false);
      expect(sameBranchChoice({ ...row, base_branch: "release/1.4" }, record)).toBe(false);
    });

    it("finds a branch's holder through its index, not a scan", async () => {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${BRANCH_HOLDER_SQL}`)
        .bind("feature/login", REPOSITORY_ID, "ses_x")
        .all<{ detail: string }>();
      const details = plan.results.map((row) => row.detail);
      expect(details.some((detail) => detail.includes("idx_session_index_task_branch"))).toBe(true);
      expect(details.filter((detail) => /^SCAN /.test(detail))).toEqual([]);
    });
  });

  it("refuses a repository connection id that is not a usable string", async () => {
    await seedRepository(BRANCH_SUBJECT);

    expect((await create(requestBody({ repositoryConnectionId: 7 }))).status).toBe(400);
    expect((await create(requestBody({ repositoryConnectionId: "" }))).status).toBe(400);
  });

  // Collapsed with "no such repository" so a caller cannot probe which
  // connection ids exist in other workspaces.
  it("refuses another workspace's repository as if it did not exist", async () => {
    await seedRepository(BRANCH_SUBJECT);
    await seedRepository("user_someone_else", { repositoryConnectionId: "rc_theirs" });

    const result = await create(requestBody({ repositoryConnectionId: "rc_theirs" }));

    expect(result.status).toBe(403);
    expect(result.body.reason).toBe("not_usable");
  });

  it("refuses a repository the user disconnected", async () => {
    await seedRepository(BRANCH_SUBJECT, { repositoryStatus: "disconnected" });

    const result = await create(requestBody({ repositoryConnectionId: "rc_1" }));

    expect(result.status).toBe(409);
    expect(result.body.reason).toBe("not_connected");
  });

  it("refuses a repository whose installation is no longer active", async () => {
    await seedRepository(BRANCH_SUBJECT, { installationStatus: "suspended" });

    const result = await create(requestBody({ repositoryConnectionId: "rc_1" }));

    expect(result.status).toBe(409);
    expect(result.body.reason).toBe("not_connected");
  });

  // Better than creating a session against a repository this deployment could
  // never push to.
  it("refuses when the deployment has no GitHub App", async () => {
    await seedRepository(BRANCH_SUBJECT);

    const result = await create(requestBody({ repositoryConnectionId: "rc_1" }), {
      ONCUE_GITHUB_APP_PRIVATE_KEY: undefined,
    });

    expect(result.status).toBe(503);
    expect(result.body.error).toBe("github_unconfigured");
  });

  it("writes no session row when GitHub cannot be reached for the launch", async () => {
    await seedRepository(BRANCH_SUBJECT);
    const double = githubDouble();
    double.setMode("token_mint_fails");
    vi.stubGlobal("fetch", double.fetchImpl);

    const result = await create(requestBody({ repositoryConnectionId: "rc_1" }));

    expect(result.status).toBe(502);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM session_index").first<{
      count: number;
    }>();
    expect(rows?.count).toBe(0);
  });

  it("never answers with a token or an App key", async () => {
    await seedRepository(BRANCH_SUBJECT);
    vi.stubGlobal("fetch", githubDouble().fetchImpl);

    const result = await create(requestBody({ repositoryConnectionId: "rc_1" }));

    const text = JSON.stringify(result.body);
    expect(/gh[supo]_/.test(text)).toBe(false);
    expect(text.includes("PRIVATE KEY")).toBe(false);
  });
});

// The Modal credential is opened in the Worker and handed to the object in the
// create body; the rows hold a real sealed envelope because every case is
// about opening it.
describe("the Modal credential a session is created with", () => {
  const NOW = "2026-09-08T00:00:00.000Z";

  async function seedWorkspaceFor(subject: string): Promise<string> {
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

  async function giveWorkspaceModal(
    subject: string,
    options: { status?: string; corrupt?: boolean } = {},
  ): Promise<void> {
    const workspaceId = await seedWorkspaceFor(subject);
    const keyringResult = await deriveKeyring(env.ONCUE_BROKER_KEYRING, "credential");
    if (keyringResult.kind !== "ok") {
      throw new Error("the test runner always configures a keyring");
    }
    const connectionId = `mdl_${subject}`;
    const seal = (half: "token_id" | "token_secret", value: string) =>
      sealCredential(
        keyringResult.keyring,
        modalTokenContext(connectionId, workspaceId, half),
        value,
      );
    await env.DB.prepare(
      `INSERT INTO modal_connection (
         connection_id, workspace_id, token_id_reference, token_secret_reference,
         modal_workspace_name, environment_name, status, last_validated_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'acme-workspace', 'staging', ?, ?, ?, ?)`,
    )
      .bind(
        connectionId,
        workspaceId,
        options.corrupt === true ? "not-an-envelope" : await seal("token_id", "ak-fake0001"),
        await seal("token_secret", "as-fake0001"),
        options.status ?? "active",
        NOW,
        NOW,
        NOW,
      )
      .run();
  }

  it("passes null for a workspace that has not connected Modal", async () => {
    const subject = "user_modal_none";
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(201);
    // Null, not a refusal: `selectSandboxDriver` then runs the fake, as every
    // local session does.
    expect(bodies[0]?.modalCredential).toBeNull();
  });

  it("opens the pair and hands it to the session object", async () => {
    const subject = "user_modal_ready";
    await giveWorkspaceModal(subject);
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(201);
    expect(bodies[0]?.modalCredential).toEqual({
      tokenId: "ak-fake0001",
      tokenSecret: "as-fake0001",
      environmentName: "staging",
    });
  });

  it("passes null for a connection whose credential has stopped working", async () => {
    const subject = "user_modal_invalid";
    await giveWorkspaceModal(subject, { status: "invalid" });
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      caller,
      createAllowlistCache(),
    );

    expect(bodies[0]?.modalCredential).toBeNull();
  });

  // A rotated keyring or moved ciphertext is a fault, never downgraded to a
  // scripted transcript.
  it("refuses, and creates nothing, when the stored envelope will not open", async () => {
    const subject = "user_modal_corrupt";
    await giveWorkspaceModal(subject, { corrupt: true });
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "modal_credential_unusable" });
    expect(bodies).toEqual([]);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM session_index").first<{
      count: number;
    }>();
    expect(rows?.count).toBe(0);
  });

  // No keyring can open nothing, the same as no connection; refusing every
  // session there would break a local setup that never configured the broker.
  it("runs on the fake when the deployment has no keyring", async () => {
    const subject = "user_modal_no_keyring";
    await giveWorkspaceModal(subject);
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ONCUE_BROKER_KEYRING: "",
      }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(201);
    expect(bodies[0]?.modalCredential).toBeNull();
  });

  // On a deployment with a controller, falling back would hand the user a
  // scripted transcript as a real session, and the browser's setup gate cannot
  // prevent it (record 01).
  it("refuses when the controller is configured and the workspace has no Modal connection", async () => {
    const subject = "user_modal_gap";
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ...CONTROLLER_CONFIGURED,
      }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "modal_connection_required" });
    expect(bodies).toEqual([]);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM session_index").first<{
      count: number;
    }>();
    expect(rows?.count).toBe(0);
  });

  it("refuses on a configured deployment when the connection has stopped working", async () => {
    const subject = "user_modal_gap_invalid";
    await giveWorkspaceModal(subject, { status: "invalid" });
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ...CONTROLLER_CONFIGURED,
      }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(409);
    expect(bodies).toEqual([]);
  });

  // A controller but no keyring can create no real sandbox either, so running
  // the fake there would be the same silent substitution.
  it("refuses on a configured deployment with no keyring", async () => {
    const subject = "user_modal_gap_no_keyring";
    await giveWorkspaceModal(subject);
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ONCUE_BROKER_KEYRING: "",
        ...CONTROLLER_CONFIGURED,
      }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(409);
    expect(bodies).toEqual([]);
  });

  it("creates the session on a configured deployment when the workspace has connected Modal", async () => {
    const subject = "user_modal_gap_ready";
    await giveWorkspaceModal(subject);
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ...CONTROLLER_CONFIGURED,
      }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(201);
    expect(bodies[0]?.modalCredential).toEqual({
      tokenId: "ak-fake0001",
      tokenSecret: "as-fake0001",
      environmentName: "staging",
    });
  });

  // An origin the driver would refuse is not a configured controller. Locally
  // that means the fake; hosted it is refused (`refuseHostedStandIn`).
  it("runs on the fake locally when the controller origin is unusable", async () => {
    const subject = "user_modal_gap_plain_http";
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ONCUE_SANDBOX_CONTROLLER_ORIGIN: "ftp://controller.internal",
        ONCUE_SANDBOX_CONTROLLER_TOKEN: "controller-token",
      }),
      caller,
      createAllowlistCache(),
    );

    expect(response.status).toBe(201);
    expect(bodies[0]?.modalCredential).toBeNull();
  });

  it("never opens another workspace's Modal credential", async () => {
    await giveWorkspaceModal("user_modal_theirs");
    const subject = "user_modal_mine";
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();

    await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject }),
      caller,
      createAllowlistCache(),
    );

    expect(bodies[0]?.modalCredential).toBeNull();
  });
});

// A hosted deployment never runs a session on the fake driver or the scripted
// model: either would pass a scripted transcript off as a real session.
describe("a hosted deployment's refusal of stand-ins", () => {
  const HOSTED = { ONCUE_ENV: "hosted", ...CONTROLLER_CONFIGURED } as const;

  it("lets a local deployment run on the fake and the scripted model", () => {
    expect(refuseHostedStandIn(envWith({ ONCUE_ENV: "local" }), true)).toBeNull();
  });

  it("refuses a hosted deployment with no usable controller", async () => {
    const refused = refuseHostedStandIn(envWith({ ONCUE_ENV: "hosted" }), false);

    expect(refused?.status).toBe(503);
    expect(await refused?.json()).toEqual({ error: "controller_unconfigured" });
  });

  it("refuses a hosted workspace with no model connection", async () => {
    const refused = refuseHostedStandIn(envWith(HOSTED), true);

    expect(refused?.status).toBe(409);
    expect(await refused?.json()).toEqual({ error: "model_connection_required" });
  });

  it("lets a hosted deployment with a controller and a model connection go on", () => {
    expect(refuseHostedStandIn(envWith(HOSTED), false)).toBeNull();
  });

  async function createHosted(
    subject: string,
    overrides: Parameters<typeof envWith>[0],
  ): Promise<{ response: Response; bodies: Record<string, unknown>[] }> {
    const double = await clerkDouble();
    const { caller, bodies } = capturingCaller();
    const response = await handleCreateSession(
      await postJsonAs(double, subject, requestBody()),
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ONCUE_ENV: "hosted",
        ...overrides,
      }),
      caller,
      createAllowlistCache(),
    );
    return { response, bodies };
  }

  async function sessionRows(): Promise<number> {
    const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM session_index").first<{
      count: number;
    }>();
    return rows?.count ?? 0;
  }

  // The test runner blanks both controller bindings, so each case sets only
  // what it means to have.
  it.each([
    ["no origin", "user_hosted_no_origin", { ONCUE_SANDBOX_CONTROLLER_TOKEN: "controller-token" }],
    [
      "no token",
      "user_hosted_no_token",
      { ONCUE_SANDBOX_CONTROLLER_ORIGIN: "https://oncue--controller.modal.run" },
    ],
    [
      "a plain-HTTP origin",
      "user_hosted_plain_http",
      {
        ONCUE_SANDBOX_CONTROLLER_ORIGIN: "http://controller.internal",
        ONCUE_SANDBOX_CONTROLLER_TOKEN: "controller-token",
      },
    ],
  ])("refuses the create, and writes nothing, with %s", async (_label, subject, controller) => {
    const { response, bodies } = await createHosted(subject, controller);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "controller_unconfigured" });
    expect(bodies).toEqual([]);
    expect(await sessionRows()).toBe(0);
  });

  it("refuses the create, and writes nothing, when the workspace has no model connection", async () => {
    const { response, bodies } = await createHosted("user_hosted_no_key", CONTROLLER_CONFIGURED);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "model_connection_required" });
    expect(bodies).toEqual([]);
    expect(await sessionRows()).toBe(0);
  });

  // `resolveModel` counts active connections only, so a workspace whose one key
  // was rejected would otherwise run the scripted model.
  it("refuses the create when the workspace's only key is invalid", async () => {
    const subject = "user_hosted_invalid_key";
    await giveWorkspaceAConnection(subject, "mc_invalid", "invalid");

    const { response, bodies } = await createHosted(subject, CONTROLLER_CONFIGURED);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "model_connection_required" });
    expect(bodies).toEqual([]);
  });
});
