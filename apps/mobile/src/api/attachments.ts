/**
 * Composer attachments from a file or a photo on the phone. The file is the
 * raw request body, read by React Native's `fetch` from its URI, with its
 * name percent-encoded in a header; the Worker decides its type from the
 * bytes, as it does for the browser (record 13).
 */
import {
  FILE_NAME_HEADER,
  parseUploaded,
  type UploadResult,
  uploadFailureText,
} from "@oncue/client";
import { segment } from "./read";
import type { Api, RawApi } from "./request";

/** Uploads the file at `uri` (a `file:` or photo library URI the platform hands back). */
export async function uploadAttachment(
  api: RawApi,
  file: { readonly uri: string; readonly name: string },
): Promise<UploadResult> {
  const answer = await api.requestRaw("/api/attachments", {
    method: "POST",
    headers: { [FILE_NAME_HEADER]: encodeURIComponent(file.name) },
    body: { uri: file.uri },
  });
  if (answer.kind === "signed_out") {
    return { kind: "failed", message: uploadFailureText(401, { error: "unauthenticated" }) };
  }
  if (answer.kind === "unreachable") {
    return { kind: "failed", message: uploadFailureText(0, null) };
  }
  const body: unknown = await answer.response.json().catch(() => null);
  const ref = answer.status === 201 ? parseUploaded(body) : null;
  return ref === null
    ? { kind: "failed", message: uploadFailureText(answer.status, body) }
    : { kind: "uploaded", ref };
}

/** Best effort: an upload nobody sends is swept after a day anyway. */
export async function discardAttachment(api: Api, attachmentId: string): Promise<void> {
  await api.request(`/api/attachments/${segment(attachmentId)}`, { method: "DELETE" });
}
