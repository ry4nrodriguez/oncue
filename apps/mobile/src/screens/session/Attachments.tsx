/**
 * The composer's attachments: what the Add sheet picked (camera, photos, or
 * files), each uploaded once as it is added (one request per file, never
 * retried by itself), shown in the composer with a remove button. A message
 * waits until every file has uploaded, and a file the Worker refused holds it
 * until it is removed, as on the web (record 13).
 */
import { type ArtifactRef, ATTACHMENT_LIMITS } from "@oncue/protocol";
import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { discardAttachment, uploadAttachment } from "../../api/attachments";
import type { PhoneApi } from "../../api/request";
import { useTheme } from "../../theme/theme";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";

export type PickedFile = {
  readonly uri: string;
  readonly name: string;
  /** A file other than a photo shows its name, not a picture; absent means a photo. */
  readonly kind?: "image" | "file";
};

type Upload =
  | { readonly kind: "uploading" }
  | { readonly kind: "uploaded"; readonly ref: ArtifactRef }
  | { readonly kind: "failed"; readonly message: string };

export type Attachment = PickedFile & { readonly id: string; readonly upload: Upload };

export type Attachments = {
  readonly list: readonly Attachment[];
  /** How many more this message can carry. */
  readonly room: number;
  /** Uploads what the person picked, as many as there is room for. */
  readonly add: (picked: readonly PickedFile[]) => void;
  readonly remove: (id: string) => void;
  /** Forgets them all once the message they went with was accepted. */
  readonly clear: () => void;
  /** Every photo has uploaded; the message may go. */
  readonly ready: boolean;
  readonly refs: readonly ArtifactRef[];
};

let nextLocalId = 0;

export function useAttachments(api: PhoneApi): Attachments {
  const [list, setList] = useState<readonly Attachment[]>([]);
  const current = useRef(list);
  current.current = list;
  const settle = useCallback((id: string, upload: Upload) => {
    setList((all) => all.map((item) => (item.id === id ? { ...item, upload } : item)));
  }, []);

  const add = useCallback(
    (picked: readonly PickedFile[]) => {
      const room = ATTACHMENT_LIMITS.perMessage - current.current.length;
      if (room <= 0) {
        return;
      }
      const added = picked.slice(0, room).map((file) => ({
        ...file,
        id: `att_${++nextLocalId}`,
        upload: { kind: "uploading" } as Upload,
      }));
      setList((all) => [...all, ...added]);
      for (const item of added) {
        void uploadAttachment(api, item).then(
          (result) =>
            settle(
              item.id,
              result.kind === "uploaded"
                ? { kind: "uploaded", ref: result.ref }
                : { kind: "failed", message: result.message },
            ),
          () => settle(item.id, { kind: "failed", message: "The file could not be uploaded." }),
        );
      }
    },
    [api, settle],
  );

  const remove = useCallback(
    (id: string) => {
      const item = current.current.find((entry) => entry.id === id);
      if (item?.upload.kind === "uploaded") {
        // Best effort: an upload nobody sends is swept after a day anyway.
        void discardAttachment(api, item.upload.ref.artifactId).catch(() => undefined);
      }
      setList((all) => all.filter((entry) => entry.id !== id));
    },
    [api],
  );

  const clear = useCallback(() => setList([]), []);
  const refs = list.flatMap((item) => (item.upload.kind === "uploaded" ? [item.upload.ref] : []));
  return {
    list,
    room: ATTACHMENT_LIMITS.perMessage - list.length,
    add,
    remove,
    clear,
    ready: refs.length === list.length,
    refs,
  };
}

/** The thumbnails inside the composer, each with its state and a remove button. */
export function AttachmentStrip(props: {
  readonly list: readonly Attachment[];
  readonly onRemove: (id: string) => void;
}) {
  const { colors } = useTheme();
  if (props.list.length === 0) {
    return null;
  }
  const failed = props.list.find((item) => item.upload.kind === "failed");
  return (
    <View style={styles.wrap} testID="attachment-strip">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
      >
        {props.list.map((item) => (
          <View
            key={item.id}
            style={[
              styles.thumb,
              {
                borderColor: item.upload.kind === "failed" ? colors.danger : colors.line,
                backgroundColor: colors.surface,
              },
            ]}
            accessible
            accessibilityLabel={`${item.name}, ${
              item.upload.kind === "uploading"
                ? "uploading"
                : item.upload.kind === "failed"
                  ? "not uploaded"
                  : "ready"
            }`}
          >
            {item.kind === "file" ? (
              <View style={styles.fileTile}>
                <Icon name="file" size="sm" color={colors.muted} />
                <Text variant="caption" tone="muted" numberOfLines={1} style={styles.fileName}>
                  {item.name}
                </Text>
              </View>
            ) : (
              <Image source={{ uri: item.uri }} style={styles.image} />
            )}
            {item.upload.kind === "uploading" ? (
              <View style={[styles.cover, { backgroundColor: colors.scrim }]}>
                <ActivityIndicator size="small" color={colors.buttonText} />
              </View>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove ${item.name}`}
              onPress={() => props.onRemove(item.id)}
              hitSlop={8}
              style={[styles.remove, { backgroundColor: colors.button }]}
            >
              <Icon name="close" size="xs" color={colors.buttonText} />
            </Pressable>
          </View>
        ))}
      </ScrollView>
      {failed?.upload.kind === "failed" ? (
        <Text variant="caption" tone="danger" style={styles.reason}>
          {failed.upload.message}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 4, paddingHorizontal: 4, paddingTop: 4 },
  row: { gap: 8 },
  thumb: { width: 56, height: 56, borderRadius: 12, borderWidth: 1, overflow: "hidden" },
  image: { width: "100%", height: "100%" },
  fileTile: { flex: 1, alignItems: "center", justifyContent: "center", gap: 2, padding: 4 },
  fileName: { fontSize: 9, lineHeight: 11, maxWidth: "100%" },
  cover: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  remove: {
    position: "absolute",
    top: 3,
    right: 3,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  reason: { paddingHorizontal: 2 },
});
