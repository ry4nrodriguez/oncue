import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveWorkspaceId } from "../auth/register";
import { createClerkDouble } from "../test/clerk-double";
import { seedSessionIndex } from "../test/session-world";
import { extractPreviewSessionId, handlePreviewTicket } from "./session-preview";

const url = (sessionId: string) => `https://oncue.example/api/sessions/${sessionId}/preview/ticket`;

describe("extractPreviewSessionId", () => {
  it("extracts the session id from the ticket path and nothing else", () => {
    expect(extractPreviewSessionId("/api/sessions/sess_1/preview/ticket")).toBe("sess_1");
    expect(extractPreviewSessionId("/api/sessions/sess_1/preview")).toBeNull();
    expect(extractPreviewSessionId("/api/sessions//preview/ticket")).toBeNull();
  });
});

describe("handlePreviewTicket", () => {
  it("denies an unauthenticated request before reaching the object", async () => {
    const response = await handlePreviewTicket(
      new Request(url("sess_pv_anon"), { method: "POST", body: "{}" }),
      env,
      "sess_pv_anon",
      createAllowlistCache(),
    );
    expect(response.status).toBe(401);
  });

  it("denies a session owned by someone else", async () => {
    await seedSessionIndex("sess_pv_victim", await deriveWorkspaceId("pv_victim"));
    const double = await createClerkDouble();
    const response = await handlePreviewTicket(
      await double.requestAs("pv_attacker", url("sess_pv_victim"), {
        method: "POST",
        body: JSON.stringify({ mode: "frame", path: "/" }),
      }),
      {
        ...env,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: "pv_attacker",
      } as unknown as Env,
      "sess_pv_victim",
      createAllowlistCache(),
    );
    expect(response.status).toBe(403);
  });

  async function owner(sessionId: string, subject: string) {
    await seedSessionIndex(sessionId, await deriveWorkspaceId(subject));
    const double = await createClerkDouble();
    const sent: unknown[] = [];
    const withObject = (answer: () => Promise<Response>): Env =>
      ({
        ...env,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        SESSION: {
          idFromName: (name: string) => env.SESSION.idFromName(name),
          get: () => ({
            fetch: async (_url: string, init: RequestInit) => {
              sent.push(JSON.parse(String(init.body)));
              return answer();
            },
          }),
        },
      }) as unknown as Env;
    const ask = (objectEnv: Env, body: unknown, at = url(sessionId)) =>
      double
        .requestAs(subject, at, { method: "POST", body: JSON.stringify(body) })
        .then((request) =>
          handlePreviewTicket(request, objectEnv, sessionId, createAllowlistCache()),
        );
    const raw = (objectEnv: Env, body: string) =>
      double
        .requestAs(subject, url(sessionId), { method: "POST", body })
        .then((request) =>
          handlePreviewTicket(request, objectEnv, sessionId, createAllowlistCache()),
        );
    return { withObject, ask, raw, sent };
  }

  it("passes the mode, the path, and its own origin to the object, and answers the URL uncached", async () => {
    const { withObject, ask, sent } = await owner("sess_pv_ok", "pv_owner_ok");
    const issued = {
      kind: "issued",
      url: "https://ta.modal.host/__oncue/enter?ticket=t",
      generation: 2,
      expiresInMs: 60000,
    };
    const response = await ask(
      withObject(async () => Response.json(issued)),
      { mode: "tab", path: "/about", appOrigin: "https://evil.example" },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      url: issued.url,
      generation: 2,
      expiresInMs: 60000,
    });
    // The body's origin is never the one the object is given.
    expect(sent).toEqual([{ mode: "tab", path: "/about", appOrigin: "https://oncue.example" }]);
  });

  it.each([
    ["not JSON", "x{"],
    ["no mode", JSON.stringify({ path: "/" })],
    ["a protocol-relative path", JSON.stringify({ mode: "frame", path: "//evil.example/" })],
  ])("answers 400 to a body that is %s", async (label, raw) => {
    const tag = label.replace(/[^a-z]/g, "");
    const { withObject, sent, raw: askRaw } = await owner(`sess_pv_bad_${tag}`, `pv_bad_${tag}`);
    const response = await askRaw(
      withObject(async () => Response.json({})),
      raw,
    );
    expect(response.status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("maps each refusal to its status", async () => {
    const { withObject, ask } = await owner("sess_pv_refused", "pv_owner_refused");
    for (const [reason, status] of [
      ["no_sandbox", 409],
      ["sandbox_starting", 409],
      ["preview_unsupported", 409],
      ["rate_limited", 429],
      ["bridge_unavailable", 503],
    ] as const) {
      const response = await ask(
        withObject(async () => Response.json({ kind: "refused", reason })),
        { mode: "frame", path: "/" },
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: reason });
    }
  });

  it("answers 502 when the object cannot be reached or answers with an error", async () => {
    const { withObject, ask } = await owner("sess_pv_down", "pv_owner_down");
    const unreachable = await ask(
      withObject(async () => {
        throw new Error("down");
      }),
      { mode: "frame", path: "/" },
    );
    expect(unreachable.status).toBe(502);
    const refused = await ask(
      withObject(async () => new Response("no", { status: 500 })),
      { mode: "frame", path: "/" },
    );
    expect(refused.status).toBe(502);
  });

  it("answers 400 on an origin that may not frame the preview", async () => {
    const { withObject, ask, sent } = await owner("sess_pv_http", "pv_owner_http");
    const response = await ask(
      withObject(async () => Response.json({})),
      { mode: "frame", path: "/" },
      "http://oncue.example/api/sessions/sess_pv_http/preview/ticket",
    );
    expect(response.status).toBe(400);
    expect(sent).toEqual([]);
  });
});
