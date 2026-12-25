// The client WebSocket upgrade with a native client's bearer token. The route
// authorizes through the same `verifyClerkSession` as the HTTP API, so every
// refusal arrives as the accept-then-close 4401 or 4403 a cookie's would.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveUserId } from "../auth/register";
import { type ClerkDouble, createClerkDouble, sessionClaims } from "../test/clerk-double";
import { handleCreateSession, realObjectCaller } from "./sessions";
import { handleWebSocketUpgrade } from "./ws";

const createUrl = "https://worker/api/sessions";
const origin = "https://worker";

function envWith(overrides: Partial<Record<keyof Env, unknown>>): Env {
  return { ...env, ...overrides } as unknown as Env;
}

async function createSessionAs(double: ClerkDouble, subject: string): Promise<string> {
  const authed = await double.requestAs(subject, createUrl);
  const testEnv = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });
  const response = await handleCreateSession(
    new Request(createUrl, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: authed.headers.get("cookie") ?? "" },
      body: JSON.stringify({
        commandId: `cmd_${subject}`,
        instruction: { messageId: "msg_1", text: "Fix it", attachments: [] },
      }),
    }),
    testEnv,
    realObjectCaller(testEnv),
    createAllowlistCache(),
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { sessionId: string }).sessionId;
}

function upgrade(sessionId: string, headers: Record<string, string>, query = "?after=0"): Request {
  return new Request(`${origin}/ws/sessions/${sessionId}/client${query}`, {
    headers: { Upgrade: "websocket", ...headers },
  });
}

interface CloseResult {
  readonly code: number;
  readonly reason: string;
  readonly messages: readonly string[];
}

async function closeOf(response: Response): Promise<CloseResult> {
  expect(response.status).toBe(101);
  const client = response.webSocket;
  if (client === null || client === undefined) {
    throw new Error("expected a webSocket on the upgrade response");
  }
  const messages: string[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    client.addEventListener("message", (event: MessageEvent) => {
      messages.push(String(event.data));
    });
    client.addEventListener("close", (event: CloseEvent) => {
      resolve({ code: event.code, reason: event.reason });
    });
    client.accept();
  });
  return { ...(await closed), messages };
}

/** Resolves with the first frame the object sends an accepted socket. */
async function firstFrame(response: Response): Promise<string> {
  expect(response.status).toBe(101);
  const client = response.webSocket;
  if (client === null || client === undefined) {
    throw new Error("expected a webSocket on the upgrade response");
  }
  const frame = new Promise<string>((resolve, reject) => {
    client.addEventListener("message", (event: MessageEvent) => resolve(String(event.data)));
    client.addEventListener("close", (event: CloseEvent) =>
      reject(new Error(`closed ${event.code} ${event.reason}`)),
    );
  });
  client.accept();
  const first = await frame;
  client.close(1000, "done");
  return first;
}

/** A session owned by `subject`, and an upgrade handler bound to it. */
async function ownedSession(subject: string) {
  const double = await createClerkDouble();
  const sessionId = await createSessionAs(double, subject);
  const testEnv = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });
  return {
    double,
    sessionId,
    open: (headers: Record<string, string>) =>
      handleWebSocketUpgrade(upgrade(sessionId, headers), testEnv, createAllowlistCache()),
  };
}

describe("the client upgrade with a bearer: accepted", () => {
  it("opens the owner's session for a native upgrade whose token names this origin", async () => {
    const { double, open } = await ownedSession("ws_bearer_owner");
    const token = await double.tokenFor("ws_bearer_owner", origin);

    const frame = await firstFrame(await open({ Authorization: `Bearer ${token}` }));

    expect(JSON.parse(frame)).toMatchObject({ type: expect.any(String) });
  });

  it("opens it for a token with no authorized party", async () => {
    const { double, open } = await ownedSession("ws_bearer_no_azp");
    const claims: Record<string, unknown> = sessionClaims("ws_bearer_no_azp", origin, 3600);
    delete claims.azp;
    const token = await double.signClaims(claims);

    const frame = await firstFrame(await open({ Authorization: `Bearer ${token}` }));

    expect(JSON.parse(frame)).toMatchObject({ type: expect.any(String) });
  });

  // React Native puts the socket URL's own origin on every handshake.
  it("opens it for an upgrade carrying exactly the request's own Origin", async () => {
    const { double, open } = await ownedSession("ws_bearer_own_origin");
    const token = await double.tokenFor("ws_bearer_own_origin", origin);

    const frame = await firstFrame(
      await open({ Authorization: `Bearer ${token}`, Origin: origin }),
    );

    expect(JSON.parse(frame)).toMatchObject({ type: expect.any(String) });
  });
});

describe("the client upgrade with a bearer: what reaches the session object", () => {
  it("forwards a fresh request with only Upgrade, the verified user id, and `after`, never the bearer", async () => {
    const double = await createClerkDouble();
    const subject = "ws_bearer_forwarded";
    const sessionId = await createSessionAs(double, subject);
    const token = await double.tokenFor(subject, origin);
    const forwarded: Request[] = [];
    const capturingSession = {
      idFromName: (name: string) => env.SESSION.idFromName(name),
      get: () => ({
        fetch: async (request: Request) => {
          forwarded.push(request);
          const pair = new WebSocketPair();
          pair[0].accept();
          return new Response(null, { status: 101, webSocket: pair[1] });
        },
      }),
    };

    const response = await handleWebSocketUpgrade(
      upgrade(
        sessionId,
        {
          Authorization: `Bearer ${token}`,
          Origin: origin,
          "x-oncue-user-id": "forged_identity",
          "x-forwarded-for": "203.0.113.9",
        },
        "?after=7&token=leak",
      ),
      envWith({
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        SESSION: capturingSession,
      }),
      createAllowlistCache(),
    );

    expect(response.status).toBe(101);
    expect(forwarded).toHaveLength(1);
    const [request] = forwarded;
    expect(request?.headers.get("authorization")).toBeNull();
    expect([...(request?.headers.entries() ?? [])].sort()).toEqual([
      ["upgrade", "websocket"],
      ["x-oncue-user-id", await deriveUserId(subject)],
    ]);
    expect(request?.url).toBe(`${origin}/ws/sessions/${sessionId}/client?after=7`);
  });
});

describe("the client upgrade with a bearer: refused with 4401", () => {
  async function expectUnauthenticated(response: Response): Promise<void> {
    const result = await closeOf(response);
    expect(result).toEqual({ code: 4401, reason: "unauthenticated", messages: [] });
  }

  for (const [name, other] of [
    ["a foreign Origin", "https://evil.example"],
    ["Origin null", "null"],
    ["an empty Origin", ""],
    ["its own host on another scheme", "http://worker"],
    ["its own host on another port", "https://worker:8443"],
  ] as const) {
    it(`refuses a valid bearer on an upgrade carrying ${name}`, async () => {
      const subject = `ws_refuse_origin_${name.replaceAll(" ", "_")}`;
      const { double, open } = await ownedSession(subject);
      const token = await double.tokenFor(subject, origin);

      await expectUnauthenticated(await open({ Authorization: `Bearer ${token}`, Origin: other }));
    });
  }

  it("refuses a valid bearer with its own Origin and Sec-Fetch-Site", async () => {
    const { double, open } = await ownedSession("ws_refuse_origin_sfs");
    const token = await double.tokenFor("ws_refuse_origin_sfs", origin);

    await expectUnauthenticated(
      await open({
        Authorization: `Bearer ${token}`,
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
      }),
    );
  });

  it("refuses a valid bearer with its own Origin beside the owner's valid session cookie", async () => {
    const { double, open } = await ownedSession("ws_refuse_origin_cookie");
    const token = await double.tokenFor("ws_refuse_origin_cookie", origin);

    await expectUnauthenticated(
      await open({
        Authorization: `Bearer ${token}`,
        Origin: origin,
        cookie: `__session=${token}`,
      }),
    );
  });

  for (const site of ["same-origin", "none", "same-site", "cross-site"]) {
    it(`refuses a valid bearer sent with Sec-Fetch-Site: ${site}`, async () => {
      const subject = `ws_refuse_sfs_${site.replace("-", "_")}`;
      const { double, open } = await ownedSession(subject);
      const token = await double.tokenFor(subject, origin);

      await expectUnauthenticated(
        await open({ Authorization: `Bearer ${token}`, "Sec-Fetch-Site": site }),
      );
    });
  }

  it("refuses a valid bearer beside the owner's valid plain session cookie", async () => {
    const { double, open } = await ownedSession("ws_refuse_cookie");
    const token = await double.tokenFor("ws_refuse_cookie", origin);

    await expectUnauthenticated(
      await open({ Authorization: `Bearer ${token}`, cookie: `__session=${token}` }),
    );
  });

  it("refuses a valid bearer beside the owner's valid suffixed session cookie", async () => {
    const { double, open } = await ownedSession("ws_refuse_suffixed");
    const token = await double.tokenFor("ws_refuse_suffixed", origin);

    await expectUnauthenticated(
      await open({ Authorization: `Bearer ${token}`, cookie: `__session_abc=${token}` }),
    );
  });

  for (const [name, header] of [
    ["a lower-case scheme", (t: string) => `bearer ${t}`],
    ["the Basic scheme", (t: string) => `Basic ${t}`],
    ["the scheme with no token", () => "Bearer"],
    ["an extra part", (t: string) => `Bearer ${t} extra`],
  ] as const) {
    it(`refuses a malformed Authorization header: ${name}`, async () => {
      const subject = `ws_refuse_malformed_${name.replaceAll(" ", "_")}`;
      const { double, open } = await ownedSession(subject);
      const token = await double.tokenFor(subject, origin);

      await expectUnauthenticated(await open({ Authorization: header(token) }));
    });
  }

  it("refuses an expired token", async () => {
    const { double, open } = await ownedSession("ws_refuse_expired");
    const token = await double.expiredFor("ws_refuse_expired", origin);

    await expectUnauthenticated(await open({ Authorization: `Bearer ${token}` }));
  });

  it("refuses a token that is not valid yet", async () => {
    const { double, open } = await ownedSession("ws_refuse_nbf");
    const later = Math.floor(Date.now() / 1000) + 600;
    const token = await double.signClaims({
      ...sessionClaims("ws_refuse_nbf", origin, 3600),
      nbf: later,
      iat: later - 5,
    });

    await expectUnauthenticated(await open({ Authorization: `Bearer ${token}` }));
  });

  it("refuses a token signed with a foreign key", async () => {
    const { double, open } = await ownedSession("ws_refuse_forged");
    const token = await double.forgedFor("ws_refuse_forged", origin);

    await expectUnauthenticated(await open({ Authorization: `Bearer ${token}` }));
  });

  it("refuses a token whose claims were changed after signing", async () => {
    const { double, open } = await ownedSession("ws_refuse_tampered");
    const [header, , signature] = (await double.tokenFor("someone", origin)).split(".");
    const payload = (await double.tokenFor("ws_refuse_tampered", origin)).split(".")[1];

    await expectUnauthenticated(
      await open({ Authorization: `Bearer ${header}.${payload}.${signature}` }),
    );
  });

  it("refuses a token that names another origin", async () => {
    const { double, open } = await ownedSession("ws_refuse_azp");
    const token = await double.tokenFor("ws_refuse_azp", "https://evil.example");

    await expectUnauthenticated(await open({ Authorization: `Bearer ${token}` }));
  });
});

describe("the client upgrade with a bearer: refused with 4403", () => {
  it("refuses a verified subject that is not on the allowlist", async () => {
    const { double, sessionId } = await ownedSession("ws_allowlisted_owner");
    const token = await double.tokenFor("ws_not_allowlisted", origin);

    const result = await closeOf(
      await handleWebSocketUpgrade(
        upgrade(sessionId, { Authorization: `Bearer ${token}` }),
        envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: "ws_allowlisted_owner" }),
        createAllowlistCache(),
      ),
    );

    expect(result).toEqual({ code: 4403, reason: "forbidden", messages: [] });
  });

  it("refuses a valid bearer for someone else's session, as a cookie is refused", async () => {
    const { double, sessionId } = await ownedSession("ws_victim_owner");
    const token = await double.tokenFor("ws_bearer_attacker", origin);

    const result = await closeOf(
      await handleWebSocketUpgrade(
        upgrade(sessionId, { Authorization: `Bearer ${token}` }),
        envWith({
          CLERK_JWT_KEY: double.jwtKey,
          ONCUE_USER_ALLOWLIST: "ws_victim_owner,ws_bearer_attacker",
        }),
        createAllowlistCache(),
      ),
    );

    expect(result).toEqual({ code: 4403, reason: "forbidden", messages: [] });
  });
});
