/**
 * The browser's side of composer attachments. Uploads use
 * `XMLHttpRequest` rather than `fetch` because it reports upload progress. The
 * file is the raw body with its name percent-encoded in a header; the Worker
 * decides its type from the bytes.
 */

import {
  FILE_NAME_HEADER,
  parseUploaded,
  type UploadResult,
  uploadFailureText,
} from "@oncue/client";

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export interface UploadRequest {
  readonly file: Blob;
  readonly name: string;
  /** From 0 to 1, as the bytes leave the browser. */
  readonly onProgress: (fraction: number) => void;
  readonly signal?: AbortSignal;
}

export type Uploader = (request: UploadRequest) => Promise<UploadResult>;
export type Discarder = (attachmentId: string) => Promise<void>;

export const uploadAttachment: Uploader = (request) =>
  new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/attachments");
    xhr.setRequestHeader(FILE_NAME_HEADER, encodeURIComponent(request.name));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        request.onProgress(Math.min(1, event.loaded / event.total));
      }
    };
    xhr.onload = () => {
      const body = parseJson(xhr.responseText);
      const ref = xhr.status === 201 ? parseUploaded(body) : null;
      resolve(
        ref === null
          ? { kind: "failed", message: uploadFailureText(xhr.status, body) }
          : { kind: "uploaded", ref },
      );
    };
    xhr.onerror = () => resolve({ kind: "failed", message: uploadFailureText(0, null) });
    xhr.onabort = () => resolve({ kind: "failed", message: "The upload was stopped." });
    request.signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(request.file);
  });

/** Best effort: an upload nobody sends is swept after a day anyway. */
export const discardAttachment: Discarder = async (attachmentId) => {
  try {
    await fetch(`/api/attachments/${encodeURIComponent(attachmentId)}`, { method: "DELETE" });
  } catch {
    // The sweep removes it.
  }
};
