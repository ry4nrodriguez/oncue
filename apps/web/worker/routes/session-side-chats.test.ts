import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveWorkspaceId } from "../auth/register";
import type { SideChatOp, SideChatResult } from "../session/object/side-chat";
import { createClerkDouble } from "../test/clerk-double";
import { seedSessionIndex } from "../test/session-world";
import {
  handleSideChatRoute,
  matchSideChatRoute,
  SIDE_BODY_MAX_BYTES,
  type SideChatRoute,
} from "./session-side-chats";

const ORIGIN = "https://oncue.example";

describe("matchSideChatRoute", () => {
  it("reads each route from its path and method", () => {
    expect(matchSideChatRoute("/api/sessions/s1/side-chats", "GET")).toEqual({
      sessionId: "s1",
      kind: "list",
    });
    expect(matchSideChatRoute("/api/sessions/s1/side-chats", "POST")).toEqual({
      sessionId: "s1",
      kind: "start",
    });
    expect(matchSideChatRoute("/api/sessions/s1/side-chats/3", "GET")).toEqual({
      sessionId: "s1",
      chat: "3",
      kind: "read",
    });
    expect(matchSideChatRoute("/api/sessions/s1/side-chats/3", "DELETE")).toEqual({
      sessionId: "s1",
      chat: "3",
      kind: "delete",
    });
    expect(matchSideChatRoute("/api/sessions/s1/side-chats/3/messages", "POST")).toEqual({
      sessionId: "s1",
      chat: "3",
      kind: "ask",
    });
    expect(matchSideChatRoute("/api/sessions/s1/side-chats/3/stop", "POST")).toEqual({
      sessionId: "s1",
      chat: "3",
      kind: "stop",
    });
  });

  it("matches no other method or path", () => {
    expect(matchSideChatRoute("/api/sessions/s1/side-chats", "DELETE")).toBeNull();
    expect(matchSideChatRoute("/api/sessions/s1/side-chats/3", "POST")).toBeNull();
    expect(matchSideChatRoute("/api/sessions/s1/side-chats/3/stop", "GET")).toBeNull();
    expect(matchSideChatRoute("/api/sessions/s1/side-chats/3/other", "POST")).toBeNull();
    expect(matchSideChatRoute("/api/sessions/s1/side-chat", "GET")).toBeNull();
    expect(matchSideChatRoute("/api/sessions/s1/side-chats/", "GET")).toBeNull();
  });
});

describe("handleSideChatRoute", () => {
  it("denies an unauthenticated request before reaching the object", async () => {
    const response = await handleSideChatRoute(
      new Request(`${ORIGIN}/api/sessions/sess_sc_anon/side-chats`),
      env,
      { sessionId: "sess_sc_anon", kind: "list" },
      createAllowlistCache(),
    );
    expect(response.status).toBe(401);
  });

  it("denies another workspace's session, reading the same as a missing one", async () => {
    await seedSessionIndex("sess_sc_victim", await deriveWorkspaceId("sc_victim"));
    const double = await createClerkDouble();
    const attackerEnv = {
      ...env,
      CLERK_JWT_KEY: double.jwtKey,
      ONCUE_USER_ALLOWLIST: "sc_attacker",
    } as unknown as Env;
    for (const sessionId of ["sess_sc_victim", "sess_sc_nobody"]) {
      const response = await handleSideChatRoute(
        await double.requestAs("sc_attacker", `${ORIGIN}/api/sessions/${sessionId}/side-chats/1`),
        attackerEnv,
        { sessionId, chat: "1", kind: "read" },
        createAllowlistCache(),
      );
      expect(response.status).toBe(403);
    }
  });

  describe("for the owner", () => {
    const subject = "sc_owner";
    let ownerSessions = 0;

    /** The owner's env, with the object replaced when `answer` is given. */
    async function owner(answer?: (op: SideChatOp) => Promise<Response>) {
      ownerSessions += 1;
      const sessionId = `sess_sc_owner_${ownerSessions}`;
      await seedSessionIndex(sessionId, await deriveWorkspaceId(subject));
      const double = await createClerkDouble();
      const seen: SideChatOp[] = [];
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
                    const op = JSON.parse(init.body as string) as SideChatOp;
                    seen.push(op);
                    return answer(op);
                  },
                }),
              },
            }),
      } as unknown as Env;
      const send = async (path: string, method: string, body?: string) => {
        const route = matchSideChatRoute(`/api/sessions/${sessionId}${path}`, method);
        return handleSideChatRoute(
          await double.requestAs(subject, `${ORIGIN}/api/sessions/${sessionId}${path}`, {
            method,
            ...(body === undefined ? {} : { body }),
          }),
          ownerEnv,
          route as SideChatRoute,
          createAllowlistCache(),
        );
      };
      return { send, seen };
    }

    const answering = (result: SideChatResult) => async () => Response.json(result);
    const QUESTION = JSON.stringify({ messageId: "q_1", text: "Why?" });

    it("passes each route to the object as its operation", async () => {
      const { send, seen } = await owner(answering({ kind: "ok" }));
      await send("/side-chats", "GET");
      await send("/side-chats", "POST", QUESTION);
      await send("/side-chats/2", "GET");
      await send(
        "/side-chats/2/messages",
        "POST",
        JSON.stringify({ messageId: "q_2", text: "And?", quote: "x" }),
      );
      await send("/side-chats/2/stop", "POST");
      await send("/side-chats/2", "DELETE");
      expect(seen).toEqual([
        { op: "list" },
        { op: "ask", chatId: null, question: { messageId: "q_1", text: "Why?" } },
        { op: "read", chatId: 2 },
        { op: "ask", chatId: 2, question: { messageId: "q_2", text: "And?", quote: "x" } },
        { op: "stop", chatId: 2 },
        { op: "delete", chatId: 2 },
      ]);
    });

    it.each([
      ["not JSON", "{"],
      ["no message id", JSON.stringify({ text: "Why?" })],
      ["blank words", JSON.stringify({ messageId: "q_1", text: "   " })],
      ["a field it does not know", JSON.stringify({ messageId: "q_1", text: "Why?", model: "x" })],
      ["far too long", JSON.stringify({ messageId: "q_1", text: "x".repeat(SIDE_BODY_MAX_BYTES) })],
    ])("refuses a question with %s, before the object", async (_what, body) => {
      const { send, seen } = await owner(answering({ kind: "ok" }));
      for (const path of ["/side-chats", "/side-chats/1/messages"]) {
        const response = await send(path, "POST", body);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "bad_body" });
      }
      expect(seen).toEqual([]);
    });

    it("refuses a question whose body cannot be read", async () => {
      const { seen } = await owner(answering({ kind: "ok" }));
      const double = await createClerkDouble();
      await seedSessionIndex("sess_sc_unread", await deriveWorkspaceId(subject));
      const request = await double.requestAs(
        subject,
        `${ORIGIN}/api/sessions/sess_sc_unread/side-chats`,
        {
          method: "POST",
          body: QUESTION,
        },
      );
      await request.text();
      const response = await handleSideChatRoute(
        request,
        { ...env, CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject } as unknown as Env,
        { sessionId: "sess_sc_unread", kind: "start" },
        createAllowlistCache(),
      );
      expect(response.status).toBe(400);
      expect(seen).toEqual([]);
    });

    it.each(["0", "01", "abc", "1234567890", "-1"])(
      "finds no chat numbered %s, before the object",
      async (chat) => {
        const { send, seen } = await owner(answering({ kind: "ok" }));
        const response = await send(`/side-chats/${chat}`, "GET");
        expect(response.status).toBe(404);
        expect(seen).toEqual([]);
      },
    );

    it.each([
      [{ kind: "list", chats: [] }, 200, { chats: [] }],
      [
        { kind: "asked", chatId: 1, questionId: "q_1", answerId: "side_1" },
        202,
        { chatId: 1, questionId: "q_1", answerId: "side_1" },
      ],
      [{ kind: "refused", reason: "busy" }, 409, { error: "busy" }],
      [{ kind: "ok" }, 200, {}],
      [{ kind: "not_found" }, 404, { error: "not_found" }],
    ] as Array<[SideChatResult, number, unknown]>)(
      "answers the object's %j as %i",
      async (result, status, body) => {
        const { send } = await owner(answering(result));
        const response = await send("/side-chats", "GET");
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual(body);
      },
    );

    it("answers a chat as its detail", async () => {
      const detail = {
        chat: { chatId: 1, title: "Why?", createdAt: "x", updatedAt: "x", answering: false },
        messages: [],
      };
      const { send } = await owner(answering({ kind: "chat", detail } as SideChatResult));
      const response = await send("/side-chats/1", "GET");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(detail);
    });

    it("answers 502 when the object cannot be reached or fails", async () => {
      const thrown = await owner(async () => {
        throw new Error("gone");
      });
      expect((await thrown.send("/side-chats", "GET")).status).toBe(502);
      const failed = await owner(async () => new Response("no", { status: 500 }));
      expect((await failed.send("/side-chats", "GET")).status).toBe(502);
    });

    it("reaches the real object, which finds no session there", async () => {
      const { send } = await owner();
      const response = await send("/side-chats", "GET");
      expect(response.status).toBe(404);
    });
  });
});
