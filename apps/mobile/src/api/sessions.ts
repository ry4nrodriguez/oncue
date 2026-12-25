/**
 * The session routes the phone calls besides the list (`routes.ts`): start,
 * stop, keep running, archive, delete, the preview ticket, and the reads the
 * Changes screen needs. Each answer is read by the client package's parser,
 * as the web app's `lib/api/sessions.ts` reads it, and each id is one encoded
 * path segment.
 */
import {
  type ArchiveSessionResult,
  artifactImagePath,
  type BranchMode,
  type CreateSessionResult,
  type DeleteSessionResult,
  FILE_KIND_HEADER,
  type KeepSandboxAliveResult,
  type PreviewMode,
  type PreviewTicketResult,
  parseArchiveSessionResponse,
  parseCreateSessionResponse,
  parseDeleteSessionResponse,
  parseKeepSandboxAliveResponse,
  parsePreviewTicketResponse,
  parseQueueActionResponse,
  parseSessionCostResponse,
  parseSessionFileRefusal,
  parseSideAskResponse,
  parseSideDetailResponse,
  parseSideDoneResponse,
  parseSideListResponse,
  parseStopSandboxResponse,
  type QueueActionResult,
  queueActionPath,
  type SessionConnectionChoice,
  type SessionCostResult,
  type SessionFileRefusal,
  type StopSandboxResult,
  sessionFileKind,
  sessionFilePath,
  sideAskPath,
  sideChatPath,
  sideChatsPath,
  sideStopPath,
} from "@oncue/client";
import type { SideChatTransport } from "@oncue/client/react";
import {
  type ArtifactRef,
  type EffortLevel,
  type QueueAction,
  SCREENSHOT_CONTENT_TYPE,
} from "@oncue/protocol";
import { bytesToBase64 } from "./base64";
import { STANDARD, segment, viaParser } from "./read";
import type { Api, ApiAnswer, RawApi } from "./request";

/** What a new session starts from, as the web's Home sends it. */
export type CreateSessionInput = {
  /** The idempotency id, reused on a retry the person taps until the session exists. */
  readonly commandId: string;
  readonly text: string;
  readonly modelConnectionId?: string;
  /** A catalog id for the connection's provider; absent means its recommended model. */
  readonly modelId?: string;
  /** Absent means the model's default; `null` is a model with none. */
  readonly effort?: EffortLevel | null;
  /** The harness; absent means the Worker's default. */
  readonly runtime?: string;
  readonly repositoryConnectionId?: string;
  /** Absent for the repository's default branch. */
  readonly branch?: string;
  readonly branchMode?: BranchMode;
  readonly attachments?: readonly ArtifactRef[];
  /** "Allow for this session" (record 09). */
  readonly approvalMode?: "session";
  /** The outside connections the session may use; left out of the body when empty. */
  readonly connections?: readonly SessionConnectionChoice[];
  /** The disclosure card's answer: names and the commit read at, never values. */
  readonly secrets?: {
    readonly baseSha: string;
    readonly optional: readonly string[];
    readonly startWithoutMissing: boolean;
  };
};

/** `POST /api/sessions`. A field left out is left out of the body, as the web sends it. */
export async function createSession(
  api: Api,
  input: CreateSessionInput,
): Promise<CreateSessionResult> {
  const answer = await api.request("/api/sessions", {
    method: "POST",
    body: {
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
      ...(input.approvalMode === undefined ? {} : { approvalMode: input.approvalMode }),
      ...(input.connections === undefined || input.connections.length === 0
        ? {}
        : {
            connections: input.connections.map(({ connectionId, access }) => ({
              connectionId,
              access,
            })),
          }),
      ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
    },
  });
  if (connectionsRefused(answer)) {
    return { kind: "invalid", error: CONNECTIONS_REFUSED };
  }
  return viaParser(answer, parseCreateSessionResponse, STANDARD);
}

/**
 * The error a start carries when the Worker would not take its connections:
 * one was removed or turned off since the list was read. The shared parser
 * folds every bad field into one answer, so the phone names this one itself.
 */
export const CONNECTIONS_REFUSED = "connections";

function connectionsRefused(answer: ApiAnswer): boolean {
  if (answer.kind !== "answered" || answer.status !== 400) {
    return false;
  }
  const body = answer.body;
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { error?: unknown }).error === "invalid_request" &&
    (body as { reason?: unknown }).reason === "connections"
  );
}

function sessionPath(sessionId: string, rest = ""): string {
  return `/api/sessions/${segment(sessionId)}${rest}`;
}

export async function stopSandbox(api: Api, sessionId: string): Promise<StopSandboxResult> {
  const answer = await api.request(sessionPath(sessionId, "/sandbox/stop"), { method: "POST" });
  return viaParser(answer, parseStopSandboxResponse, STANDARD);
}

/** Keeps the running sandbox open for another hour of the person's own compute. */
export async function keepSandboxAlive(
  api: Api,
  sessionId: string,
): Promise<KeepSandboxAliveResult> {
  const answer = await api.request(sessionPath(sessionId, "/sandbox/keep-alive"), {
    method: "POST",
    body: {},
  });
  return viaParser(answer, parseKeepSandboxAliveResponse, STANDARD);
}

/**
 * Archives the session. With a run open the Worker answers `run_open` and
 * changes nothing; `cancelOpenRun` is the person's confirmation that the run
 * may end, asked for only after that answer.
 */
export async function archiveSession(
  api: Api,
  sessionId: string,
  cancelOpenRun: boolean,
): Promise<ArchiveSessionResult> {
  const answer = await api.request(sessionPath(sessionId, "/archive"), {
    method: "POST",
    body: { cancelOpenRun },
  });
  return viaParser(answer, parseArchiveSessionResponse, STANDARD);
}

export async function unarchiveSession(api: Api, sessionId: string): Promise<ArchiveSessionResult> {
  const answer = await api.request(sessionPath(sessionId, "/unarchive"), {
    method: "POST",
    body: {},
  });
  return viaParser(answer, parseArchiveSessionResponse, STANDARD);
}

/** Deletes the session and everything it holds; the Worker finishes the job after answering. */
export async function deleteSession(api: Api, sessionId: string): Promise<DeleteSessionResult> {
  const answer = await api.request(sessionPath(sessionId), { method: "DELETE" });
  return viaParser(answer, (status) => parseDeleteSessionResponse(status), STANDARD);
}

/**
 * A single-use link to the session's running app (record 09). The phone opens
 * it in an in-app browser at once and keeps it nowhere: it works once, for a
 * minute, on the preview origin, which never sees the app's token.
 */
export async function requestPreviewTicket(
  api: Api,
  sessionId: string,
  mode: PreviewMode,
  path: string,
): Promise<PreviewTicketResult> {
  const answer = await api.request(sessionPath(sessionId, "/preview/ticket"), {
    method: "POST",
    body: { mode, path },
  });
  return viaParser(answer, parsePreviewTicketResponse, STANDARD);
}

export type SessionFileResult =
  | { readonly kind: "text"; readonly text: string }
  /** A `data:` URI an image view can show, so the bytes never need the token again. */
  | { readonly kind: "image"; readonly dataUri: string }
  | { readonly kind: "binary" }
  | SessionFileRefusal
  | { readonly kind: "unreachable" };

/** A file at the session's base commit (record 13), which the Worker reads from GitHub. */
export async function readSessionFile(
  api: RawApi,
  sessionId: string,
  path: string,
): Promise<SessionFileResult> {
  const answer = await api.requestRaw(sessionFilePath(sessionId, path));
  if (answer.kind === "signed_out") {
    return { kind: "denied" };
  }
  if (answer.kind === "unreachable") {
    return { kind: "unreachable" };
  }
  const { status, response } = answer;
  try {
    if (status !== 200) {
      return parseSessionFileRefusal(status, await response.json().catch(() => null));
    }
    const kind = sessionFileKind(response.headers?.get(FILE_KIND_HEADER) ?? null);
    if (kind === "text" && response.text !== undefined) {
      return { kind: "text", text: await response.text() };
    }
    if (kind === "image" && response.arrayBuffer !== undefined) {
      const type = response.headers?.get("content-type") ?? "application/octet-stream";
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { kind: "image", dataUri: `data:${type};base64,${bytesToBase64(bytes)}` };
    }
    return { kind: "binary" };
  } catch {
    // The body broke off mid-read.
    return { kind: "unreachable" };
  }
}

export type ArtifactTextResult =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "denied" }
  | { readonly kind: "unavailable" };

/**
 * A text artifact the session stored, such as its diff or its tree listing
 * (`GET /api/sessions/:id/artifacts/:artifactId`). Anything but a 200 is
 * unavailable, as on the web.
 */
export async function readArtifactText(
  api: RawApi,
  sessionId: string,
  artifactId: string,
): Promise<ArtifactTextResult> {
  const answer = await api.requestRaw(sessionPath(sessionId, `/artifacts/${segment(artifactId)}`));
  if (answer.kind === "signed_out") {
    return { kind: "denied" };
  }
  if (answer.kind !== "answered" || answer.status !== 200 || answer.response.text === undefined) {
    return { kind: "unavailable" };
  }
  try {
    return { kind: "text", text: await answer.response.text() };
  } catch {
    return { kind: "unavailable" };
  }
}

/**
 * What the session's model calls cost as the broker priced each one (record
 * 06, "Cost"). A Worker without the route answers 404, which reads as
 * unreachable and leaves the meter's own estimate standing.
 */
export async function fetchSessionCost(api: Api, sessionId: string): Promise<SessionCostResult> {
  const answer = await api.request(sessionPath(sessionId, "/cost"), { method: "GET" });
  return viaParser(answer, parseSessionCostResponse, STANDARD);
}

/** The person's action on a message waiting for the next run; an edit carries the new words. */
export async function queueAction(
  api: Api,
  sessionId: string,
  messageId: string,
  action: QueueAction,
  text?: string,
): Promise<QueueActionResult> {
  const answer = await api.request(queueActionPath(sessionId, messageId, action), {
    method: "POST",
    body: action === "edit" ? { text } : {},
  });
  return viaParser(answer, parseQueueActionResponse, STANDARD);
}

/** A session's side chats (record 13, "Side chat"), read and asked as the web does. */
export function sideChatTransport(api: Api, sessionId: string): SideChatTransport {
  return {
    list: async () =>
      viaParser(await api.request(sideChatsPath(sessionId)), parseSideListResponse, STANDARD),
    read: async (chatId) =>
      viaParser(
        await api.request(sideChatPath(sessionId, chatId)),
        parseSideDetailResponse,
        STANDARD,
      ),
    ask: async (chatId, question) =>
      viaParser(
        await api.request(sideAskPath(sessionId, chatId), { method: "POST", body: question }),
        parseSideAskResponse,
        STANDARD,
      ),
    stop: async (chatId) =>
      viaParser(
        await api.request(sideStopPath(sessionId, chatId), { method: "POST", body: {} }),
        parseSideDoneResponse,
        STANDARD,
      ),
    remove: async (chatId) =>
      viaParser(
        await api.request(sideChatPath(sessionId, chatId), { method: "DELETE" }),
        parseSideDoneResponse,
        STANDARD,
      ),
  };
}

export type ArtifactImageResult =
  | { readonly kind: "image"; readonly dataUri: string }
  | { readonly kind: "denied" }
  | { readonly kind: "unavailable" };

/**
 * A picture from the agent's browser
 * (`GET /api/sessions/:id/artifacts/:artifactId/image`), read with the sign-in
 * header into a data URI, since an image view cannot send one. The type is
 * the one the route serves, never the answer's own header.
 */
export async function readArtifactImage(
  api: RawApi,
  sessionId: string,
  artifactId: string,
): Promise<ArtifactImageResult> {
  const answer = await api.requestRaw(artifactImagePath(sessionId, artifactId));
  if (answer.kind === "signed_out") {
    return { kind: "denied" };
  }
  if (
    answer.kind !== "answered" ||
    answer.status !== 200 ||
    answer.response.arrayBuffer === undefined
  ) {
    return { kind: "unavailable" };
  }
  try {
    const bytes = new Uint8Array(await answer.response.arrayBuffer());
    return bytes.byteLength === 0
      ? { kind: "unavailable" }
      : {
          kind: "image",
          dataUri: `data:${SCREENSHOT_CONTENT_TYPE};base64,${bytesToBase64(bytes)}`,
        };
  } catch {
    return { kind: "unavailable" };
  }
}
