// A native client through the real Worker entry: the same-origin guard runs
// first and classes a request with no `Origin` and no `Sec-Fetch-Site` as
// `unknown_client`, and an upgrade with its own `Origin` as `same_origin`, so a
// bearer reaches authorization on the HTTP API and on the client WebSocket
// upgrade alike (record 05).

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { classifyRequestOrigin } from "./auth/same-origin";
import worker from "./index";
import { createClerkDouble } from "./test/clerk-double";

const origin = "http://example.com";

// The entry's allowlist cache is module-scoped and outlives one test, so every
// test here shares one allowlist naming all of its subjects.
const ALLOWLIST = [
  "entry_bearer_lists",
  "entry_bearer_browser",
  "entry_bearer_socket",
  "entry_bearer_origin",
  "entry_bearer_origin_sfs",
  "entry_bearer_foreign",
].join(",");

function envFor(jwtKey: string): Env {
  return { ...env, CLERK_JWT_KEY: jwtKey, ONCUE_USER_ALLOWLIST: ALLOWLIST } as unknown as Env;
}

async function dispatch(request: Request, testEnv: Env): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    request as unknown as Parameters<typeof worker.fetch>[0],
    testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function createAndList(subject: string) {
  const double = await createClerkDouble();
  const testEnv = envFor(double.jwtKey);
  const authorization = `Bearer ${await double.tokenFor(subject, origin)}`;
  const created = await dispatch(
    new Request(`${origin}/api/sessions`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: `cmd_${subject}`,
        instruction: { messageId: "msg_1", text: "Fix it", attachments: [] },
      }),
    }),
    testEnv,
  );
  expect(created.status).toBe(201);
  return { double, testEnv, authorization, created };
}

describe("a native client through the Worker entry", () => {
  it("classes a native request, upgrade or not, as an unknown client the guard lets through", () => {
    const headers = { authorization: "Bearer t" };
    expect(classifyRequestOrigin(new Request(`${origin}/api/sessions`, { headers }))).toBe(
      "unknown_client",
    );
    expect(
      classifyRequestOrigin(
        new Request(`${origin}/ws/sessions/s/client`, {
          headers: { ...headers, upgrade: "websocket" },
        }),
      ),
    ).toBe("unknown_client");
  });

  it("creates a session with a bearer and lists it with the same bearer", async () => {
    const { testEnv, authorization, created } = await createAndList("entry_bearer_lists");
    const { sessionId } = (await created.json()) as { sessionId: string };

    const listed = await dispatch(
      new Request(`${origin}/api/sessions`, { headers: { authorization } }),
      testEnv,
    );

    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { sessions: { sessionId: string }[] };
    expect(body.sessions.map((session) => session.sessionId)).toEqual([sessionId]);
  });

  it("refuses the same bearer from a browser-shaped request with 401", async () => {
    const { testEnv, authorization } = await createAndList("entry_bearer_browser");

    for (const extra of [{ origin }, { "sec-fetch-site": "same-origin" }]) {
      const listed = await dispatch(
        new Request(`${origin}/api/sessions`, { headers: { authorization, ...extra } }),
        testEnv,
      );
      expect(listed.status).toBe(401);
      expect(await listed.json()).toEqual({ error: "unauthenticated" });
    }
  });

  it("opens the client socket for a native upgrade with a bearer", async () => {
    const { testEnv, authorization, created } = await createAndList("entry_bearer_socket");
    const { sessionId } = (await created.json()) as { sessionId: string };

    const response = await dispatch(
      new Request(`${origin}/ws/sessions/${sessionId}/client?after=0`, {
        headers: { upgrade: "websocket", authorization },
      }),
      testEnv,
    );

    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (client === null || client === undefined) {
      throw new Error("expected a webSocket on the upgrade response");
    }
    const first = new Promise<string>((resolve, reject) => {
      client.addEventListener("message", (event: MessageEvent) => resolve(String(event.data)));
      client.addEventListener("close", (event: CloseEvent) =>
        reject(new Error(`closed ${event.code} ${event.reason}`)),
      );
    });
    client.accept();
    expect(typeof (await first)).toBe("string");
    client.close(1000, "done");
  });

  // React Native puts the socket URL's own origin on every handshake: the guard
  // passes it as same-origin and the bearer path accepts it on an upgrade.
  it("opens the client socket for an upgrade carrying the server's own Origin", async () => {
    const { testEnv, authorization, created } = await createAndList("entry_bearer_origin");
    const { sessionId } = (await created.json()) as { sessionId: string };

    const response = await dispatch(
      new Request(`${origin}/ws/sessions/${sessionId}/client?after=0`, {
        headers: { upgrade: "websocket", authorization, origin },
      }),
      testEnv,
    );

    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (client === null || client === undefined) {
      throw new Error("expected a webSocket on the upgrade response");
    }
    const first = new Promise<string>((resolve, reject) => {
      client.addEventListener("message", (event: MessageEvent) => resolve(String(event.data)));
      client.addEventListener("close", (event: CloseEvent) =>
        reject(new Error(`closed ${event.code} ${event.reason}`)),
      );
    });
    client.accept();
    expect(typeof (await first)).toBe("string");
    client.close(1000, "done");
  });

  it("refuses an upgrade with its own Origin and Sec-Fetch-Site with 4401, after the guard", async () => {
    const { testEnv, authorization, created } = await createAndList("entry_bearer_origin_sfs");
    const { sessionId } = (await created.json()) as { sessionId: string };

    const response = await dispatch(
      new Request(`${origin}/ws/sessions/${sessionId}/client?after=0`, {
        headers: { upgrade: "websocket", authorization, origin, "sec-fetch-site": "same-origin" },
      }),
      testEnv,
    );

    expect(response.status).toBe(101);
    const client = response.webSocket;
    if (client === null || client === undefined) {
      throw new Error("expected a webSocket on the upgrade response");
    }
    const closed = new Promise<number>((resolve) => {
      client.addEventListener("close", (event: CloseEvent) => resolve(event.code));
    });
    client.accept();
    expect(await closed).toBe(4401);
  });

  it("refuses an upgrade with a foreign Origin at the guard, before authorization", async () => {
    const { testEnv, authorization, created } = await createAndList("entry_bearer_foreign");
    const { sessionId } = (await created.json()) as { sessionId: string };

    const response = await dispatch(
      new Request(`${origin}/ws/sessions/${sessionId}/client?after=0`, {
        headers: { upgrade: "websocket", authorization, origin: "https://evil.example" },
      }),
      testEnv,
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "cross_site_request" });
  });
});
