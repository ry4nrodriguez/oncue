/**
 * The pieces every Settings page is drawn from, after the design's grouped
 * lists: a page with a round back button high in the bar and a large title
 * below it, grey rounded groups with a quiet label above and a note below,
 * rows with a mark or a coloured tile, text fields, and the problem line.
 */
import { useFocusEffect, useRouter } from "expo-router";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  type TextInputProps,
  View,
} from "react-native";
import { Screen } from "../../components/common";
import { useTheme } from "../../theme/theme";
import { MONO, RADIUS, SPACE } from "../../theme/tokens";
import { BrandMark, type BrandMarkId } from "../../ui/BrandMark";
import { Icon, type IconName } from "../../ui/Icon";
import { RoundButton } from "../../ui/RoundButton";
import { Text } from "../../ui/Text";
import { TopBar, useInsets, useTopBarInset } from "../../ui/TopBar";

export function SettingsPage(props: {
  readonly title: string;
  /** What the back button returns to, for a screen reader. */
  readonly backLabel?: string;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly children: ReactNode;
}) {
  const router = useRouter();
  const { colors } = useTheme();
  const top = useTopBarInset();
  const insets = useInsets();
  return (
    <Screen>
      <KeyboardAvoidingView
        style={styles.fill}
        behavior={Platform.OS === "ios" ? undefined : "height"}
      >
        <ScrollView
          // iOS insets the content by the keyboard and keeps a focused field above it.
          automaticallyAdjustKeyboardInsets
          contentContainerStyle={{ paddingTop: top, paddingBottom: insets.bottom + SPACE.xxl }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          {...(props.onRefresh === undefined
            ? {}
            : {
                refreshControl: (
                  <RefreshControl
                    refreshing={props.refreshing === true}
                    onRefresh={props.onRefresh}
                    tintColor={colors.muted}
                    progressViewOffset={top}
                  />
                ),
              })}
        >
          <Text variant="title" accessibilityRole="header" style={styles.title}>
            {props.title}
          </Text>
          {props.children}
        </ScrollView>
      </KeyboardAvoidingView>
      <TopBar
        left={
          <RoundButton
            icon="back"
            label={props.backLabel ?? "Back"}
            onPress={() => router.back()}
          />
        }
      />
    </Screen>
  );
}

export function GroupLabel(props: { readonly children: string }) {
  return (
    <Text variant="sub" tone="muted" style={styles.groupLabel}>
      {props.children}
    </Text>
  );
}

export function GroupFoot(props: { readonly children: ReactNode }) {
  return (
    <Text variant="sub" tone="muted" style={styles.groupFoot}>
      {props.children}
    </Text>
  );
}

/** A grey rounded group whose rows are split by hairlines. */
export function Group(props: { readonly children: ReactNode; readonly testID?: string }) {
  const { colors } = useTheme();
  const rows = (Array.isArray(props.children) ? props.children : [props.children])
    .flat()
    .filter((child) => child !== null && child !== undefined && child !== false);
  return (
    <View style={[styles.group, { backgroundColor: colors.grouped }]} testID={props.testID}>
      {rows.map((child, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a group's rows keep their order.
        <View key={index}>
          {index > 0 ? <View style={[styles.hairline, { backgroundColor: colors.line }]} /> : null}
          {child}
        </View>
      ))}
    </View>
  );
}

/** A coloured square with a white line icon, for a row with no brand of its own. */
export function Tile(props: { readonly icon: IconName; readonly color: string }) {
  return (
    <View style={[styles.tile, { backgroundColor: props.color }]}>
      <Icon name={props.icon} size="sm" color="#ffffff" />
    </View>
  );
}

export function Logo(props: { readonly id: BrandMarkId }) {
  return <BrandMark id={props.id} tile="md" />;
}

/** One row in a group: what leads it, its name, a quiet value, and a chevron when it opens a page. */
export function Row(props: {
  readonly lead?: ReactNode;
  readonly label: string;
  readonly detail?: string | null;
  readonly value?: string | null;
  readonly onPress?: () => void;
  readonly trailing?: ReactNode;
  readonly danger?: boolean;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  const body = (
    <>
      {props.lead ?? null}
      <View style={styles.rowText}>
        <Text variant="row" tone={props.danger ? "danger" : "text"} numberOfLines={1}>
          {props.label}
        </Text>
        {props.detail == null ? null : (
          <Text variant="sub" tone="muted" numberOfLines={2}>
            {props.detail}
          </Text>
        )}
      </View>
      {props.value == null ? null : (
        <Text variant="callout" tone="muted" numberOfLines={1} style={styles.value}>
          {props.value}
        </Text>
      )}
      {props.trailing ?? null}
      {props.onPress === undefined ? null : (
        <Icon name="chevronRight" size="xs" color={colors.faint} />
      )}
    </>
  );
  if (props.onPress === undefined) {
    return (
      <View style={styles.row} testID={props.testID}>
        {body}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.value == null ? props.label : `${props.label}, ${props.value}`}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [styles.row, pressed ? { backgroundColor: colors.surface2 } : null]}
    >
      {body}
    </Pressable>
  );
}

/** One choice of several, with a check on the one in force. */
export function ChoiceRow(props: {
  readonly label: string;
  readonly detail?: string;
  readonly chosen: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: props.chosen, disabled: props.disabled === true }}
      accessibilityLabel={props.label}
      {...(props.detail === undefined ? {} : { accessibilityHint: props.detail })}
      disabled={props.disabled}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [
        styles.row,
        styles.choice,
        pressed ? { backgroundColor: colors.surface2 } : null,
      ]}
    >
      <View style={styles.rowText}>
        <Text variant="row">{props.label}</Text>
        {props.detail === undefined ? null : (
          <Text variant="sub" tone="muted">
            {props.detail}
          </Text>
        )}
      </View>
      <View style={styles.check}>
        {props.chosen ? <Icon name="check" color={colors.text} /> : null}
      </View>
    </Pressable>
  );
}

/**
 * A text field in a group. A secret field never offers autofill, correction,
 * or capitals, and the screen clears it as its request leaves.
 */
export function Field(
  props: {
    readonly label: string;
    readonly value: string;
    readonly onChangeText: (value: string) => void;
    readonly secret?: boolean;
    readonly mono?: boolean;
  } & Pick<
    TextInputProps,
    "placeholder" | "autoCapitalize" | "multiline" | "editable" | "testID" | "onSubmitEditing"
  >,
) {
  const { colors, scheme } = useTheme();
  const { label, secret, mono, ...rest } = props;
  return (
    <View style={styles.field}>
      <Text variant="sub" tone="muted">
        {label}
      </Text>
      <TextInput
        {...rest}
        accessibilityLabel={label}
        placeholderTextColor={colors.faint}
        keyboardAppearance={scheme}
        autoCorrect={false}
        spellCheck={false}
        autoCapitalize={props.autoCapitalize ?? "none"}
        {...(secret
          ? {
              secureTextEntry: true,
              // Keeps the system from offering to save or fill it as a password.
              textContentType: "none" as const,
              autoComplete: "off" as const,
              importantForAutofill: "no" as const,
            }
          : {})}
        style={[
          styles.input,
          mono ? styles.mono : null,
          props.multiline ? styles.multiline : null,
          { color: colors.text, backgroundColor: colors.bg, borderColor: colors.line },
        ]}
      />
    </View>
  );
}

/** A refusal or failure in words, under what it is about. */
export function Problem(props: { readonly children: string | null }) {
  if (props.children === null) {
    return null;
  }
  return (
    <Text variant="sub" tone="danger" accessibilityRole="alert" style={styles.problem}>
      {props.children}
    </Text>
  );
}

/** A quiet sentence in a group's padding, such as "Saved." */
export function Note(props: { readonly children: string; readonly tone?: "muted" | "positive" }) {
  return (
    <Text
      variant="sub"
      tone={props.tone ?? "muted"}
      accessibilityRole="text"
      style={styles.problem}
    >
      {props.children}
    </Text>
  );
}

/** A small coloured dot and words, for a key's or a connection's state. */
export function StatusLine(props: {
  readonly tone: "positive" | "danger" | "muted" | "attention";
  readonly children: string;
}) {
  const { colors } = useTheme();
  const colour =
    props.tone === "positive"
      ? colors.positive
      : props.tone === "danger"
        ? colors.danger
        : props.tone === "attention"
          ? colors.attention
          : colors.faint;
  const tone =
    props.tone === "positive"
      ? "positive"
      : props.tone === "danger"
        ? "danger"
        : props.tone === "attention"
          ? "attentionText"
          : "muted";
  return (
    <View style={styles.status}>
      <View style={[styles.dot, { backgroundColor: colour }]} />
      <Text variant="sub" tone={tone} strong>
        {props.children}
      </Text>
    </View>
  );
}

export type Loaded<R> = {
  /** The last answer, or null before the first. */
  readonly result: R | null;
  readonly loading: boolean;
  readonly reload: () => void;
  /** Replaces the answer with one an action returned, so the page shows it without a read. */
  readonly set: (result: R) => void;
};

/** Reads once on open and again on each return to the page. */
export function useLoaded<R>(read: () => Promise<R>): Loaded<R> {
  const latest = useRef(read);
  latest.current = read;
  const [result, setResult] = useState<R | null>(null);
  const [loading, setLoading] = useState(true);
  const live = useRef(true);
  // Set again on every mount: a remount (a refresh in development) runs the cleanup first.
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const reload = useCallback(() => {
    setLoading(true);
    void latest.current().then(
      (next) => {
        if (live.current) {
          setResult(next);
          setLoading(false);
        }
      },
      () => {
        if (live.current) {
          setLoading(false);
        }
      },
    );
  }, []);
  useFocusEffect(reload);
  return { result, loading, reload, set: setResult };
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  title: { paddingTop: 2, paddingHorizontal: 24, paddingBottom: 6 },
  groupLabel: { paddingTop: 22, paddingHorizontal: 32, paddingBottom: SPACE.sm, fontWeight: "500" },
  groupFoot: { paddingTop: SPACE.sm, paddingHorizontal: 32 },
  group: { marginHorizontal: SPACE.lg, borderRadius: RADIUS.card, overflow: "hidden" },
  hairline: { height: StyleSheet.hairlineWidth, marginLeft: SPACE.lg },
  tile: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: SPACE.md,
    minHeight: 52,
    paddingHorizontal: SPACE.lg,
    paddingVertical: SPACE.sm,
  },
  choice: { minHeight: 60 },
  rowText: { flex: 1, minWidth: 0 },
  value: { flexShrink: 1, maxWidth: "55%" },
  check: { width: 22, alignItems: "center" },
  field: { paddingHorizontal: SPACE.lg, paddingVertical: 10, gap: 6 },
  input: {
    fontSize: 16,
    minHeight: 44,
    borderRadius: RADIUS.control,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: SPACE.md,
    paddingVertical: 10,
  },
  mono: { fontFamily: MONO, fontSize: 14 },
  multiline: { minHeight: 88, textAlignVertical: "top" },
  problem: { paddingHorizontal: 32, paddingTop: SPACE.sm },
  status: { flexDirection: "row", alignItems: "center", gap: 6 },
  dot: { width: 8, height: 8, borderRadius: 4 },
});
