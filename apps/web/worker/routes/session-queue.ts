/**
 * `POST /api/sessions/:id/queue/:messageId/{edit,remove,send-now}`: the
 * owner's actions on a message waiting for the next run (record 10). Plain
 * HTTP rather than session commands, because every command writes
 * `command.acknowledged` or `command.rejected` into the log naming its type,
 * and an older client cannot parse a type it does not know. The object
 * decides each action; answers are `200 {}` or `409 { error }` with a
 * `QueueRefusal`.
 */

import { parseQueueEdit, type QueueAction } from "@oncue/protocol";
import type { AllowlistCache } from "../auth/allowlist";
import { AUTHORIZE_DENIAL_HTTP_STATUS, authorizeSessionRequest } from "../auth/authorize";
import type { QueueActionResult } from "../session/object/held-messages";

const QUEUE_PATH = /^\/api\/sessions\/([^/]+)\/queue\/([^/]+)\/(edit|remove|send-now)$/;

/** Ids are opaque, as the protocol's are: at most 128 characters, and none that could break a path. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const ACTION_OF_SEGMENT: Readonly<Record<string, QueueAction>> = {
  edit: "edit",
  remove: "remove",
  "send-now": "send_now",
};

export type QueueRoute = {
  readonly sessionId: string;
  readonly messageId: string;
  readonly action: QueueAction;
};

export function matchQueueRoute(pathname: string, method: string): QueueRoute | null {
  if (method !== "POST") {
    return null;
  }
  const match = QUEUE_PATH.exec(pathname);
  if (match === null) {
    return null;
  }
  const [, sessionId, messageId, segment] = match as unknown as [string, string, string, string];
  return { sessionId, messageId, action: ACTION_OF_SEGMENT[segment] as QueueAction };
}

/** The body the object reads: the action, the message, and an edit's new text. */
export type QueueObjectBody = {
  readonly messageId: string;
  readonly action: QueueAction;
  readonly text: string | null;
};

export async function handleQueueAction(
  request: Request,
  env: Env,
  route: QueueRoute,
  allowlistCache: AllowlistCache,
): Promise<Response> {
  const outcome = await authorizeSessionRequest(env, request, route.sessionId, allowlistCache);
  if (outcome.kind === "denied") {
    return Response.json(
      { error: outcome.reason },
      { status: AUTHORIZE_DENIAL_HTTP_STATUS[outcome.reason] },
    );
  }
  if (!SAFE_ID.test(route.messageId)) {
    return Response.json({ error: "bad_message_id" }, { status: 400 });
  }
  let text: string | null = null;
  if (route.action === "edit") {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return Response.json({ error: "bad_body" }, { status: 400 });
    }
    const edit = parseQueueEdit(raw);
    // An edit that empties the message is a removal, which has its own button.
    if (edit === null || edit.text.trim() === "") {
      return Response.json({ error: "bad_body" }, { status: 400 });
    }
    text = edit.text;
  }
  const body: QueueObjectBody = { messageId: route.messageId, action: route.action, text };
  let response: Response;
  try {
    const stub = env.SESSION.get(env.SESSION.idFromName(route.sessionId));
    response = await stub.fetch("https://session/internal/queue", {
      method: "POST",
      body: JSON.stringify(body),
    });
  } catch {
    return Response.json({ error: "failed to reach the session object" }, { status: 502 });
  }
  if (!response.ok) {
    return Response.json({ error: "the session object rejected the request" }, { status: 502 });
  }
  const result = (await response.json()) as QueueActionResult;
  switch (result.kind) {
    case "ok":
      return Response.json({}, { status: 200 });
    case "refused":
      return Response.json({ error: result.reason }, { status: 409 });
    case "not_found":
      return Response.json({ error: "not_found" }, { status: 404 });
  }
}
