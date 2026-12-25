/**
 * A picture from the agent's browser on the timeline: a thumbnail with its
 * caption under it, opened full size on tap. The bytes come through the
 * inline picture route with the sign-in header, so the row reads them once
 * into a data URI. The caption is the sandbox's words and is drawn as text.
 */
import { useEffect, useState } from "react";
import { Image, Modal, Pressable, StyleSheet, View } from "react-native";
import { type ArtifactImageResult, readArtifactImage } from "../api/sessions";
import { useServices } from "../services";
import { useTheme } from "../theme/theme";
import { RADIUS, SPACE } from "../theme/tokens";
import { RoundButton } from "../ui/RoundButton";
import { Text } from "../ui/Text";

/** Pictures are taken at a 16:10 viewport, so the thumbnail keeps that shape before it loads. */
const PICTURE_ASPECT = 16 / 10;

function usePicture(sessionId: string, artifactId: string): ArtifactImageResult | null {
  const services = useServices();
  const [result, setResult] = useState<{
    readonly key: string;
    readonly value: ArtifactImageResult;
  } | null>(null);
  const key = `${sessionId}/${artifactId}`;
  useEffect(() => {
    let current = true;
    void readArtifactImage(services.api, sessionId, artifactId).then((value) => {
      if (current) {
        setResult({ key, value });
      }
    });
    return () => {
      current = false;
    };
  }, [services, sessionId, artifactId, key]);
  return result?.key === key ? result.value : null;
}

export function Screenshot(props: {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly caption: string;
}) {
  const { colors } = useTheme();
  const picture = usePicture(props.sessionId, props.artifactId);
  const [open, setOpen] = useState(false);
  const frame = [styles.frame, { backgroundColor: colors.surface, borderColor: colors.line }];
  return (
    <View style={styles.row} testID="row-screenshot">
      {picture?.kind === "image" ? (
        <Pressable
          accessibilityRole="imagebutton"
          accessibilityLabel={`View ${props.caption}`}
          onPress={() => setOpen(true)}
          testID="screenshot-thumbnail"
        >
          <Image
            source={{ uri: picture.dataUri }}
            style={frame}
            resizeMode="cover"
            accessibilityIgnoresInvertColors
            testID="screenshot-image"
          />
        </Pressable>
      ) : (
        <View style={[frame, styles.empty]} testID="screenshot-pending">
          <Text variant="sub" tone="faint">
            {picture === null ? "Loading picture…" : "Picture unavailable"}
          </Text>
        </View>
      )}
      <Text variant="sub" tone="muted" numberOfLines={2} testID="screenshot-caption">
        {props.caption}
      </Text>
      {picture?.kind === "image" ? (
        <Modal
          visible={open}
          animationType="fade"
          onRequestClose={() => setOpen(false)}
          supportedOrientations={["portrait", "landscape"]}
        >
          <View style={[styles.full, { backgroundColor: colors.bg }]} testID="screenshot-full">
            <View style={styles.close}>
              <RoundButton
                icon="close"
                label="Close picture"
                onPress={() => setOpen(false)}
                testID="screenshot-close"
              />
            </View>
            <Image
              source={{ uri: picture.dataUri }}
              style={styles.fullImage}
              resizeMode="contain"
              accessibilityLabel={props.caption}
            />
            <Text variant="sub" tone="muted" style={styles.fullCaption}>
              {props.caption}
            </Text>
          </View>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { gap: SPACE.xs },
  frame: {
    width: "100%",
    aspectRatio: PICTURE_ASPECT,
    borderRadius: RADIUS.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  empty: { alignItems: "center", justifyContent: "center" },
  full: { flex: 1, paddingTop: SPACE.xxl * 1.5, paddingBottom: SPACE.xxl },
  close: { position: "absolute", top: SPACE.xxl, right: SPACE.lg, zIndex: 1 },
  fullImage: { flex: 1, width: "100%" },
  fullCaption: { textAlign: "center", paddingHorizontal: SPACE.xl, paddingTop: SPACE.md },
});
