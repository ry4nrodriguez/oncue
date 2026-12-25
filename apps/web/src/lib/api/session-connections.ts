/**
 * The browser's calls for a session's and a repository's choice of outside
 * connections (record 06). Each answer is read by the parser in `@oncue/client`.
 */

import {
  type ConnectionChoicesResult,
  parseConnectionChoicesResponse,
  type SessionConnectionChoice,
} from "@oncue/client";

async function call(path: string, choices?: readonly SessionConnectionChoice[]) {
  try {
    const response = await fetch(
      path,
      choices === undefined
        ? {}
        : {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ connections: choices }),
          },
    );
    const body: unknown = await response.json().catch(() => null);
    return parseConnectionChoicesResponse(response.status, body);
  } catch {
    return { kind: "unreachable" } as const;
  }
}

const sessionPath = (sessionId: string) =>
  `/api/sessions/${encodeURIComponent(sessionId)}/connections`;
const repositoryPath = (repositoryConnectionId: string) =>
  `/api/repositories/${encodeURIComponent(repositoryConnectionId)}/connection-defaults`;

export function readSessionConnections(sessionId: string): Promise<ConnectionChoicesResult> {
  return call(sessionPath(sessionId));
}

export function setSessionConnections(
  sessionId: string,
  choices: readonly SessionConnectionChoice[],
): Promise<ConnectionChoicesResult> {
  return call(sessionPath(sessionId), choices);
}

export function readRepositoryConnectionDefaults(
  repositoryConnectionId: string,
): Promise<ConnectionChoicesResult> {
  return call(repositoryPath(repositoryConnectionId));
}

export function setRepositoryConnectionDefaults(
  repositoryConnectionId: string,
  choices: readonly SessionConnectionChoice[],
): Promise<ConnectionChoicesResult> {
  return call(repositoryPath(repositoryConnectionId), choices);
}
