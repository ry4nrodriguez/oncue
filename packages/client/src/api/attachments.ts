/**
 * Reading the answers to composer attachment uploads. The
 * app sends the file as the raw body with its name percent-encoded in
 * `FILE_NAME_HEADER`; the Worker decides its type from the bytes.
 */

import { type ArtifactRef, ATTACHMENT_REFUSAL_TEXT } from "@oncue/protocol";

/** The Worker's header for the file's name (`FILE_NAME_HEADER` in worker/attachments/routes.ts). */
export const FILE_NAME_HEADER = "x-oncue-file-name";

export type UploadResult =
  | { readonly kind: "uploaded"; readonly ref: ArtifactRef }
  | { readonly kind: "failed"; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const FAILURE_TEXT: Readonly<Record<string, string>> = {
  ...ATTACHMENT_REFUSAL_TEXT,
  too_many_pending: "Too many files are waiting to be sent. Send or remove some first.",
  unauthenticated: "Your sign-in has expired. Sign in again to attach files.",
  attachment_storage_unavailable: "File storage is not available right now.",
};

/** A refusal in words a person can act on. Pure. */
export function uploadFailureText(status: number, body: unknown): string {
  const error = isRecord(body) && typeof body.error === "string" ? body.error : null;
  if (error !== null && FAILURE_TEXT[error] !== undefined) {
    return FAILURE_TEXT[error] as string;
  }
  return status === 0 ? "The upload did not reach OnCue." : "The file could not be attached.";
}

/** The Worker's 201 body, checked. Pure. */
export function parseUploaded(body: unknown): ArtifactRef | null {
  const attachment = isRecord(body) ? body.attachment : null;
  if (
    !isRecord(attachment) ||
    typeof attachment.artifactId !== "string" ||
    attachment.kind !== "file" ||
    typeof attachment.contentType !== "string" ||
    typeof attachment.byteSize !== "number" ||
    typeof attachment.label !== "string"
  ) {
    return null;
  }
  return attachment as unknown as ArtifactRef;
}

/** Where a sent attachment is shown from: inline for an image, a download for anything else. */
export function attachmentUrl(sessionId: string, attachmentId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`;
}
