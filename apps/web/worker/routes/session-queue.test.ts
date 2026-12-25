import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveWorkspaceId } from "../auth/register";
import type { QueueActionResult } from "../session/object/held-messages";
import { createClerkDouble } from "../test/clerk-double";
import { seedSessionIndex } from "../test/session-world";
import { handleQueueAction, matchQueueRoute, type QueueObjectBody } from "./session-queue";

const url = (sessionId: string, messageId: string, segment: string) =>
  `https://oncue.example/api/sessions/${sessionId}/queue/${messageId}/${segment}`;

describe("matchQueueRoute", () => {
  it("reads each action from its path, for POST only", () => {
    expect(matchQueueRoute("/api/sessions/s1/queue/m1/edit", "POST")).toEqual({
      sessionId: "s1",
      messageId: "m1",
      action: "edit",
    });
    expect(matchQueueRoute("/api/sessions/s1/queue/m1/remove", "POST")?.action).toBe("remove");
    expect(matchQueueRoute("/api/sessions/s1/queue/m1/send-now", "POST")?.action).toBe("send_now");
    expect(matchQueueRoute("/api/sessions/s1/queue/m1/edit", "GET")).toBeNull();
    expect(matchQueueRoute("/api/sessions/s1/queue/m1/send_now", "POST")).toBeNull();
    expect(matchQueueRoute("/api/sessions/s1/queue//edit", "POST")).toBeNull();
    expect(matchQueueRoute("/api/sessions/s1/queue/m1/edit/more", "POST")).toBeNull();
  });
});

describe("handleQueueAction", () => {
  it("denies an unauthenticated request before reaching the object", async () => {
    const route = matchQueueRoute("/api/sessions/sess_q_anon/queue/m1/remove", "POST");
    const response = await handleQueueAction(
      new Request(url("sess_q_anon", "m1", "remove"), { method: "POST" }),
      env,
      route as NonNullable<typeof route>,
      createAllowlistCache(),
    );
    expect(response.status).toBe(401);
  });

  it("denies another workspace's session, reading the same as a missing one", async () => {
    await seedSessionIndex("sess_q_victim", await deriveWorkspaceId("q_victim"));
    const double = await createClerkDouble();
    const attackerEnv = {
      ...env,
      CLERK_JWT_KEY: double.jwtKey,
      ONCUE_USER_ALLOWLIST: "q_attacker",
    } as unknown as Env;
    for (const sessionId of ["sess_q_victim", "sess_q_nobody"]) {
      const response = await handleQueueAction(
        await double.requestAs("q_attacker", url(sessionId, "m1", "send-now"), { method: "POST" }),
        attackerEnv,
        { sessionId, messageId: "m1", action: "send_now" },
        createAllowlistCache(),
      );
      expect(response.status).toBe(403);
    }
  });

  describe("for the owner", () => {
    const subject = "q_owner";
    let ownerSessions = 0;

    /** The owner's env, with the object replaced when `answer` is given. */
    async function owner(answer?: (body: QueueObjectBody) => Promise<Response>) {
      ownerSessions += 1;
      const sessionId = `sess_q_owner_${ownerSessions}`;
      await seedSessionIndex(sessionId, await deriveWorkspaceId(subject));
      const double = await createClerkDouble();
      const seen: QueueObjectBody[] = [];
      const ownerEnv = {
        ...env,
        CLERK_JWT_KEY: double.jwtKey,
        ONCUE_USER_ALLOWLIST: subject,
        ...(answer === undefined
          ? {}
          : {
              SESSION: {
                idFromName: (name: string) => env.SESSION.idFromName(name),
                get: () => ({
                  fetch: async (_url: string, init: RequestInit) => {
                    const body = JSON.parse(init.body as string) as QueueObjectBody;
                    seen.push(body);
                    return answer(body);
                  },
                }),
              },
            }),
      } as unknown as Env;
      const send = async (messageId: string, segment: string, body?: string) => {
        const route = matchQueueRoute(
          `/api/sessions/${sessionId}/queue/${messageId}/${segment}`,
          "POST",
        );
        return handleQueueAction(
          await double.requestAs(subject, url(sessionId, messageId, segment), {
            method: "POST",
            ...(body === undefined ? {} : { body }),
          }),
          ownerEnv,
          route as NonNullable<typeof route>,
          createAllowlistCache(),
        );
      };
      return { send, seen };
    }

    const answering = (result: QueueActionResult) => async () => Response.json(result);

    it("refuses a message id that could not be one, before the object", async () => {
      const { send, seen } = await owner(answering({ kind: "ok" }));
      const response = await send("m%2E1", "remove");
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_message_id" });
      const long = await send("m".repeat(129), "remove");
      expect(long.status).toBe(400);
      expect(seen).toEqual([]);
    });

    it.each([
      ["no body", undefined],
      ["a body that is not JSON", "{"],
      ["a body with other fields", JSON.stringify({ text: "x", extra: 1 })],
      ["a body without text", JSON.stringify({})],
      ["blank text", JSON.stringify({ text: "  \n " })],
    ])("refuses an edit with %s, before the object", async (_name, body) => {
      const { send, seen } = await owner(answering({ kind: "ok" }));
      const response = await send("m1", "edit", body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_body" });
      expect(seen).toEqual([]);
    });

    it("hands the object the action, the message, and only an edit's text", async () => {
      const { send, seen } = await owner(answering({ kind: "ok" }));
      expect((await send("m1", "edit", JSON.stringify({ text: "new words" }))).status).toBe(200);
      expect((await send("m2", "remove", JSON.stringify({ text: "ignored" }))).status).toBe(200);
      const sent = await send("m3", "send-now");
      expect(sent.status).toBe(200);
      expect(await sent.json()).toEqual({});
      expect(seen).toEqual([
        { messageId: "m1", action: "edit", text: "new words" },
        { messageId: "m2", action: "remove", text: null },
        { messageId: "m3", action: "send_now", text: null },
      ]);
    });

    it("answers 409 with the object's reason for a refusal", async () => {
      const { send } = await owner(answering({ kind: "refused", reason: "run_starting" }));
      const response = await send("m1", "send-now");
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "run_starting" });
    });

    it("answers 502 when the object cannot be reached or answers an error", async () => {
      const down = await owner(async () => {
        throw new Error("object unreachable");
      });
      const unreachable = await down.send("m1", "remove");
      expect(unreachable.status).toBe(502);
      expect(await unreachable.json()).toEqual({ error: "failed to reach the session object" });

      const broken = await owner(async () => new Response("no", { status: 500 }));
      const refused = await broken.send("m1", "remove");
      expect(refused.status).toBe(502);
      expect(await refused.json()).toEqual({ error: "the session object rejected the request" });
    });

    it("answers 404 from the real object when it holds no session", async () => {
      const { send } = await owner();
      const response = await send("m1", "remove");
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    });
  });
});
