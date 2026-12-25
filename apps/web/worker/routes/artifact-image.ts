// A picture from the agent's browser, shown inline in the timeline. Only a
// `screenshot` artifact whose stored bytes start as a JPEG is served this way;
// every other artifact stays a download (`artifacts/upload.ts`). The bytes came
// from a sandbox, so they are served with `nosniff`, a sandboxing policy, and a
// same-origin resource policy, as an attachment's picture is.

import { BROWSER_LIMITS, isJpeg, SCREENSHOT_CONTENT_TYPE } from "@oncue/protocol";
import type { AllowlistCache } from "../auth/allowlist";
import { AUTHORIZE_DENIAL_HTTP_STATUS, authorizeSessionRequest } from "../auth/authorize";
import type { ArtifactReadResult } from "../session/session-object";

const IMAGE_PATH = /^\/api\/sessions\/([^/]+)\/artifacts\/([^/]+)\/image$/;

export interface ArtifactImagePath {
  readonly sessionId: string;
  readonly artifactId: string;
}

export function matchArtifactImagePath(pathname: string): ArtifactImagePath | null {
  const match = IMAGE_PATH.exec(pathname);
  return match === null ? null : { sessionId: match[1] as string, artifactId: match[2] as string };
}

const IMAGE_HEADERS = {
  "content-type": SCREENSHOT_CONTENT_TYPE,
  "x-content-type-options": "nosniff",
  "content-security-policy": "sandbox; default-src 'none'",
  "cross-origin-resource-policy": "same-origin",
  // Immutable bytes behind an owner check, so a thumbnail need not refetch.
  "cache-control": "private, max-age=3600",
} as const;

function unavailable(): Response {
  return Response.json({ error: "artifact_unavailable" }, { status: 404 });
}

/** Whether an artifact may be drawn as a picture, judged on what the session object recorded. */
export function servableAsImage(found: ArtifactReadResult): boolean {
  return (
    found.kind === "found" &&
    found.artifactKind === "screenshot" &&
    found.contentType === SCREENSHOT_CONTENT_TYPE &&
    found.byteSize > 0 &&
    found.byteSize <= BROWSER_LIMITS.pictureMaxBytes
  );
}

export async function handleArtifactImage(
  request: Request,
  env: Env,
  path: ArtifactImagePath,
  allowlistCache: AllowlistCache,
): Promise<Response> {
  const outcome = await authorizeSessionRequest(env, request, path.sessionId, allowlistCache);
  if (outcome.kind === "denied") {
    return Response.json(
      { error: outcome.reason },
      { status: AUTHORIZE_DENIAL_HTTP_STATUS[outcome.reason] },
    );
  }
  const bucket = env.ARTIFACTS;
  if (bucket === undefined) {
    return Response.json({ error: "artifact_storage_unavailable" }, { status: 503 });
  }
  const stub = env.SESSION.get(env.SESSION.idFromName(path.sessionId));
  const answer = await stub.fetch("https://session/internal/artifacts/read", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ artifactId: path.artifactId }),
  });
  const found = (await answer.json()) as ArtifactReadResult;
  if (found.kind !== "found" || !servableAsImage(found)) {
    return unavailable();
  }
  const object = await bucket.get(found.objectKey);
  if (object === null) {
    return unavailable();
  }
  // Read whole: a picture is at most a megabyte, and the bytes are checked
  // before any of them is sent.
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (!isJpeg(bytes)) {
    return unavailable();
  }
  return new Response(bytes, {
    headers: {
      ...IMAGE_HEADERS,
      "content-length": String(bytes.byteLength),
      "content-disposition": `inline; filename="screenshot-${path.artifactId}.jpg"`,
    },
  });
}
