/**
 * The pieces the new-session screen and its sheets draw that the kit does
 * not hold: a context row that opens a sheet, a sheet's group label and pick
 * row, a search field, and the attachments strip.
 */
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from "react-native";
import { useTheme } from "../../theme/theme";
import { MONO, RADIUS, SPACE } from "../../theme/tokens";
import { Icon, type IconName } from "../../ui/Icon";
import { IconButton } from "../../ui/IconButton";
import { Text } from "../../ui/Text";
import type { Attachment } from "./use-attachments";

/** A row above the composer naming one choice; a tap opens its sheet. */
export function ContextRow(props: {
  readonly icon?: IconName;
  /** In place of the icon: a harness's mark. */
  readonly lead?: ReactNode;
  readonly value: string;
  readonly detail?: string | null;
  /** Shown while nothing is chosen: the value reads quiet. */
  readonly empty?: boolean;
  readonly label: string;
  readonly onPress: () => void;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [styles.ctx, { opacity: pressed ? 0.6 : 1 }]}
    >
      {props.lead ??
        (props.icon === undefined ? null : (
          <Icon name={props.icon} size="sm" color={colors.muted} />
        ))}
      <Text variant="row" tone={props.empty ? "muted" : "text"} numberOfLines={1} style={styles.v}>
        {props.value}
      </Text>
      {props.detail === undefined || props.detail === null ? null : (
        <Text variant="row" tone="muted" numberOfLines={1} style={styles.detail}>
          {props.detail}
        </Text>
      )}
      <Icon name="upDown" size="xs" color={colors.faint} />
    </Pressable>
  );
}

export function GroupLabel(props: { readonly children: string }) {
  return (
    <Text variant="sub" tone="muted" style={styles.groupLabel} accessibilityRole="header">
      {props.children}
    </Text>
  );
}

/** One choice in a sheet: what it is, and a check when it is the one in force. */
export function PickRow(props: {
  readonly label: string;
  readonly lead?: ReactNode;
  readonly chosen: boolean;
  /** A quiet word at the end, such as why it cannot be chosen. */
  readonly tail?: string;
  readonly off?: boolean;
  readonly mono?: boolean;
  /** Words before the label, quiet: "From". */
  readonly prefix?: string;
  readonly onPress?: () => void;
  readonly divided?: boolean;
  /** Straight on the sheet rather than inside a grouped box, so it lines up with the sheet's edge. */
  readonly flush?: boolean;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[props.prefix, props.label, props.tail].filter(Boolean).join(" ")}
      accessibilityState={{ selected: props.chosen, disabled: props.onPress === undefined }}
      disabled={props.onPress === undefined}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [
        styles.pick,
        props.flush ? styles.flush : null,
        props.divided ? { borderBottomColor: colors.line, borderBottomWidth: 1 } : null,
        pressed ? { backgroundColor: colors.surface } : null,
      ]}
    >
      {props.lead ?? null}
      {props.prefix === undefined ? null : (
        <Text variant="row" tone="muted">
          {props.prefix}
        </Text>
      )}
      <Text
        variant="row"
        tone={props.off ? "faint" : "text"}
        strong={props.chosen}
        numberOfLines={1}
        style={[styles.pickLabel, props.mono ? styles.mono : null]}
      >
        {props.label}
      </Text>
      {props.tail === undefined ? null : (
        <Text variant="callout" tone="muted">
          {props.tail}
        </Text>
      )}
      {props.chosen ? <Icon name="check" color={colors.text} /> : null}
    </Pressable>
  );
}

/** The grey rounded group a sheet's rows sit in. */
export function Group(props: { readonly children: ReactNode }) {
  const { colors } = useTheme();
  return <View style={[styles.group, { backgroundColor: colors.grouped }]}>{props.children}</View>;
}

export function SearchField(props: {
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly placeholder: string;
  readonly label: string;
}) {
  const { colors, scheme } = useTheme();
  return (
    <View style={[styles.search, { backgroundColor: colors.surface2 }]}>
      <Icon name="search" size="sm" color={colors.muted} />
      <TextInput
        value={props.value}
        onChangeText={props.onChangeText}
        placeholder={props.placeholder}
        placeholderTextColor={colors.muted}
        accessibilityLabel={props.label}
        keyboardAppearance={scheme}
        autoCapitalize="none"
        autoCorrect={false}
        clearButtonMode="while-editing"
        style={[styles.searchInput, { color: colors.text }]}
      />
    </View>
  );
}

/** The files on their way with the start, each with its own remove. */
export function AttachmentStrip(props: {
  readonly items: readonly Attachment[];
  readonly notice: string | null;
  readonly onRemove: (localId: string) => void;
  readonly disabled?: boolean;
}) {
  const { colors } = useTheme();
  if (props.items.length === 0 && props.notice === null) {
    return null;
  }
  return (
    <View style={styles.strip} testID="attachments">
      <View style={styles.stripRow}>
        {props.items.map((item) => (
          <View
            key={item.localId}
            style={[
              styles.attachment,
              {
                backgroundColor: colors.surface,
                borderColor: item.status === "failed" ? colors.danger : colors.surface,
              },
            ]}
            testID={`attachment-${item.status}`}
            accessible
            accessibilityLabel={`${item.name}, ${item.status === "uploading" ? "uploading" : item.status === "failed" ? `not attached: ${item.error ?? ""}` : "attached"}`}
          >
            {item.status === "uploading" ? (
              <ActivityIndicator size="small" color={colors.muted} />
            ) : (
              <Icon
                name={item.kind === "image" ? "photo" : "attach"}
                size="xs"
                color={item.status === "failed" ? colors.danger : colors.muted}
              />
            )}
            <Text
              variant="sub"
              tone={item.status === "failed" ? "danger" : "text"}
              numberOfLines={1}
              style={styles.attachmentName}
            >
              {item.name}
            </Text>
            {props.disabled ? null : (
              <IconButton
                label={`Remove ${item.name}`}
                icon="close"
                compact
                onPress={() => props.onRemove(item.localId)}
              />
            )}
          </View>
        ))}
      </View>
      {props.items
        .filter((item) => item.status === "failed" && item.error !== null)
        .slice(0, 1)
        .map((item) => (
          <Text key={item.localId} variant="sub" tone="danger" style={styles.stripNote}>
            {item.error}
          </Text>
        ))}
      {props.notice === null ? null : (
        <Text variant="sub" tone="muted" style={styles.stripNote}>
          {props.notice}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  ctx: {
    height: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: SPACE.md,
    paddingHorizontal: SPACE.md,
  },
  v: { flexShrink: 1 },
  detail: { flexShrink: 1, marginLeft: -4 },
  groupLabel: { paddingTop: 16, paddingBottom: 6, paddingHorizontal: 4, fontWeight: "500" },
  pick: {
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingHorizontal: 16,
  },
  flush: { paddingHorizontal: 4, minHeight: 50, gap: 12 },
  pickLabel: { flex: 1, minWidth: 0 },
  mono: { fontFamily: MONO, fontSize: 15 },
  group: { borderRadius: RADIUS.card, overflow: "hidden" },
  search: {
    height: 40,
    borderRadius: 20,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 0 },
  strip: { paddingHorizontal: 4, gap: 4 },
  stripRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  attachment: {
    height: 34,
    maxWidth: 220,
    borderRadius: 17,
    borderWidth: 1,
    paddingLeft: 10,
    paddingRight: 2,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  attachmentName: { flexShrink: 1 },
  stripNote: { paddingHorizontal: 4 },
});
