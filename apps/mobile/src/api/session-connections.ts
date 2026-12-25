/**
 * A session's and a repository's choice of outside connections, from the
 * phone: the same routes the web calls, read by the same parser. A PUT sends
 * the whole list, and the Worker's answer is what is in force.
 */
import {
  type ConnectionChoicesResult,
  parseConnectionChoicesResponse,
  type SessionConnectionChoice,
} from "@oncue/client";
import { STANDARD, segment, viaParser } from "./read";
import type { Api } from "./request";

const sessionPath = (sessionId: string) => `/api/sessions/${segment(sessionId)}/connections`;
const repositoryPath = (repositoryConnectionId: string) =>
  `/api/repositories/${segment(repositoryConnectionId)}/connection-defaults`;

async function read(api: Api, path: string): Promise<ConnectionChoicesResult> {
  return viaParser(await api.request(path), parseConnectionChoicesResponse, STANDARD);
}

async function write(
  api: Api,
  path: string,
  choices: readonly SessionConnectionChoice[],
): Promise<ConnectionChoicesResult> {
  const answer = await api.request(path, {
    method: "PUT",
    body: { connections: choices.map(({ connectionId, access }) => ({ connectionId, access })) },
  });
  return viaParser(answer, parseConnectionChoicesResponse, STANDARD);
}

export function readSessionConnections(
  api: Api,
  sessionId: string,
): Promise<ConnectionChoicesResult> {
  return read(api, sessionPath(sessionId));
}

/** Replaces the session's choice; an empty list turns every connection off. */
export function setSessionConnections(
  api: Api,
  sessionId: string,
  choices: readonly SessionConnectionChoice[],
): Promise<ConnectionChoicesResult> {
  return write(api, sessionPath(sessionId), choices);
}

export function readRepositoryConnectionDefaults(
  api: Api,
  repositoryConnectionId: string,
): Promise<ConnectionChoicesResult> {
  return read(api, repositoryPath(repositoryConnectionId));
}

/** Replaces what a new session on this repository starts with picked. */
export function setRepositoryConnectionDefaults(
  api: Api,
  repositoryConnectionId: string,
  choices: readonly SessionConnectionChoice[],
): Promise<ConnectionChoicesResult> {
  return write(api, repositoryPath(repositoryConnectionId), choices);
}
