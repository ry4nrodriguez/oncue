/**
 * The browser's `fetch` calls for the session routes. Each answer is read by
 * the parser in `@oncue/client`.
 */
import {
  type ArchiveSessionResult,
  type BranchMode,
  type CreateSessionResult,
  type DeleteSessionResult,
  type KeepSandboxAliveResult,
  type ListSessionsResult,
  parseArchiveSessionResponse,
  parseCreateSessionResponse,
  parseDeleteSessionResponse,
  parseKeepSandboxAliveResponse,
  parseListSessionsResponse,
  parseQueueActionResponse,
  parseSessionCostResponse,
  parseSideAskResponse,
  parseSideDetailResponse,
  parseSideDoneResponse,
  parseSideListResponse,
  parseStopSandboxResponse,
  type QueueActionResult,
  queueActionPath,
  type SessionConnectionChoice,
  type SessionCostResult,
  type SideCallResult,
  type StopSandboxResult,
  sessionCostPath,
  sideAskPath,
  sideChatPath,
  sideChatsPath,
  sideStopPath,
} from "@oncue/client";
import type { SideChatTransport } from "@oncue/client/react";
import type { ArtifactRef, EffortLevel, QueueAction, SideQuestion } from "@oncue/protocol";

/**
 * `modelConnectionId` is only a reference: the Worker re-checks ownership and
 * status and builds the run's model record itself. Omitted with no active
 * connection, in which case a local Worker runs the fake driver and a hosted
 * one refuses with `model_connection_required`.
 */
export async function createSession(input: {
  commandId: string;
  text: string;
  modelConnectionId?: string | undefined;
  /** A catalog id for the connection's provider; absent means its recommended model. */
  modelId?: string | undefined;
  /** The first run's effort; absent means the model's default, `null` a model with none. */
  effort?: EffortLevel | null | undefined;
  /** The harness the session runs; absent means the Worker's default. */
  runtime?: string | undefined;
  repositoryConnectionId?: string | undefined;
  /**
   * The branch the session works from: absent for the repository's default
   * branch. With `branchMode: "existing_branch"` the session pushes to it.
   */
  branch?: string | undefined;
  branchMode?: BranchMode | undefined;
  /** The first message's uploaded attachments; the Worker claims them for the new session. */
  attachments?: readonly ArtifactRef[] | undefined;
  /** Skip required checks on the first run. Sent only when true. */
  skipRequiredChecks?: boolean | undefined;
  /** "Allow for this session" chosen on Home (record 09). Sent only when set. */
  approvalMode?: "session" | undefined;
  /** The outside connections picked for the session (record 06). Sent only when some are. */
  connections?: readonly SessionConnectionChoice[] | undefined;
  /**
   * The disclosure card's answer: the commit it was read at and secret names,
   * never values. The Worker re-derives the launch and refuses a mismatch.
   * Omitted when the repository asks for nothing.
   */
  secrets?:
    | {
        readonly baseSha: string;
        readonly optional: readonly string[];
        readonly startWithoutMissing: boolean;
      }
    | undefined;
}): Promise<CreateSessionResult> {
  try {
    const response = await fetch("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        commandId: input.commandId,
        instruction: {
          messageId: input.commandId,
          text: input.text,
          attachments: [...(input.attachments ?? [])],
        },
        ...(input.modelConnectionId === undefined
          ? {}
          : { modelConnectionId: input.modelConnectionId }),
        ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
        ...(input.repositoryConnectionId === undefined
          ? {}
          : { repositoryConnectionId: input.repositoryConnectionId }),
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(input.branchMode === undefined ? {} : { branchMode: input.branchMode }),
        ...(input.skipRequiredChecks === true ? { skipRequiredChecks: true } : {}),
        ...(input.approvalMode === undefined ? {} : { approvalMode: input.approvalMode }),
        ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
        ...(input.connections === undefined || input.connections.length === 0
          ? {}
          : { connections: input.connections }),
      }),
    });
    const body: unknown = await response.json().catch(() => null);
    return parseCreateSessionResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

export async function listSessions(): Promise<ListSessionsResult> {
  try {
    const response = await fetch("/api/sessions");
    const body: unknown = await response.json().catch(() => null);
    return parseListSessionsResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

export async function stopSandbox(sessionId: string): Promise<StopSandboxResult> {
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/sandbox/stop`, {
      method: "POST",
    });
    const body: unknown = await response.json().catch(() => null);
    return parseStopSandboxResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

export async function deleteSession(sessionId: string): Promise<DeleteSessionResult> {
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
    return parseDeleteSessionResponse(response.status);
  } catch {
    return { kind: "unreachable" };
  }
}

async function postArchive(url: string, body: unknown): Promise<ArchiveSessionResult> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed: unknown = await response.json().catch(() => null);
    return parseArchiveSessionResponse(response.status, parsed);
  } catch {
    return { kind: "unreachable" };
  }
}

/** Archives the session; `cancelOpenRun` is the user's confirmation that its open run may end. */
export function archiveSession(
  sessionId: string,
  cancelOpenRun: boolean,
): Promise<ArchiveSessionResult> {
  return postArchive(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, { cancelOpenRun });
}

export function unarchiveSession(sessionId: string): Promise<ArchiveSessionResult> {
  return postArchive(`/api/sessions/${encodeURIComponent(sessionId)}/unarchive`, {});
}

/** Holds the running sandbox open for another hour of the user's own compute. */
export async function keepSandboxAlive(sessionId: string): Promise<KeepSandboxAliveResult> {
  try {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/sandbox/keep-alive`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    const body: unknown = await response.json().catch(() => null);
    return parseKeepSandboxAliveResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

/**
 * The owner's action on a message waiting for the next run: an edit carries
 * the new words; remove and send now carry nothing. Never throws.
 */
export async function queueAction(
  sessionId: string,
  messageId: string,
  action: QueueAction,
  text?: string,
): Promise<QueueActionResult> {
  try {
    const response = await fetch(queueActionPath(sessionId, messageId, action), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: action === "edit" ? JSON.stringify({ text }) : "{}",
    });
    const body: unknown = await response.json().catch(() => null);
    return parseQueueActionResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

export type FetchArtifactResult =
  | { readonly kind: "fetched"; readonly blob: Blob }
  | { readonly kind: "unavailable" };

/** `GET /api/sessions/:id/artifacts/:artifactId`. Anything but a 200 is "unavailable". Never throws. */
export async function fetchArtifact(
  sessionId: string,
  artifactId: string,
): Promise<FetchArtifactResult> {
  try {
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`,
    );
    if (response.status !== 200) {
      return { kind: "unavailable" };
    }
    return { kind: "fetched", blob: await response.blob() };
  } catch {
    return { kind: "unavailable" };
  }
}

/**
 * A file at the session's base commit (`GET /api/sessions/:id/files?path=`,
 * record 13). The Worker reads it from GitHub and decides its kind.
 */
export type SessionFileResult =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly blob: Blob }
  | { readonly kind: "binary" }
  | { readonly kind: "too_large"; readonly size: number | null }
  | { readonly kind: "not_found" }
  | { readonly kind: "not_a_file" }
  | { readonly kind: "reconnect_github" }
  | { readonly kind: "unavailable" };

/** Where a file at the base commit is read, or downloaded whole. */
export function sessionFileUrl(sessionId: string, path: string, download = false): string {
  const query = new URLSearchParams({ path });
  if (download) {
    query.set("download", "1");
  }
  return `/api/sessions/${encodeURIComponent(sessionId)}/files?${query.toString()}`;
}

/** Never throws: a dropped connection, or an answer it does not know, is `unavailable`. */
export async function fetchSessionFile(
  sessionId: string,
  path: string,
): Promise<SessionFileResult> {
  try {
    const response = await fetch(sessionFileUrl(sessionId, path));
    if (response.status === 200) {
      const kind = response.headers.get("x-oncue-file-kind");
      if (kind === "text") {
        return { kind: "text", text: await response.text() };
      }
      if (kind === "image") {
        return { kind: "image", blob: await response.blob() };
      }
      return { kind: "binary" };
    }
    const body = (await response.json().catch(() => null)) as {
      readonly error?: unknown;
      readonly size?: unknown;
    } | null;
    if (response.status === 413) {
      return { kind: "too_large", size: typeof body?.size === "number" ? body.size : null };
    }
    if (response.status === 404 && body?.error === "not_found") {
      return { kind: "not_found" };
    }
    if (response.status === 422) {
      return { kind: "not_a_file" };
    }
    if (body?.error === "github_reverification_required") {
      return { kind: "reconnect_github" };
    }
    return { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

/**
 * The session's stored cost (record 06, "Cost"). Never throws: a dropped
 * connection, or a Worker without the route, is `unreachable`, which leaves
 * the meter's own estimate standing.
 */
export async function fetchSessionCost(sessionId: string): Promise<SessionCostResult> {
  try {
    const response = await fetch(sessionCostPath(sessionId));
    const body: unknown = await response.json().catch(() => null);
    return parseSessionCostResponse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

/** One side-chat call; never throws, and anything that is not an answer is "unreachable". */
async function sideCall<T>(
  path: string,
  init: RequestInit,
  parse: (status: number, body: unknown) => SideCallResult<T>,
): Promise<SideCallResult<T>> {
  try {
    const response = await fetch(path, init);
    const body: unknown = await response.json().catch(() => null);
    return parse(response.status, body);
  } catch {
    return { kind: "unreachable" };
  }
}

const JSON_POST = { method: "POST", headers: { "content-type": "application/json" } } as const;

/** A session's side chats over this page's origin (record 13, "Side chat"). */
export function sideChatTransport(sessionId: string): SideChatTransport {
  return {
    list: () => sideCall(sideChatsPath(sessionId), {}, parseSideListResponse),
    read: (chatId) => sideCall(sideChatPath(sessionId, chatId), {}, parseSideDetailResponse),
    ask: (chatId: number | null, question: SideQuestion) =>
      sideCall(
        sideAskPath(sessionId, chatId),
        { ...JSON_POST, body: JSON.stringify(question) },
        parseSideAskResponse,
      ),
    stop: (chatId) =>
      sideCall(
        sideStopPath(sessionId, chatId),
        { ...JSON_POST, body: "{}" },
        parseSideDoneResponse,
      ),
    remove: (chatId) =>
      sideCall(sideChatPath(sessionId, chatId), { method: "DELETE" }, parseSideDoneResponse),
  };
}
