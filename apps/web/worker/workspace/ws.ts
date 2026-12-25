/**
 * `GET /ws/workspace`: the session list's socket. The caller is authorized as
 * every API call is (a browser's cookie or a native client's bearer), and the
 * object is chosen by the workspace that answer names, so no request can name
 * another's. The forwarded request is built new, so neither the cookie nor the
 * token reaches the object.
 */

import { actorWorkspaceId } from "../auth/actor";
import type { AllowlistCache } from "../auth/allowlist";
import {
  AUTHORIZE_DENIAL_WS_CLOSE_CODE,
  AUTHORIZE_DENIAL_WS_CLOSE_REASON,
  authorizeActor,
} from "../auth/authorize";
import { isWebSocketUpgrade } from "../auth/same-origin";
import { acceptThenClose } from "../routes/ws";
import { WORKSPACE_ID_HEADER } from "./workspace-object";

export async function handleWorkspaceUpgrade(
  request: Request,
  env: Env,
  allowlistCache: AllowlistCache,
): Promise<Response> {
  if (!isWebSocketUpgrade(request)) {
    return new Response("expected a websocket upgrade", { status: 426 });
  }
  const outcome = await authorizeActor(env, request, allowlistCache);
  if (outcome.kind === "denied") {
    return acceptThenClose(
      AUTHORIZE_DENIAL_WS_CLOSE_CODE[outcome.reason],
      AUTHORIZE_DENIAL_WS_CLOSE_REASON[outcome.reason],
    );
  }
  const workspaceId = actorWorkspaceId(outcome.actor);
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId)).fetch(
    new Request("https://workspace/client", {
      headers: { Upgrade: "websocket", [WORKSPACE_ID_HEADER]: workspaceId },
    }),
  );
}
