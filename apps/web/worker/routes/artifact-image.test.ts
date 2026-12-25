// The inline picture route through the real Worker handlers and the real
// session object: only the owner, only a screenshot, only JPEG bytes.

import { env } from "cloudflare:test";
import { BROWSER_LIMITS } from "@oncue/protocol";
import { describe, expect, it, vi } from "vitest";
import { handleUploadArtifact } from "../artifacts/upload";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveWorkspaceId } from "../auth/register";
import { createClerkDouble } from "../test/clerk-double";
import {
  readyBridge,
  registerSessionWorlds,
  sessionOnRealDriver,
  waitFor,
} from "../test/session-world";
import { handleArtifactImage, matchArtifactImagePath, servableAsImage } from "./artifact-image";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const ORIGIN = "https://oncue.example";
const bucket = env.ARTIFACTS as R2Bucket;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const NOT_JPEG = new TextEncoder().encode("<svg onload=alert(1)>");

function envWith(overrides: Record<string, unknown>): Env {
  return { ...env, ...overrides } as unknown as Env;
}

function imageUrl(sessionId: string, artifactId: string): string {
  return `${ORIGIN}/api/sessions/${sessionId}/artifacts/${artifactId}/image`;
}

/** Hex of the bytes' SHA-256, which the upload must carry. */
async function digestOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A session owned by `subject` whose bridge uploaded one artifact of the given shape. */
async function withArtifact(
  subject: string,
  sessionId: string,
  shape: { kind: "screenshot" | "file"; contentType: string; bytes: Uint8Array },
) {
  const workspaceId = await deriveWorkspaceId(subject);
  const world = await sessionOnRealDriver(sessionId, { workspaceId });
  const bridge = await readyBridge(world);
  bridge.send(
    bridge.event("artifact.uploading", {
      runId: "run_1",
      payload: {
        artifactId: "shot_1",
        kind: shape.kind,
        contentType: shape.contentType,
        declaredBytes: shape.bytes.length,
        producer: "screenshot",
      },
    }),
  );
  await waitFor(() => bridge.grants("upload").length >= 1, "the upload grant");
  const grant = bridge.grants("upload")[0] as { token: string };
  const uploaded = await handleUploadArtifact(
    new Request(`${ORIGIN}/api/sessions/${sessionId}/artifacts/shot_1`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${grant.token}`,
        "x-oncue-sha256": await digestOf(shape.bytes),
        "content-length": String(shape.bytes.length),
      },
      body: shape.bytes,
    }),
    env,
    { sessionId, artifactId: "shot_1", restore: false },
  );
  expect(uploaded.status).toBe(201);
  const double = await createClerkDouble();
  const ownerEnv = envWith({ CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: subject });
  const view = async (as: string, overrides: Record<string, unknown> = {}, id = "shot_1") =>
    handleArtifactImage(
      await double.requestAs(as, imageUrl(sessionId, id)),
      envWith({ ...ownerEnv, ...overrides }),
      { sessionId, artifactId: id },
      createAllowlistCache(),
    );
  const key = `workspaces/${workspaceId}/sessions/${sessionId}/runs/run_1/shot_1`;
  return { view, ownerEnv, key };
}

describe("GET /api/sessions/:id/artifacts/:artifactId/image", () => {
  it("matches only the image path, and leaves the download and restore paths alone", () => {
    expect(matchArtifactImagePath("/api/sessions/sess_1/artifacts/shot_1/image")).toEqual({
      sessionId: "sess_1",
      artifactId: "shot_1",
    });
    expect(matchArtifactImagePath("/api/sessions/sess_1/artifacts/shot_1")).toBeNull();
    expect(matchArtifactImagePath("/api/sessions/sess_1/artifacts/shot_1/restore")).toBeNull();
    expect(matchArtifactImagePath("/api/sessions/sess_1/artifacts/a/b/image")).toBeNull();
  });

  it("shows the owner's screenshot inline as a JPEG that cannot run or be embedded elsewhere", async () => {
    const subject = "image_owner";
    const { view } = await withArtifact(subject, "sess_image_ok", {
      kind: "screenshot",
      contentType: "image/jpeg",
      bytes: JPEG,
    });
    const response = await view(subject);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/jpeg",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "private, max-age=3600",
      "content-length": String(JPEG.length),
      "content-disposition": 'inline; filename="screenshot-shot_1.jpg"',
    });
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(JPEG);
  });

  it("refuses anyone but the owner, before reading anything", async () => {
    const subject = "image_owner_2";
    const { view, ownerEnv } = await withArtifact(subject, "sess_image_who", {
      kind: "screenshot",
      contentType: "image/jpeg",
      bytes: JPEG,
    });
    const unauthenticated = await handleArtifactImage(
      new Request(imageUrl("sess_image_who", "shot_1")),
      ownerEnv,
      { sessionId: "sess_image_who", artifactId: "shot_1" },
      createAllowlistCache(),
    );
    expect(unauthenticated.status).toBe(401);
    const stranger = await view("image_stranger", { ONCUE_USER_ALLOWLIST: "image_stranger" });
    expect(stranger.status).toBe(403);
  });

  it("will not draw an artifact of another kind, even a JPEG", async () => {
    const subject = "image_owner_kind";
    const { view } = await withArtifact(subject, "sess_image_kind", {
      kind: "file",
      contentType: "image/jpeg",
      bytes: JPEG,
    });
    const response = await view(subject);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "artifact_unavailable" });
  });

  it("will not draw a screenshot declared as another type", async () => {
    const subject = "image_owner_type";
    const { view } = await withArtifact(subject, "sess_image_type", {
      kind: "screenshot",
      contentType: "image/svg+xml",
      bytes: JPEG,
    });
    expect((await view(subject)).status).toBe(404);
  });

  it("will not draw a screenshot whose bytes are not a JPEG", async () => {
    const subject = "image_owner_magic";
    const { view } = await withArtifact(subject, "sess_image_magic", {
      kind: "screenshot",
      contentType: "image/jpeg",
      bytes: NOT_JPEG,
    });
    const response = await view(subject);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("svg");
  });

  it("answers 404 for an artifact never created or whose object is gone, and 503 without storage", async () => {
    const subject = "image_owner_gone";
    const { view, key } = await withArtifact(subject, "sess_image_gone", {
      kind: "screenshot",
      contentType: "image/jpeg",
      bytes: JPEG,
    });
    expect((await view(subject, {}, "shot_none")).status).toBe(404);
    expect((await view(subject, { ARTIFACTS: undefined })).status).toBe(503);
    await bucket.delete(key);
    expect((await view(subject)).status).toBe(404);
  });

  it("is reached through the Worker's own routing", async () => {
    const subject = "image_owner_routed";
    await withArtifact(subject, "sess_image_routed", {
      kind: "screenshot",
      contentType: "image/jpeg",
      bytes: JPEG,
    });
    const { default: worker } = await import("../index");
    const response = await worker.fetch(
      new Request(imageUrl("sess_image_routed", "shot_1")),
      env,
      {} as ExecutionContext,
    );
    // No session cookie: the route answered, and refused, rather than a 404 from no route.
    expect(response.status).toBe(401);
  });
});

describe("servableAsImage", () => {
  const found = {
    kind: "found" as const,
    objectKey: "k",
    contentType: "image/jpeg",
    artifactKind: "screenshot" as const,
    byteSize: 10,
  };

  it("accepts a JPEG screenshot within the picture bound and nothing else", () => {
    expect(servableAsImage(found)).toBe(true);
    expect(servableAsImage({ ...found, byteSize: BROWSER_LIMITS.pictureMaxBytes })).toBe(true);
    expect(servableAsImage({ ...found, byteSize: BROWSER_LIMITS.pictureMaxBytes + 1 })).toBe(false);
    expect(servableAsImage({ ...found, byteSize: 0 })).toBe(false);
    expect(servableAsImage({ ...found, artifactKind: "log" })).toBe(false);
    expect(servableAsImage({ ...found, contentType: "image/png" })).toBe(false);
    expect(servableAsImage({ kind: "not_found" })).toBe(false);
  });
});
