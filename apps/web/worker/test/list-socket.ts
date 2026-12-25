// A session list's socket held straight on the workspace object, so a test can
// count what a list is told.

import { env } from "cloudflare:test";
import { WORKSPACE_ID_HEADER } from "../workspace/workspace-object";

export interface ListSocket {
  /** Every text frame received, the `workspace.connected` first. */
  readonly frames: string[];
  /** The pace of every change heard. */
  paces(): string[];
  /** The close code, once the socket closed. */
  closeCode(): number | null;
  readonly socket: WebSocket;
}

export function holdListSocket(response: Response): ListSocket {
  const socket = response.webSocket;
  if (socket === null || socket === undefined) {
    throw new Error(`the upgrade answered ${response.status} with no socket`);
  }
  const frames: string[] = [];
  let code: number | null = null;
  socket.addEventListener("message", (event: MessageEvent) => {
    frames.push(String(event.data));
  });
  socket.addEventListener("close", (event: CloseEvent) => {
    code = event.code;
  });
  socket.accept();
  return {
    frames,
    paces: () =>
      frames
        .map((frame) => JSON.parse(frame) as { type: string; pace?: string })
        .filter((frame) => frame.type === "workspace.list_changed")
        .map((frame) => String(frame.pace)),
    closeCode: () => code,
    socket,
  };
}

export function workspaceStub(workspaceId: string) {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId));
}

export async function openListSocket(workspaceId: string): Promise<ListSocket> {
  return holdListSocket(
    await workspaceStub(workspaceId).fetch(
      new Request("https://workspace/client", {
        headers: { Upgrade: "websocket", [WORKSPACE_ID_HEADER]: workspaceId },
      }),
    ),
  );
}
