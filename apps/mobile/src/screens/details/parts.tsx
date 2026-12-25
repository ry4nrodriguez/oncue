/**
 * The small pieces the session-details sheets share: the sheet itself closed
 * by the back gesture's route, grouped rows, section labels, the added and
 * removed counts, a footer of buttons, and a line under a button that says
 * why it is off or what went wrong.
 */
import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useTheme } from "../../theme/theme";
import { RADIUS, SPACE } from "../../theme/tokens";
import { Sheet } from "../../ui/Sheet";
import { Text, type Tone } from "../../ui/Text";
import { useInsets } from "../../ui/TopBar";

/** Closes the sheet: back to whatever is under it, or the session when it was opened alone. */
export function useClose(sessionId: string): () => void {
  const router = useRouter();
  return () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace({ pathname: "/sessions/[id]", params: { id: sessionId } });
    }
  };
}

export function DetailSheet(props: {
  readonly sessionId: string;
  readonly title: string;
  readonly subtitle?: ReactNode;
  readonly children?: ReactNode;
}) {
  const close = useClose(props.sessionId);
  return (
    <Sheet title={props.title} subtitle={props.subtitle} onClose={close}>
      {props.children}
    </Sheet>
  );
}

/** "+72 −3", each count in its own colour and a sign, so colour is never the only signal. */
export function Counts(props: {
  readonly additions: number;
  readonly deletions: number;
  readonly variant?: "sub" | "callout";
}) {
  const variant = props.variant ?? "sub";
  return (
    <Text
      variant={variant}
      accessibilityLabel={`${props.additions} added, ${props.deletions} removed`}
    >
      <Text variant={variant} tone="positive">{`+${props.additions}`}</Text>
      <Text variant={variant}> </Text>
      <Text variant={variant} tone="danger">{`−${props.deletions}`}</Text>
    </Text>
  );
}

/** The quiet label over a group: "GitHub checks", "Details". */
export function GroupLabel(props: { readonly children: string }) {
  return (
    <Text variant="sub" tone="muted" style={styles.groupLabel} accessibilityRole="header">
      {props.children}
    </Text>
  );
}

/** A rounded grey group of rows with hairlines between them. */
export function Group(props: { readonly children: ReactNode; readonly testID?: string }) {
  const { colors } = useTheme();
  return (
    <View style={[styles.group, { backgroundColor: colors.grouped }]} testID={props.testID}>
      {props.children}
    </View>
  );
}

export function GroupRow(props: {
  readonly children: ReactNode;
  readonly last?: boolean;
  readonly testID?: string;
}) {
  const { colors } = useTheme();
  return (
    <View
      style={[
        styles.groupRow,
        props.last
          ? null
          : { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.line },
      ]}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

/** A bar of one or two buttons pinned under a sheet's list. */
export function Footer(props: { readonly children: ReactNode }) {
  const { colors } = useTheme();
  const insets = useInsets();
  return (
    <View
      style={[
        styles.footer,
        { borderColor: colors.line, backgroundColor: colors.bg, paddingBottom: insets.bottom + 12 },
      ]}
    >
      {props.children}
    </View>
  );
}

/** One sentence under a control: why it is off, or what the object said. */
export function Note(props: {
  readonly children: string | null;
  readonly tone?: Tone;
  readonly testID?: string;
}) {
  if (props.children === null) {
    return null;
  }
  return (
    <Text
      variant="sub"
      tone={props.tone ?? "muted"}
      style={styles.note}
      testID={props.testID}
      accessibilityRole={props.tone === "danger" ? "alert" : undefined}
    >
      {props.children}
    </Text>
  );
}

/** The design's small spinner, for a row still running. */
export function Spinner() {
  const { colors } = useTheme();
  return <ActivityIndicator size="small" color={colors.muted} />;
}

/** A section heading inside a sheet, with an optional count: "Running 2". */
export function Section(props: { readonly title: string; readonly count?: number }) {
  const { colors } = useTheme();
  return (
    <View style={styles.section} accessibilityRole="header">
      <Text variant="callout" strong>
        {props.title}
      </Text>
      {props.count === undefined ? null : (
        <View style={[styles.count, { backgroundColor: colors.surface2 }]}>
          <Text variant="caption" tone="muted" style={styles.countText}>
            {String(props.count)}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  groupLabel: { paddingTop: 22, paddingHorizontal: 32, paddingBottom: 8, fontWeight: "500" },
  group: { marginHorizontal: SPACE.lg, borderRadius: RADIUS.card, overflow: "hidden" },
  groupRow: {
    minHeight: 48,
    paddingHorizontal: SPACE.lg,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  footer: {
    flexDirection: "row",
    gap: 10,
    paddingTop: 12,
    paddingHorizontal: SPACE.lg,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  note: { paddingHorizontal: SPACE.xl, paddingTop: 6 },
  section: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingTop: 18,
    paddingHorizontal: SPACE.xl,
    paddingBottom: 6,
  },
  count: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 6,
    borderRadius: 10,
    justifyContent: "center",
  },
  countText: { textAlign: "center", fontVariant: ["tabular-nums"] },
});
