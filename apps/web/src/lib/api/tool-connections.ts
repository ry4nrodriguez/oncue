/**
 * The browser's `fetch` calls for the `/api/connections` routes. Each answer
 * is read by the parser in `@oncue/client`. Sign-in returns to
 * `/settings/connections`, so the web always asks for the web return address.
 */

import {
  type DisconnectToolConnectionResult,
  type FinishToolConnectionResult,
  type ListToolConnectionsResult,
  parseDisconnectToolConnectionResponse,
  parseFinishToolConnectionResponse,
  parseListToolConnectionsResponse,
  parseStartToolConnectionResponse,
  parseTestToolConnectionResponse,
  type StartToolConnectionResult,
  type TestToolConnectionResult,
} from "@oncue/client";

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function listToolConnections(): Promise<ListToolConnectionsResult> {
  try {
    const response = await fetch("/api/connections");
    return parseListToolConnectionsResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function startToolConnection(
  providerId: string,
  reconnects: string | null,
): Promise<StartToolConnectionResult> {
  try {
    const response = await postJson(`/api/connections/${encodeURIComponent(providerId)}/start`, {
      returnTo: "web",
      ...(reconnects === null ? {} : { reconnects }),
    });
    return parseStartToolConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function finishToolConnection(
  flow: string,
  finish: string,
): Promise<FinishToolConnectionResult> {
  try {
    const response = await postJson("/api/connections/finish", { flow, finish });
    return parseFinishToolConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function testToolConnection(connectionId: string): Promise<TestToolConnectionResult> {
  try {
    const response = await fetch(`/api/connections/${encodeURIComponent(connectionId)}/test`, {
      method: "POST",
    });
    return parseTestToolConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}

export async function disconnectToolConnection(
  connectionId: string,
): Promise<DisconnectToolConnectionResult> {
  try {
    const response = await fetch(`/api/connections/${encodeURIComponent(connectionId)}`, {
      method: "DELETE",
    });
    return parseDisconnectToolConnectionResponse(response.status, await readJson(response));
  } catch {
    return { kind: "unreachable" };
  }
}
