/**
 * One object per workspace, holding the sockets of that workspace's open
 * session lists. It stores nothing and keeps no state: a signal is sent to
 * every socket as it arrives, and the pacing is the sender's
 * (`session-signal.ts`) and the reader's (`packages/client`), so no timer here
 * holds the object awake between signals.
 */

import { DurableObject } from "cloudflare:workers";
import {
  encodeWorkspaceFrame,
  KEEPALIVE_REPLY,
  KEEPALIVE_REQUEST,
  type ListChangePace,
} from "@oncue/protocol";

export const WORKSPACE_ID_HEADER = "x-oncue-workspace-id";

export class WorkspaceObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The runtime answers a keepalive itself, so an idle list never wakes the object.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(KEEPALIVE_REQUEST, KEEPALIVE_REPLY),
    );
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("not found", { status: 404 });
    }
    const pair = new WebSocketPair();
    const server = pair[0];
    const client = pair[1];
    // The route chose this object by the caller's verified workspace; the
    // object checks the header names the same one before it holds the socket.
    const workspaceId = request.headers.get(WORKSPACE_ID_HEADER);
    if (workspaceId === null || !this.env.WORKSPACE.idFromName(workspaceId).equals(this.ctx.id)) {
      server.accept();
      server.close(4403, "forbidden");
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(server);
    server.send(encodeWorkspaceFrame({ type: "workspace.connected" }));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Tells every open list to read again. Reached only through the binding. */
  listChanged(pace: ListChangePace): void {
    const frame = encodeWorkspaceFrame({ type: "workspace.list_changed", pace });
    for (const ws of this.ctx.getWebSockets()) {
      // A closing socket stays listed until its peer answers, and a send to it throws.
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(frame);
      }
    }
  }

  // A client has nothing to say here, and each message would be billed and wake the object.
  override webSocketMessage(ws: WebSocket): void {
    ws.close(1008, "no messages are read here");
  }
}
