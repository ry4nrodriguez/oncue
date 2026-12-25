import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { DEFAULT_SIDEBAR_PREFERENCES } from "@oncue/client";
import { createDraftStore } from "../actions/drafts";
import { requestOutcome } from "../actions/use-request";
import type { Auth } from "../auth/auth";
import { createEventCache } from "../cache/cache";
import { memoryDatabase } from "../cache/memory-database.test-helper";
import { discardAttachment, uploadAttachment } from "./attachments";
import { bytesToBase64 } from "./base64";
import {
  addModelConnection,
  checkModelKey,
  disconnectModal,
  listModelConnections,
  readModalConnection,
  removeModelKey,
  replaceModelKey,
  saveModalConnection,
} from "./keys";
import {
  deleteSecret,
  listBranches,
  listRepositories,
  listSecrets,
  readSecretRequests,
  removeRepository,
  requestInstallUrl,
  restoreRepository,
  saveRepositoryEgress,
  saveSecret,
} from "./repositories";
import { createApi, type HttpFetch, type HttpInit, type HttpResponse } from "./request";
import {
  archiveSession,
  createSession,
  deleteSession,
  fetchSessionCost,
  keepSandboxAlive,
  queueAction,
  readArtifactImage,
  readArtifactText,
  readSessionFile,
  requestPreviewTicket,
  stopSandbox,
  unarchiveSession,
} from "./sessions";
import {
  readApprovalSettings,
  readNotifications,
  removeApprovalRule,
  removePushDevice,
  removeWebhook,
  rotateWebhookSecret,
  saveNotificationPreferences,
  saveSidebarPreferences,
  saveWebhook,
  setApprovalDefault,
  testPushDevice,
  testWebhook,
  withPin,
} from "./settings";

const ORIGIN = "http://localhost:6573";
const TOKEN = "tok_bearer_sentinel";

function auth(tokens: Array<string | null> = [TOKEN]): Auth {
  let index = 0;
  return {
    available: true,
    state: () => "signed_in",
    subscribe: () => () => undefined,
    restore: async () => undefined,
    signIn: async () => true,
    token: async () => tokens[index] ?? null,
    refresh: async () => {
      index += 1;
      return tokens[index] !== undefined && tokens[index] !== null;
    },
    signOut: async () => undefined,
  };
}

type Reply = {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly text?: string;
  readonly bytes?: Uint8Array;
};

/** A control plane that answers each `METHOD path` with its reply, and records every request. */
function server(replies: Record<string, Reply | "down">) {
  const seen: Array<{ url: string; init: HttpInit }> = [];
  const fetch: HttpFetch = async (url, init) => {
    seen.push({ url, init });
    const path = url.slice(ORIGIN.length);
    const reply = replies[`${init.method} ${path}`] ?? { status: 404, body: { error: "nope" } };
    if (reply === "down") {
      throw new Error("offline");
    }
    const response: HttpResponse = {
      status: reply.status,
      json: async () =>
        reply.body === undefined ? Promise.reject(new Error("no json")) : reply.body,
      text: async () => reply.text ?? JSON.stringify(reply.body ?? null),
      arrayBuffer: async () => (reply.bytes ?? new Uint8Array()).buffer as ArrayBuffer,
      headers: {
        get: (name) => reply.headers?.[name.toLowerCase()] ?? null,
      },
    };
    return response;
  };
  const api = createApi({ origin: ORIGIN, fetch, auth: auth() });
  return { api, seen };
}

/** An app with no token: every request is signed out before it is made. */
function signedOut() {
  return createApi({
    origin: ORIGIN,
    fetch: async () => {
      throw new Error("a signed-out app made a request");
    },
    auth: auth([null]),
  });
}

function bodyOf(init: HttpInit): unknown {
  return typeof init.body === "string" ? JSON.parse(init.body) : init.body;
}

const REPO_ROW = {
  repositoryConnectionId: "rc_1",
  fullName: "acme/app",
  defaultBranch: "main",
  status: "verified",
  createdAt: "2026-08-01T00:00:00.000Z",
};

describe("the request wrapper's raw path", () => {
  it("adds a caller's headers but never lets one replace the sign-in header", async () => {
    const { api, seen } = server({ "GET /api/x": { status: 200, body: {} } });
    await api.requestRaw("/api/x", { headers: { Authorization: "Bearer forged", "X-A": "1" } });
    expect(seen[0]?.init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, "X-A": "1" });
    expect(seen[0]?.init.credentials).toBe("omit");
  });

  it("sends a file body as it is, retries a 401 once, and refuses a foreign path", async () => {
    const seen: HttpInit[] = [];
    const statuses = [401, 201];
    const api = createApi({
      origin: ORIGIN,
      fetch: async (_url, init) => {
        seen.push(init);
        return { status: statuses.shift() ?? 500, json: async () => ({}) };
      },
      auth: auth(["old", "new"]),
    });
    const answer = await api.requestRaw("/api/attachments", {
      method: "POST",
      body: { uri: "file:///photo.jpg" },
    });
    expect(answer).toMatchObject({ kind: "answered", status: 201 });
    expect(seen.map((init) => init.body)).toEqual([
      { uri: "file:///photo.jpg" },
      { uri: "file:///photo.jpg" },
    ]);
    expect(seen.map((init) => init.headers.Authorization)).toEqual(["Bearer old", "Bearer new"]);
    await expect(api.requestRaw("//evil.test/x")).rejects.toThrow("single /");
    const down = createApi({
      origin: ORIGIN,
      fetch: async () => {
        throw new Error("down");
      },
      auth: auth(),
    });
    expect(await down.requestRaw("/api/x")).toEqual({ kind: "unreachable" });
    expect(await signedOut().requestRaw("/api/x")).toEqual({ kind: "signed_out" });
  });
});

describe("session routes", () => {
  it("edits, removes, and sends now a waiting message, reading each answer", async () => {
    const { api, seen } = server({
      "POST /api/sessions/s%201/queue/m1/edit": { status: 200, body: {} },
      "POST /api/sessions/s%201/queue/m1/send-now": {
        status: 409,
        body: { error: "run_paused" },
      },
      "POST /api/sessions/s%201/queue/m1/remove": "down",
    });
    expect(await queueAction(api, "s 1", "m1", "edit", "new")).toEqual({ kind: "done" });
    expect(bodyOf(seen[0]?.init as HttpInit)).toEqual({ text: "new" });
    expect(await queueAction(api, "s 1", "m1", "send_now")).toEqual({
      kind: "refused",
      reason: "run_paused",
    });
    expect(bodyOf(seen[1]?.init as HttpInit)).toEqual({});
    expect(await queueAction(api, "s 1", "m1", "remove")).toEqual({ kind: "unreachable" });
    expect(await queueAction(signedOut(), "s", "m1", "remove")).toEqual({ kind: "denied" });
  });

  it("starts a session with what the person chose, and leaves out what they did not", async () => {
    const { api, seen } = server({
      "POST /api/sessions": { status: 201, body: { sessionId: "sess_new" } },
    });
    const result = await createSession(api, {
      commandId: "cmd_1",
      text: "Fix the test.",
      modelConnectionId: "mc_1",
      modelId: "claude-sonnet-4-5-20250929",
      effort: "high",
      runtime: "opencode",
      repositoryConnectionId: "rc_1",
      branch: "main",
      branchMode: "new_branch",
      approvalMode: "session",
    });
    expect(result).toEqual({ kind: "created", sessionId: "sess_new" });
    expect(bodyOf(seen[0]?.init as HttpInit)).toEqual({
      commandId: "cmd_1",
      instruction: { messageId: "cmd_1", text: "Fix the test.", attachments: [] },
      modelConnectionId: "mc_1",
      modelId: "claude-sonnet-4-5-20250929",
      effort: "high",
      runtime: "opencode",
      repositoryConnectionId: "rc_1",
      branch: "main",
      branchMode: "new_branch",
      approvalMode: "session",
    });
    await createSession(api, { commandId: "cmd_2", text: "x" });
    expect(Object.keys(bodyOf(seen[1]?.init as HttpInit) as object)).toEqual([
      "commandId",
      "instruction",
    ]);
  });

  it("reads a start's refusals in the web composer's words", async () => {
    const refusal = (status: number, body: unknown) =>
      createSession(server({ "POST /api/sessions": { status, body } }).api, {
        commandId: "c",
        text: "x",
      });
    const branch = await refusal(409, {
      error: "branch_refused",
      reason: "in_use",
      sessionId: "sess_other",
    });
    expect(branch.kind).toBe("branch_refused");
    expect(requestOutcome(branch).status).toBe("failed");
    expect(await refusal(503, { error: "admission_stopped" })).toMatchObject({ kind: "refused" });
    expect(
      await createSession(server({ "POST /api/sessions": "down" }).api, {
        commandId: "c",
        text: "x",
      }),
    ).toEqual({ kind: "unreachable" });
    expect(await createSession(signedOut(), { commandId: "c", text: "x" })).toEqual({
      kind: "denied",
    });
  });

  it("reads a session's stored cost, and an older Worker's missing route as unreachable", async () => {
    const { api, seen } = server({
      "GET /api/sessions/s%201/cost": { status: 200, body: { cost: null } },
    });
    expect(await fetchSessionCost(api, "s 1")).toEqual({ kind: "cost", cost: null });
    expect(seen[0]?.init.method).toBe("GET");
    expect(await fetchSessionCost(api, "s 2")).toEqual({ kind: "unreachable" });
    expect(await fetchSessionCost(server({ "GET /api/sessions/s/cost": "down" }).api, "s")).toEqual(
      {
        kind: "unreachable",
      },
    );
    expect(await fetchSessionCost(signedOut(), "s")).toEqual({ kind: "denied" });
  });

  it("stops the sandbox, keeps it running, archives, unarchives, and deletes", async () => {
    const { api, seen } = server({
      "POST /api/sessions/s%201/sandbox/stop": {
        status: 202,
        body: { generation: 3, state: "stopping" },
      },
      "POST /api/sessions/s%201/sandbox/keep-alive": {
        status: 200,
        body: { expiresAt: "2026-11-30T11:00:00.000Z" },
      },
      "POST /api/sessions/s%201/archive": { status: 409, body: { error: "run_open" } },
      "POST /api/sessions/s%201/unarchive": { status: 200, body: { state: "active" } },
      "DELETE /api/sessions/s%201": { status: 202, body: {} },
    });
    expect((await stopSandbox(api, "s 1")).kind).toMatch(/stopp/);
    expect(await keepSandboxAlive(api, "s 1")).toEqual({
      kind: "kept",
      expiresAt: "2026-11-30T11:00:00.000Z",
    });
    const archived = await archiveSession(api, "s 1", false);
    expect(archived).toEqual({ kind: "run_open" });
    expect(requestOutcome(archived).problem).toContain("Confirm to archive anyway");
    expect(bodyOf(seen[2]?.init as HttpInit)).toEqual({ cancelOpenRun: false });
    expect(await unarchiveSession(api, "s 1")).toEqual({ kind: "changed", state: "active" });
    expect(await deleteSession(api, "s 1")).toEqual({ kind: "deleted" });
    expect(seen.map((call) => call.init.method)).toEqual([
      "POST",
      "POST",
      "POST",
      "POST",
      "DELETE",
    ]);
  });

  it("asks for a preview ticket, and names a refusal", async () => {
    const { api } = server({
      "POST /api/sessions/s/preview/ticket": {
        status: 200,
        body: { url: "https://p.example.test/__oncue/enter?ticket=abc", generation: 2 },
      },
      "POST /api/sessions/t/preview/ticket": { status: 409, body: { error: "no_sandbox" } },
    });
    expect(await requestPreviewTicket(api, "s", "tab", "/")).toMatchObject({ kind: "issued" });
    const refused = await requestPreviewTicket(api, "t", "tab", "/");
    expect(refused).toEqual({ kind: "refused", reason: "no_sandbox" });
    expect(requestOutcome(refused).problem).toContain("not running");
  });

  it("reads a file at the base commit as text, as an image, or by its refusal", async () => {
    const { api } = server({
      "GET /api/sessions/s/files?path=src%2Fa.ts": {
        status: 200,
        headers: { "x-oncue-file-kind": "text" },
        text: "export {};\n",
      },
      "GET /api/sessions/s/files?path=logo.png": {
        status: 200,
        headers: { "x-oncue-file-kind": "image", "content-type": "image/png" },
        bytes: new Uint8Array([137, 80, 78, 71]),
      },
      "GET /api/sessions/s/files?path=bin": {
        status: 200,
        headers: { "x-oncue-file-kind": "binary" },
      },
      "GET /api/sessions/s/files?path=big": { status: 413, body: { error: "too_large", size: 9 } },
      "GET /api/sessions/s/artifacts/art_diff": { status: 200, text: "diff --git a b" },
    });
    expect(await readSessionFile(api, "s", "src/a.ts")).toEqual({
      kind: "text",
      text: "export {};\n",
    });
    expect(await readSessionFile(api, "s", "logo.png")).toEqual({
      kind: "image",
      dataUri: "data:image/png;base64,iVBORw==",
    });
    expect(await readSessionFile(api, "s", "bin")).toEqual({ kind: "binary" });
    expect(await readSessionFile(api, "s", "big")).toEqual({ kind: "too_large", size: 9 });
    expect(await readArtifactText(api, "s", "art_diff")).toEqual({
      kind: "text",
      text: "diff --git a b",
    });
    expect(await readArtifactText(api, "s", "art_missing")).toEqual({ kind: "unavailable" });
    expect(
      await readSessionFile(server({ "GET /api/sessions/s/files?path=x": "down" }).api, "s", "x"),
    ).toEqual({
      kind: "unreachable",
    });
  });

  it("reads a browser picture into a JPEG data URI, or says it is unavailable", async () => {
    const { api, seen } = server({
      "GET /api/sessions/s/artifacts/shot_1/image": {
        status: 200,
        // The answer's own type is never believed: a picture is always drawn as a JPEG.
        headers: { "content-type": "text/html" },
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      },
      "GET /api/sessions/s/artifacts/shot_empty/image": { status: 200, bytes: new Uint8Array() },
      "GET /api/sessions/s/artifacts/shot_down/image": "down",
    });
    expect(await readArtifactImage(api, "s", "shot_1")).toEqual({
      kind: "image",
      dataUri: "data:image/jpeg;base64,/9j/4A==",
    });
    expect(seen[0]?.init.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(await readArtifactImage(api, "s", "shot_missing")).toEqual({ kind: "unavailable" });
    expect(await readArtifactImage(api, "s", "shot_empty")).toEqual({ kind: "unavailable" });
    expect(await readArtifactImage(api, "s", "shot_down")).toEqual({ kind: "unavailable" });
    expect(await readArtifactImage(signedOut(), "s", "shot_1")).toEqual({ kind: "denied" });
    // Ids are one encoded path segment each.
    await readArtifactImage(api, "a/b", "c d");
    expect(seen.at(-1)?.url).toBe(`${ORIGIN}/api/sessions/a%2Fb/artifacts/c%20d/image`);
  });

  it("says a picture is unavailable when its body cannot be read", async () => {
    const answered = (response: Record<string, unknown>) => ({
      requestRaw: async () => ({
        kind: "answered" as const,
        status: 200,
        response: { status: 200, json: async () => ({}), ...response },
      }),
    });
    expect(await readArtifactImage(answered({}), "s", "shot_1")).toEqual({ kind: "unavailable" });
    expect(
      await readArtifactImage(
        answered({ arrayBuffer: async () => Promise.reject(new Error("cut off")) }),
        "s",
        "shot_1",
      ),
    ).toEqual({ kind: "unavailable" });
  });

  it("encodes base64 for every tail length", () => {
    const encode = (text: string) => bytesToBase64(new TextEncoder().encode(text));
    expect(encode("")).toBe("");
    expect(encode("f")).toBe("Zg==");
    expect(encode("fo")).toBe("Zm8=");
    expect(encode("foo")).toBe("Zm9v");
    expect(encode("foobar")).toBe("Zm9vYmFy");
  });
});

describe("repositories and attachments", () => {
  it("lists repositories and branches, mints the install link, and removes and restores", async () => {
    const { api, seen } = server({
      "GET /api/repositories": { status: 200, body: { repositories: [REPO_ROW] } },
      "GET /api/repositories/rc_1/branches?q=feat%2Fx": {
        status: 200,
        body: {
          branches: [{ name: "feat/x", protected: false, default: false }],
          defaultBranch: "main",
          truncated: false,
        },
      },
      "POST /api/github/install-url": {
        status: 201,
        body: { installUrl: "https://github.test/apps/x" },
      },
      "DELETE /api/repositories/rc_1": {
        status: 200,
        body: { repository: { ...REPO_ROW, removedAt: "2026-11-30T10:00:00.000Z" } },
      },
      "POST /api/repositories/rc_1/restore": { status: 200, body: { repository: REPO_ROW } },
    });
    expect((await listRepositories(api)).kind).toBe("listed");
    expect((await listBranches(api, "rc_1", " feat/x ")).kind).toBe("listed");
    expect(seen[1]?.url).toBe(`${ORIGIN}/api/repositories/rc_1/branches?q=feat%2Fx`);
    expect(await requestInstallUrl(api)).toEqual({
      kind: "minted",
      installUrl: "https://github.test/apps/x",
    });
    expect((await removeRepository(api, "rc_1")).kind).toBe("updated");
    expect((await restoreRepository(api, "rc_1")).kind).toBe("updated");
  });

  it("saves the network preset and names a bad host", async () => {
    const { api, seen } = server({
      "PUT /api/repositories/rc_1/egress": {
        status: 400,
        body: { error: "invalid_host", host: "bad host", reason: "not_a_hostname" },
      },
    });
    const saved = await saveRepositoryEgress(api, "rc_1", "package_managers", ["bad host"]);
    expect(bodyOf(seen[0]?.init as HttpInit)).toEqual({
      preset: "package_managers",
      extraHosts: ["bad host"],
    });
    expect(saved.kind).not.toBe("saved");
  });

  it("uploads a photo from its URI with its name in the header, and reads a refusal", async () => {
    const { api, seen } = server({
      "POST /api/attachments": {
        status: 201,
        body: {
          attachment: {
            artifactId: "att_1",
            kind: "file",
            contentType: "image/jpeg",
            byteSize: 10,
            label: "Photo 1.jpg",
          },
        },
      },
      "DELETE /api/attachments/att_1": { status: 204, body: {} },
    });
    const uploaded = await uploadAttachment(api, { uri: "file:///tmp/p.jpg", name: "Photo 1.jpg" });
    expect(uploaded).toMatchObject({ kind: "uploaded", ref: { artifactId: "att_1" } });
    expect(seen[0]?.init.body).toEqual({ uri: "file:///tmp/p.jpg" });
    expect(seen[0]?.init.headers["x-oncue-file-name"]).toBe("Photo%201.jpg");
    await discardAttachment(api, "att_1");
    expect(seen[1]?.init.method).toBe("DELETE");

    const refused = server({
      "POST /api/attachments": { status: 413, body: { error: "too_large" } },
    });
    expect(await uploadAttachment(refused.api, { uri: "file:///x", name: "x" })).toMatchObject({
      kind: "failed",
    });
    const down = server({ "POST /api/attachments": "down" });
    expect(await uploadAttachment(down.api, { uri: "file:///x", name: "x" })).toEqual({
      kind: "failed",
      message: "The upload did not reach OnCue.",
    });
  });
});

describe("settings", () => {
  it("reads and changes agent permission defaults", async () => {
    const settings = { defaultMode: "always", rules: [] };
    const { api, seen } = server({
      "GET /api/approval-settings": { status: 200, body: settings },
      "PUT /api/approval-settings/default": { status: 200, body: settings },
      "DELETE /api/approval-settings/rules/secret_file": { status: 200, body: settings },
    });
    expect((await readApprovalSettings(api)).kind).toBe("read");
    expect((await setApprovalDefault(api, "always")).kind).toBe("read");
    expect(bodyOf(seen[1]?.init as HttpInit)).toEqual({ mode: "always" });
    expect((await removeApprovalRule(api, "secret_file")).kind).toBe("read");
  });

  it("changes notification preferences, devices, and the webhook, and shows a rotated secret once", async () => {
    const body = {
      push: { configured: false, publicKey: null, devices: [] },
      preferences: {
        push: { needsYou: true, finished: false },
        webhook: { needsYou: true, finished: true },
      },
      webhook: null,
    };
    const { api, seen } = server({
      "GET /api/notifications": { status: 200, body },
      "PUT /api/notifications/preferences": { status: 200, body },
      "DELETE /api/notifications/push-subscriptions/dev_1": { status: 200, body },
      "POST /api/notifications/push-subscriptions/dev_1/test": {
        status: 200,
        body: { outcome: "delivered", status: 201 },
      },
      "PUT /api/notifications/webhook": { status: 400, body: { reason: "url_not_https" } },
      "DELETE /api/notifications/webhook": { status: 200, body },
      "POST /api/notifications/webhook/test": { status: 404, body: {} },
      "POST /api/notifications/webhook/rotate-secret": { status: 200, body: { secret: "whsec_x" } },
    });
    expect((await readNotifications(api)).kind).toBe("read");
    expect((await saveNotificationPreferences(api, body.preferences)).kind).toBe("read");
    expect(bodyOf(seen[1]?.init as HttpInit)).toEqual(body.preferences);
    expect((await removePushDevice(api, "dev_1")).kind).toBe("read");
    expect(await testPushDevice(api, "dev_1")).toEqual({
      kind: "sent",
      outcome: "delivered",
      status: 201,
    });
    expect(await saveWebhook(api, "http://insecure.test")).toEqual({
      kind: "refused",
      reason: "url_not_https",
    });
    expect((await removeWebhook(api)).kind).toBe("read");
    expect(await testWebhook(api)).toEqual({ kind: "failed" });
    expect(await rotateWebhookSecret(api)).toBe("whsec_x");
    expect(await rotateWebhookSecret(server({}).api)).toBeNull();
  });

  it("pins and unpins a session through the account's sidebar preferences", async () => {
    const pinned = withPin({ ...DEFAULT_SIDEBAR_PREFERENCES, pins: ["a"] }, "b", true);
    expect(pinned.pins).toEqual(["a", "b"]);
    expect(withPin(pinned, "a", true)).toBe(pinned);
    expect(withPin(pinned, "a", false).pins).toEqual(["b"]);
    const { api, seen } = server({
      "PUT /api/sidebar-preferences": { status: 200, body: { preferences: pinned } },
    });
    expect((await saveSidebarPreferences(api, pinned)).kind).toBe("read");
    expect(bodyOf(seen[0]?.init as HttpInit)).toEqual({ preferences: pinned });
    expect(
      await saveSidebarPreferences(server({ "PUT /api/sidebar-preferences": "down" }).api, pinned),
    ).toEqual({
      kind: "unavailable",
    });
  });
});

/** Values a person types into a key or secret field, which must go to the Worker and nowhere else. */
const MODEL_KEY = "typed-model-key-SENTINEL-value";
const MODAL_SECRET = "as-SENTINEL-modal-token-secret";
const DEV_SECRET = "postgres://user:SENTINEL-db-password@db/app";
const SECRETS = [MODEL_KEY, MODAL_SECRET, DEV_SECRET, TOKEN];

describe("write-only values", () => {
  let logged: string[];
  const spies: Array<{ mockRestore(): void }> = [];
  beforeEach(() => {
    logged = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(" "));
        }),
      );
    }
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) {
      spy.mockRestore();
    }
  });

  const CONNECTION = {
    connectionId: "mc_1",
    provider: "anthropic",
    status: "active",
    providerAccountHint: "ends 4f21",
    lastValidatedAt: "2026-09-01T00:00:00.000Z",
    createdAt: "2026-08-01T00:00:00.000Z",
  };

  it("go in a request body only: never a URL, a log line, a result, an error, or the phone's storage", async () => {
    const { api, seen } = server({
      "GET /api/model-connections": {
        status: 200,
        body: {
          connections: [CONNECTION],
          catalog: { anthropic: [], openai: [] },
          pricesAsOf: "t",
        },
      },
      "POST /api/model-connections": {
        status: 422,
        body: { error: "validation_failed", category: "authentication_failed" },
      },
      "PUT /api/model-connections/mc_1": { status: 200, body: { connection: CONNECTION } },
      "POST /api/model-connections/mc_1/recheck": {
        status: 200,
        body: { check: "accepted", connection: CONNECTION },
      },
      "POST /api/model-connections/mc_1/revoke": {
        status: 200,
        body: { connection: { ...CONNECTION, status: "revoked" } },
      },
      "GET /api/modal-connection": { status: 200, body: { connection: null } },
      "POST /api/modal-connection": {
        status: 422,
        body: { error: "test_failed", reason: "invalid_credentials" },
      },
      "DELETE /api/modal-connection": { status: 200, body: {} },
      "GET /api/repositories/rc_1/secrets": { status: 200, body: { secrets: [] } },
      "PUT /api/repositories/rc_1/secrets/DATABASE_URL": {
        status: 200,
        body: {
          secret: { secretId: "dsc_1", name: "DATABASE_URL", status: "active", updatedAt: "t" },
        },
      },
      "DELETE /api/repositories/rc_1/secrets/DATABASE_URL": { status: 200, body: {} },
      "GET /api/repositories/rc_1/secret-requests": {
        status: 200,
        body: { state: "none", baseSha: "abc" },
      },
    });
    const results: unknown[] = [];
    results.push(await listModelConnections(api));
    results.push(await addModelConnection(api, "anthropic", MODEL_KEY));
    results.push(await replaceModelKey(api, "mc_1", MODEL_KEY));
    results.push(await checkModelKey(api, "mc_1"));
    results.push(await removeModelKey(api, "mc_1"));
    results.push(await readModalConnection(api));
    results.push(
      await saveModalConnection(api, {
        tokenId: "ak-id",
        tokenSecret: MODAL_SECRET,
        environmentName: null,
      }),
    );
    results.push(await disconnectModal(api));
    results.push(await listSecrets(api, "rc_1"));
    results.push(await saveSecret(api, "rc_1", "DATABASE_URL", DEV_SECRET));
    results.push(await deleteSecret(api, "rc_1", "DATABASE_URL"));
    results.push(await readSecretRequests(api, "rc_1"));
    // Each result is one the screens can read, and the refusals have words.
    expect(results.map((result) => (result as { kind: string }).kind)).toEqual([
      "listed",
      "validation_failed",
      "replaced",
      "checked",
      "revoked",
      "read",
      "test_failed",
      "disconnected",
      "listed",
      "saved",
      "deleted",
      "none",
    ]);
    const words = results.map((result) => requestOutcome(result as { kind: string }).problem);
    expect(words[1]).toBe("The key wasn't accepted: the provider rejected the model key.");
    expect(words[6]).toContain("Modal didn't recognize that token pair");

    // The values went out in bodies, once each per call.
    const bodies = seen.map((call) => (typeof call.init.body === "string" ? call.init.body : ""));
    expect(bodies.filter((body) => body.includes(MODEL_KEY))).toHaveLength(2);
    expect(bodies.filter((body) => body.includes(MODAL_SECRET))).toHaveLength(1);
    expect(bodies.filter((body) => body.includes(DEV_SECRET))).toHaveLength(1);

    const everywhere = [
      ...seen.map((call) => call.url),
      ...logged,
      JSON.stringify(results),
      ...words.map(String),
    ].join("\n");
    for (const secret of SECRETS) {
      expect(everywhere).not.toContain(secret);
    }
    // No body carries the sign-in token either: it is a header alone.
    expect(bodies.join("\n")).not.toContain(TOKEN);
  });

  it("are not written to the phone's SQLite file by the cache or the draft store", async () => {
    const db = memoryDatabase();
    const cache = await createEventCache(db);
    const drafts = await createDraftStore(db);
    const { api } = server({
      "POST /api/model-connections": { status: 500, body: { error: MODEL_KEY } },
      "PUT /api/repositories/rc_1/secrets/X": { status: 500, body: null },
    });
    const added = await addModelConnection(api, "anthropic", MODEL_KEY);
    await saveSecret(api, "rc_1", "X", DEV_SECRET);
    await cache.writeSessions([]);
    await drafts.write("sess_1", { text: "ordinary words", pendingCommandId: null });
    const tables = db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    let dump = "";
    for (const { name } of tables) {
      dump += JSON.stringify(db.raw.prepare(`SELECT * FROM ${name}`).all());
    }
    for (const secret of SECRETS) {
      expect(dump).not.toContain(secret);
    }
    // Even a Worker that echoed a key back in an error is not repeated in the result's words.
    expect(JSON.stringify(added)).not.toContain(MODEL_KEY);
    expect(String(requestOutcome(added).problem)).not.toContain(MODEL_KEY);
  });
});
