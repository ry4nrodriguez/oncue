import { describe, expect, it } from "@jest/globals";
import type { UploadResult } from "@oncue/client";
import { type ArtifactRef, ATTACHMENT_LIMITS } from "@oncue/protocol";
import { act, renderHook } from "@testing-library/react-native";
import { photoName } from "./pickers";
import { type PickedFile, TOO_MANY_TEXT, useAttachments } from "./use-attachments";

function ref(id: string): ArtifactRef {
  return {
    artifactId: id,
    kind: "file",
    contentType: "image/png",
    byteSize: 10,
    label: `${id}.png`,
  } as unknown as ArtifactRef;
}

function ports() {
  const uploads: { uri: string; name: string; resolve: (result: UploadResult) => void }[] = [];
  const discarded: string[] = [];
  let next = 0;
  return {
    uploads,
    discarded,
    value: {
      upload: (file: { readonly uri: string; readonly name: string }) =>
        new Promise<UploadResult>((resolve) => {
          uploads.push({ ...file, resolve });
        }),
      discard: async (id: string) => {
        discarded.push(id);
      },
      newId: () => `local_${++next}`,
    },
  };
}

const PHOTO: PickedFile = { uri: "file:///p.jpg", name: "p.jpg", kind: "image", size: 1000 };

describe("the new session's attachments", () => {
  it("uploads each file once, holds the start while it uploads, and carries it once uploaded", async () => {
    const fake = ports();
    const hook = await renderHook(() => useAttachments(fake.value));
    await act(async () => {
      hook.result.current.add([PHOTO]);
    });
    expect(fake.uploads.map((upload) => upload.uri)).toEqual(["file:///p.jpg"]);
    expect(hook.result.current.blocking).toBe(true);
    expect(hook.result.current.items[0]?.status).toBe("uploading");
    await act(async () => {
      fake.uploads[0]?.resolve({ kind: "uploaded", ref: ref("att_1") });
    });
    expect(hook.result.current.blocking).toBe(false);
    expect(hook.result.current.refs.map((entry) => entry.artifactId)).toEqual(["att_1"]);
    await hook.unmount();
  });

  it("keeps a failed upload in view, blocking, until it is removed", async () => {
    const fake = ports();
    const hook = await renderHook(() => useAttachments(fake.value));
    await act(async () => {
      hook.result.current.add([PHOTO]);
    });
    await act(async () => {
      fake.uploads[0]?.resolve({ kind: "failed", message: "The file could not be attached." });
    });
    expect(hook.result.current.items[0]).toMatchObject({
      status: "failed",
      error: "The file could not be attached.",
    });
    expect(hook.result.current.blocking).toBe(true);
    await act(async () => {
      hook.result.current.remove("local_1");
    });
    expect(hook.result.current.items).toEqual([]);
    expect(hook.result.current.blocking).toBe(false);
    expect(fake.discarded).toEqual([]);
    await hook.unmount();
  });

  it("discards an uploaded file that is removed, and one that lands after its removal", async () => {
    const fake = ports();
    const hook = await renderHook(() => useAttachments(fake.value));
    await act(async () => {
      hook.result.current.add([PHOTO, { ...PHOTO, uri: "file:///q.jpg", name: "q.jpg" }]);
    });
    await act(async () => {
      fake.uploads[0]?.resolve({ kind: "uploaded", ref: ref("att_1") });
    });
    await act(async () => {
      hook.result.current.remove("local_1");
      hook.result.current.remove("local_2");
    });
    await act(async () => {
      fake.uploads[1]?.resolve({ kind: "uploaded", ref: ref("att_2") });
    });
    expect(fake.discarded).toEqual(["att_1", "att_2"]);
    expect(hook.result.current.items).toEqual([]);
    await hook.unmount();
  });

  it("refuses a file over its size or past the message's count without uploading it", async () => {
    const fake = ports();
    const hook = await renderHook(() => useAttachments(fake.value));
    await act(async () => {
      hook.result.current.add([{ ...PHOTO, size: ATTACHMENT_LIMITS.imageBytes + 1 }]);
    });
    expect(fake.uploads).toHaveLength(0);
    expect(hook.result.current.items[0]?.status).toBe("failed");
    expect(hook.result.current.items[0]?.error).toContain("MB");
    await act(async () => {
      hook.result.current.add(
        Array.from({ length: ATTACHMENT_LIMITS.perMessage }, (_, index) => ({
          ...PHOTO,
          uri: `file:///${index}.jpg`,
        })),
      );
    });
    expect(hook.result.current.items).toHaveLength(ATTACHMENT_LIMITS.perMessage);
    expect(hook.result.current.notice).toBe(TOO_MANY_TEXT);
    await act(async () => {
      hook.result.current.clear();
    });
    expect(hook.result.current.items).toEqual([]);
    expect(fake.discarded).toEqual([]);
    await hook.unmount();
  });

  it("names a converted photo for the bytes it carries", () => {
    expect(photoName("IMG_1.HEIC", "image/jpeg", 0)).toBe("IMG_1.jpg");
    expect(photoName(null, "image/png", 2)).toBe("photo-3.png");
    expect(photoName(null, undefined, 0)).toBe("photo-1.jpg");
    expect(photoName("scan.tiff", "image/tiff", 0)).toBe("scan.tiff");
  });
});
