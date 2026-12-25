/**
 * The client's copy of a session's and a repository's choice of outside
 * connections (`/api/sessions/:id/connections`,
 * `/api/repositories/:id/connection-defaults`), shared by the browser and the
 * phone. A connection is off in a session until picked; a repository's
 * default only preselects the composer.
 *
 * An entry this build cannot read (an access level added later) is left out
 * rather than failing the answer, so an older app keeps working against a
 * newer Worker. The Worker checks every id it is sent, so nothing here is a
 * permission.
 */

import { CONNECTION_LIMITS, type SessionConnectionChoice } from "@oncue/protocol";
import type { ToolConnectionProvider, ToolConnectionRow } from "./tool-connections";

export type { SessionConnectionChoice };

export type ConnectionChoicesResult =
  | { readonly kind: "read"; readonly connections: readonly SessionConnectionChoice[] }
  /** The Worker would not take the choice: a connection was removed or turned off since the list was read. */
  | { readonly kind: "refused" }
  | { readonly kind: "not_found" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseChoice(raw: unknown): SessionConnectionChoice | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { connectionId, access } = raw;
  return typeof connectionId === "string" &&
    connectionId.length > 0 &&
    (access === "read" || access === "read_write")
    ? { connectionId, access }
    : null;
}

/** Pure. Never throws. */
export function parseConnectionChoicesResponse(
  status: number,
  body: unknown,
): ConnectionChoicesResult {
  if (status === 200) {
    const list = isRecord(body) ? body.connections : undefined;
    if (!Array.isArray(list)) {
      return { kind: "unreachable" };
    }
    const seen = new Set<string>();
    const connections: SessionConnectionChoice[] = [];
    for (const raw of list) {
      const choice = parseChoice(raw);
      if (choice !== null && !seen.has(choice.connectionId)) {
        seen.add(choice.connectionId);
        connections.push(choice);
      }
    }
    return { kind: "read", connections };
  }
  if (status === 400) {
    return { kind: "refused" };
  }
  if (status === 404) {
    return { kind: "not_found" };
  }
  return status === 401 || status === 403 ? { kind: "denied" } : { kind: "unreachable" };
}

/** The connections a person may pick: connected here and not turned off. */
export function pickableConnections(
  rows: readonly ToolConnectionRow[],
): readonly ToolConnectionRow[] {
  return rows.filter((row) => row.available);
}

/** Turns one connection on (read only) or off, keeping the rest and the limit. */
export function toggleChoice(
  choices: readonly SessionConnectionChoice[],
  connectionId: string,
  on: boolean,
): readonly SessionConnectionChoice[] {
  const rest = choices.filter((choice) => choice.connectionId !== connectionId);
  if (!on) {
    return rest;
  }
  return rest.length >= CONNECTION_LIMITS.maxChosen
    ? choices
    : [...rest, { connectionId, access: "read" }];
}

/** Only the choices that name a connection still listed, so a removed one is not sent back. */
export function choicesStillListed(
  choices: readonly SessionConnectionChoice[],
  rows: readonly ToolConnectionRow[],
): readonly SessionConnectionChoice[] {
  const listed = new Set(pickableConnections(rows).map((row) => row.connectionId));
  return choices.filter((choice) => listed.has(choice.connectionId));
}

/** A connection's name in a picker or chip: the provider, and the outside workspace when known. */
export function connectionLabel(
  row: ToolConnectionRow,
  providers: readonly ToolConnectionProvider[],
): string {
  const provider = providers.find((entry) => entry.id === row.provider)?.name ?? row.provider;
  return row.outsideWorkspaceName === null ? provider : `${provider} · ${row.outsideWorkspaceName}`;
}

/** The words both apps show around the choice. */
export const SESSION_CONNECTION_COPY = {
  menuLabel: "Connections",
  none: "No connections yet. Connect one in Settings, Connections.",
  readOnly: "Read only",
  needsReconnect: "Needs reconnecting in Settings",
  hint: "The agent can read what you turn on here, for this session only.",
  repositoryDefault: "Turn on for new sessions in this repository",
  refused: "That connection can't be used now. Reload and pick again.",
  unreachable: "OnCue couldn't be reached. Try again in a moment.",
  tooMany: `At most ${CONNECTION_LIMITS.maxChosen} connections in one session.`,
} as const;
