/**
 * The browser's `fetch` calls for the `/api/modal-connection` routes. Each
 * answer is read by the parser in `@oncue/client`.
 */

import {
  type DisconnectModalConnectionResult,
  parseDisconnectModalConnectionResponse,
  parseReadModalConnectionResponse,
  parseSaveModalConnectionResponse,
  type ReadModalConnectionResult,
  type SaveModalConnectionResult,
} from "@oncue/client";

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

export async function readModalConnection(): Promise<ReadModalConnectionResult> {
  try {
    const response = await fetch("/api/modal-connection");
    return parseReadModalConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function saveModalConnection(input: {
  tokenId: string;
  tokenSecret: string;
  environmentName: string | null;
}): Promise<SaveModalConnectionResult> {
  try {
    const response = await fetch("/api/modal-connection", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    return parseSaveModalConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function disconnectModalConnection(): Promise<DisconnectModalConnectionResult> {
  try {
    const response = await fetch("/api/modal-connection", { method: "DELETE" });
    return parseDisconnectModalConnectionResponse(response.status);
  } catch {
    return { kind: "unreachable" };
  }
}
