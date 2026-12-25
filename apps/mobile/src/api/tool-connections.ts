/**
 * Connections to outside services (Notion first), from the phone: the same
 * `/api/connections` routes the web uses, read by the same parsers. No answer
 * carries a token; the phone holds only the finish value, for one request.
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
import { STANDARD, segment, viaParser } from "./read";
import type { Api } from "./request";

export async function listToolConnections(api: Api): Promise<ListToolConnectionsResult> {
  return viaParser(
    await api.request("/api/connections"),
    parseListToolConnectionsResponse,
    STANDARD,
  );
}

/** Asks the Worker for the vendor's sign-in page, to come back to `returnAddress`. */
export async function startToolConnection(
  api: Api,
  input: {
    readonly providerId: string;
    readonly reconnects: string | null;
    readonly returnAddress: string;
  },
): Promise<StartToolConnectionResult> {
  const answer = await api.request(`/api/connections/${segment(input.providerId)}/start`, {
    method: "POST",
    body: {
      returnTo: "phone",
      returnAddress: input.returnAddress,
      ...(input.reconnects === null ? {} : { reconnects: input.reconnects }),
    },
  });
  return viaParser(answer, parseStartToolConnectionResponse, STANDARD);
}

export async function finishToolConnection(
  api: Api,
  flow: string,
  finish: string,
): Promise<FinishToolConnectionResult> {
  const answer = await api.request("/api/connections/finish", {
    method: "POST",
    body: { flow, finish },
  });
  return viaParser(answer, parseFinishToolConnectionResponse, STANDARD);
}

export async function testToolConnection(
  api: Api,
  connectionId: string,
): Promise<TestToolConnectionResult> {
  const answer = await api.request(`/api/connections/${segment(connectionId)}/test`, {
    method: "POST",
  });
  return viaParser(answer, parseTestToolConnectionResponse, STANDARD);
}

export async function disconnectToolConnection(
  api: Api,
  connectionId: string,
): Promise<DisconnectToolConnectionResult> {
  const answer = await api.request(`/api/connections/${segment(connectionId)}`, {
    method: "DELETE",
  });
  return viaParser(answer, parseDisconnectToolConnectionResponse, STANDARD);
}
