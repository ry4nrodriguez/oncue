/**
 * The owner's side chats on a session (record 13, "Side chat"):
 *
 * - `GET /api/sessions/:id/side-chats`: the chats.
 * - `GET /api/sessions/:id/side-chats/:chat`: one chat's messages.
 * - `POST /api/sessions/:id/side-chats`: a new chat with its first question.
 * - `POST /api/sessions/:id/side-chats/:chat/messages`: another question.
 * - `POST /api/sessions/:id/side-chats/:chat/stop`: stops the answer.
 * - `DELETE /api/sessions/:id/side-chats/:chat`: deletes the chat.
 *
 * Plain HTTP rather than session commands, because a command writes its
 * acknowledgement into the event log, and a side chat must never enter the
 * agent's record. The object decides everything; a refusal is
 * `409 { error }` with a `SideRefusal`.
 */

import { parseSideQuestion, type SideQuestion } from "@oncue/protocol";
import type { AllowlistCache } from "../auth/allowlist";
import { AUTHORIZE_DENIAL_HTTP_STATUS, authorizeSessionRequest } from "../auth/authorize";
import type { SideChatOp, SideChatResult } from "../session/object/side-chat";

const LIST_PATH = /^\/api\/sessions\/([^/]+)\/side-chats$/;
const CHAT_PATH = /^\/api\/sessions\/([^/]+)\/side-chats\/([^/]+)$/;
const ACTION_PATH = /^\/api\/sessions\/([^/]+)\/side-chats\/([^/]+)\/(messages|stop)$/;

/** A chat id as the object numbers them: a positive integer, and nothing that could break a path. */
const CHAT_ID = /^[1-9][0-9]{0,8}$/;

/** A question and its quote are at most 16,000 characters; anything far past that is not one. */
export const SIDE_BODY_MAX_BYTES = 64 * 1024;

export type SideChatRoute =
  | { readonly sessionId: string; readonly kind: "list" | "start" }
  | {
      readonly sessionId: string;
      readonly kind: "read" | "ask" | "stop" | "delete";
      readonly chat: string;
    };

export function matchSideChatRoute(pathname: string, method: string): SideChatRoute | null {
  const list = LIST_PATH.exec(pathname);
  if (list !== null) {
    const sessionId = list[1] as string;
    if (method === "GET") {
      return { sessionId, kind: "list" };
    }
    return method === "POST" ? { sessionId, kind: "start" } : null;
  }
  const action = ACTION_PATH.exec(pathname);
  if (action !== null) {
    return method === "POST"
      ? {
          sessionId: action[1] as string,
          chat: action[2] as string,
          kind: action[3] === "messages" ? "ask" : "stop",
        }
      : null;
  }
  const chat = CHAT_PATH.exec(pathname);
  if (chat !== null) {
    const sessionId = chat[1] as string;
    const chatId = chat[2] as string;
    if (method === "GET") {
      return { sessionId, chat: chatId, kind: "read" };
    }
    return method === "DELETE" ? { sessionId, chat: chatId, kind: "delete" } : null;
  }
  return null;
}

async function readQuestion(request: Request): Promise<SideQuestion | null> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (text.length > SIDE_BODY_MAX_BYTES) {
    return null;
  }
  try {
    return parseSideQuestion(JSON.parse(text));
  } catch {
    return null;
  }
}

function answer(result: SideChatResult): Response {
  switch (result.kind) {
    case "list":
      return Response.json({ chats: result.chats }, { status: 200 });
    case "chat":
      return Response.json(result.detail, { status: 200 });
    case "asked":
      return Response.json(
        { chatId: result.chatId, questionId: result.questionId, answerId: result.answerId },
        { status: 202 },
      );
    case "refused":
      return Response.json({ error: result.reason }, { status: 409 });
    case "ok":
      return Response.json({}, { status: 200 });
    case "not_found":
      return Response.json({ error: "not_found" }, { status: 404 });
  }
}

export async function handleSideChatRoute(
  request: Request,
  env: Env,
  route: SideChatRoute,
  allowlistCache: AllowlistCache,
): Promise<Response> {
  const outcome = await authorizeSessionRequest(env, request, route.sessionId, allowlistCache);
  if (outcome.kind === "denied") {
    return Response.json(
      { error: outcome.reason },
      { status: AUTHORIZE_DENIAL_HTTP_STATUS[outcome.reason] },
    );
  }
  let op: SideChatOp;
  if (route.kind === "list") {
    op = { op: "list" };
  } else if (route.kind === "start") {
    const question = await readQuestion(request);
    if (question === null) {
      return Response.json({ error: "bad_body" }, { status: 400 });
    }
    op = { op: "ask", chatId: null, question };
  } else {
    const { chat } = route as Extract<SideChatRoute, { readonly chat: string }>;
    if (!CHAT_ID.test(chat)) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    const chatId = Number(chat);
    if (route.kind === "ask") {
      const question = await readQuestion(request);
      if (question === null) {
        return Response.json({ error: "bad_body" }, { status: 400 });
      }
      op = { op: "ask", chatId, question };
    } else {
      op = { op: route.kind, chatId };
    }
  }
  let response: Response;
  try {
    const stub = env.SESSION.get(env.SESSION.idFromName(route.sessionId));
    response = await stub.fetch("https://session/internal/side-chat", {
      method: "POST",
      body: JSON.stringify(op),
    });
  } catch {
    return Response.json({ error: "failed to reach the session object" }, { status: 502 });
  }
  if (!response.ok) {
    return Response.json({ error: "the session object rejected the request" }, { status: 502 });
  }
  return answer((await response.json()) as SideChatResult);
}
