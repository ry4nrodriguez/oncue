/**
 * The platform's camera, photo library, and file pickers, each returning
 * what the attachments take: a URI, a name, a kind, and a size when known.
 * Both modules ship in Expo Go. A cancelled pick, or one the person refused
 * permission for, returns nothing; a camera that is not there (a simulator)
 * says so in words.
 */
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import type { PickedFile } from "./use-attachments";

export type PickResult =
  | { readonly kind: "picked"; readonly files: readonly PickedFile[] }
  | { readonly kind: "none" }
  | { readonly kind: "failed"; readonly message: string };

export type Pickers = {
  readonly camera: () => Promise<PickResult>;
  readonly photos: (limit: number) => Promise<PickResult>;
  readonly files: (limit: number) => Promise<PickResult>;
};

const EXTENSION: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

/**
 * A photo's name with the extension of the bytes it carries: the library
 * converts a HEIC photo to JPEG for a compatible copy and keeps the old name.
 */
export function photoName(
  name: string | null | undefined,
  mimeType: string | undefined,
  index: number,
): string {
  const extension = mimeType === undefined ? undefined : EXTENSION[mimeType];
  const base =
    name === null || name === undefined || name.length === 0
      ? `photo-${index + 1}`
      : name.replace(/\.[^.]+$/, "");
  return extension === undefined ? (name ?? `${base}.jpg`) : `${base}.${extension}`;
}

function images(result: ImagePicker.ImagePickerResult): PickResult {
  if (result.canceled) {
    return { kind: "none" };
  }
  return {
    kind: "picked",
    files: result.assets.map((asset, index) => ({
      uri: asset.uri,
      name: photoName(asset.fileName, asset.mimeType, index),
      kind: "image",
      size: asset.fileSize ?? null,
    })),
  };
}

/** The Worker accepts these and nothing else (record 13). */
const FILE_TYPES = ["image/*", "application/pdf", "text/*", "application/json"];

// The compatible representation is a JPEG the Worker accepts, where the
// library's own copy may be HEIC, which it does not.
const PHOTO_OPTIONS: ImagePicker.ImagePickerOptions = {
  mediaTypes: ["images"],
  quality: 0.85,
  preferredAssetRepresentationMode:
    ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
};

export const phonePickers: Pickers = {
  camera: async () => {
    try {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) {
        return { kind: "failed", message: "OnCue can't use the camera. Allow it in Settings." };
      }
      return images(await ImagePicker.launchCameraAsync(PHOTO_OPTIONS));
    } catch {
      return { kind: "failed", message: "There is no camera to take a photo with." };
    }
  },
  photos: async (limit) => {
    try {
      return images(
        await ImagePicker.launchImageLibraryAsync({
          ...PHOTO_OPTIONS,
          allowsMultipleSelection: limit > 1,
          selectionLimit: limit,
        }),
      );
    } catch {
      return { kind: "failed", message: "The photo library could not be opened." };
    }
  },
  files: async (limit) => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: FILE_TYPES,
        multiple: limit > 1,
        copyToCacheDirectory: true,
      });
      if (result.canceled) {
        return { kind: "none" };
      }
      return {
        kind: "picked",
        files: result.assets.map((asset) => ({
          uri: asset.uri,
          name: asset.name,
          kind: asset.mimeType?.startsWith("image/") === true ? "image" : "file",
          size: asset.size ?? null,
        })),
      };
    } catch {
      return { kind: "failed", message: "Files could not be opened." };
    }
  },
};
