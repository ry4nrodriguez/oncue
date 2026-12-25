/**
 * The new session's attachments until the start that carries them is
 * accepted: photos and files the platform's pickers hand back by URI, each
 * uploaded once as it is added (`uploadAttachment`). A size the picker
 * reports is checked against the protocol's limits only to save a wasted
 * upload; the Worker reads the bytes and decides. The start waits while any
 * upload is out or failed, as the web's composer does.
 */
import type { UploadResult } from "@oncue/client";
import {
  type ArtifactRef,
  ATTACHMENT_LIMITS,
  ATTACHMENT_REFUSAL_TEXT,
  cleanAttachmentName,
  limitFor,
} from "@oncue/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

/** A file a picker returned. `size` is in bytes, when the platform says. */
export type PickedFile = {
  readonly uri: string;
  readonly name: string;
  readonly kind: "image" | "file";
  readonly size: number | null;
};

export type AttachmentStatus = "uploading" | "ready" | "failed";

export type Attachment = {
  readonly localId: string;
  readonly name: string;
  readonly kind: "image" | "file";
  readonly uri: string;
  readonly status: AttachmentStatus;
  readonly error: string | null;
  readonly ref: ArtifactRef | null;
};

export type AttachmentPorts = {
  readonly upload: (file: { readonly uri: string; readonly name: string }) => Promise<UploadResult>;
  readonly discard: (attachmentId: string) => Promise<void>;
  readonly newId: () => string;
};

export const TOO_MANY_TEXT = `A message can carry up to ${ATTACHMENT_LIMITS.perMessage} files.`;

export type Attachments = {
  readonly items: readonly Attachment[];
  /** What the start carries: every uploaded attachment, in the order added. */
  readonly refs: readonly ArtifactRef[];
  /** True while any file is uploading or failed: the start waits until each is sent or removed. */
  readonly blocking: boolean;
  /** Why the last files could not all be added, or null. */
  readonly notice: string | null;
  readonly add: (files: readonly PickedFile[]) => void;
  readonly remove: (localId: string) => void;
  /** The start was accepted: the attachments are the session's now, so nothing is discarded. */
  readonly clear: () => void;
};

export function useAttachments(ports: AttachmentPorts): Attachments {
  const [items, setItems] = useState<readonly Attachment[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const itemsRef = useRef(items);
  const portsRef = useRef(ports);
  portsRef.current = ports;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const set = useCallback((next: readonly Attachment[]) => {
    itemsRef.current = next;
    if (live.current) {
      setItems(next);
    }
  }, []);

  const update = useCallback(
    (localId: string, change: Partial<Attachment>) => {
      set(
        itemsRef.current.map((item) => (item.localId === localId ? { ...item, ...change } : item)),
      );
    },
    [set],
  );

  const start = useCallback(
    async (item: Attachment) => {
      const result = await portsRef.current
        .upload({ uri: item.uri, name: item.name })
        .catch(
          (): UploadResult => ({ kind: "failed", message: "The upload did not reach OnCue." }),
        );
      if (!itemsRef.current.some((entry) => entry.localId === item.localId)) {
        // Removed while it uploaded: an upload that landed anyway is taken back.
        if (result.kind === "uploaded") {
          void portsRef.current.discard(result.ref.artifactId).catch(() => undefined);
        }
        return;
      }
      update(
        item.localId,
        result.kind === "uploaded"
          ? { status: "ready", ref: result.ref, error: null }
          : { status: "failed", error: result.message },
      );
    },
    [update],
  );

  const add = useCallback(
    (files: readonly PickedFile[]) => {
      setNotice(null);
      const room = ATTACHMENT_LIMITS.perMessage - itemsRef.current.length;
      if (files.length > room) {
        setNotice(TOO_MANY_TEXT);
      }
      const placed: Attachment[] = files.slice(0, Math.max(0, room)).map((file) => {
        const tooLarge = file.size !== null && file.size > limitFor(file.kind);
        const empty = file.size === 0;
        return {
          localId: portsRef.current.newId(),
          name: cleanAttachmentName(file.name),
          kind: file.kind,
          uri: file.uri,
          status: tooLarge || empty ? "failed" : "uploading",
          error: tooLarge
            ? ATTACHMENT_REFUSAL_TEXT.too_large
            : empty
              ? ATTACHMENT_REFUSAL_TEXT.empty
              : null,
          ref: null,
        };
      });
      // Placed at once, so the count holds against a second pick.
      set([...itemsRef.current, ...placed]);
      for (const item of placed) {
        if (item.status === "uploading") {
          void start(item);
        }
      }
    },
    [set, start],
  );

  const remove = useCallback(
    (localId: string) => {
      const item = itemsRef.current.find((entry) => entry.localId === localId);
      if (item === undefined) {
        return;
      }
      if (item.ref !== null) {
        // Best effort: an upload nobody sends is swept after a day anyway.
        void portsRef.current.discard(item.ref.artifactId).catch(() => undefined);
      }
      setNotice(null);
      set(itemsRef.current.filter((entry) => entry.localId !== localId));
    },
    [set],
  );

  const clear = useCallback(() => {
    setNotice(null);
    set([]);
  }, [set]);

  const refs = items.flatMap((item) => (item.ref === null ? [] : [item.ref]));
  const blocking = items.some((item) => item.status !== "ready");
  return { items, refs, blocking, notice, add, remove, clear };
}
