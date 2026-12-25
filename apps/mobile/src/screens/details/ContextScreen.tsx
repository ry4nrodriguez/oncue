/**
 * Context (record 13, "Context meter"): how full the model's window is, the
 * parts that fill it, and the session's estimated cost, from the client
 * package's `contextMeterOf`, so every number is the browser's: exact or
 * absent, never guessed. The catalog for the window and the prices comes
 * from `GET /api/me`.
 */
import {
  CATEGORY_LABELS,
  type CategoryId,
  type ContextMeterView,
  catalogOfConnections,
  catalogWithRetired,
  compactTokens,
  contextMeterOf,
  displayModelName,
  formatUsd,
  type ModelCatalog,
  percentUsed,
  type StoredCost,
  shortModelName,
} from "@oncue/client";
import { useStoredCost } from "@oncue/client/react";
import type { SessionView } from "@oncue/protocol";
import { useCallback, useEffect, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { Circle, Svg, Text as SvgText } from "react-native-svg";
import { readMe } from "../../api/routes";
import { fetchSessionCost } from "../../api/sessions";
import { useServices } from "../../services";
import { useTheme } from "../../theme/theme";
import { SPACE } from "../../theme/tokens";
import { Icon } from "../../ui/Icon";
import { Text } from "../../ui/Text";
import { DetailSession, type SessionDetail } from "./DetailSession";
import { DetailSheet, Group, GroupRow, Note } from "./parts";

/** One colour per part, the same in both themes, as the design's bar draws them. */
export const PART_COLOURS: Readonly<Record<CategoryId, string>> = {
  conversation: "#2f6fed",
  system: "#8b5cf6",
  tools: "#0f9488",
  oncueTools: "#d97706",
};

/** The design's order: the conversation first, then what OnCue and the harness add. */
const PART_ORDER: readonly CategoryId[] = ["conversation", "system", "tools", "oncueTools"];

/** Why there is no breakdown, in the browser's words; null when there is one. */
export function breakdownNote(meter: ContextMeterView): string | null {
  switch (meter.breakdown.kind) {
    case "exact":
      return null;
    case "pending":
      return "Breakdown appears after the next answer.";
    case "unavailable":
      return "Breakdown unavailable for now.";
    case "unsupported":
      return "A breakdown isn't available for this provider.";
    case "none":
      return meter.used === null ? null : "No breakdown for this answer.";
  }
}

/** "Opus 5.5 · High": the model that reads the conversation next, and its effort. */
export function modelLine(view: SessionView, catalog: ModelCatalog | undefined): string | null {
  const model = view.run?.model ?? null;
  if (model === null) {
    return null;
  }
  const spec = catalog?.[model.provider as keyof ModelCatalog]?.find(
    (entry) => entry.modelId === model.modelId,
  );
  const name = spec === undefined ? displayModelName(model.modelId) : shortModelName(spec.name);
  const effort = model.effort ?? null;
  return effort === null ? name : `${name} · ${effort.charAt(0).toUpperCase()}${effort.slice(1)}`;
}

function useCatalog(): ModelCatalog | undefined {
  const services = useServices();
  const [catalog, setCatalog] = useState<ModelCatalog | undefined>(undefined);
  useEffect(() => {
    let current = true;
    void readMe(services.api).then((me) => {
      if (!current || me.kind !== "allowed") {
        return;
      }
      const setup = me.setup;
      if (setup.kind === "ready") {
        // Retired models ride along: the meter prices old usage, and never offers a model.
        setCatalog(
          catalogWithRetired(
            setup.catalog ?? catalogOfConnections(setup.modelConnections),
            setup.retiredModels,
          ),
        );
      } else if (setup.kind === "connect_modal") {
        setCatalog(catalogOfConnections(setup.modelConnections));
      }
    });
    return () => {
      current = false;
    };
  }, [services]);
  return catalog;
}

function BigRing(props: { readonly percent: number | null }) {
  const { colors } = useTheme();
  const radius = 32;
  const length = 2 * Math.PI * radius;
  const share = (props.percent ?? 0) / 100;
  return (
    <Svg
      width={76}
      height={76}
      viewBox="0 0 76 76"
      accessibilityLabel={
        props.percent === null
          ? "Context not measured yet"
          : `${props.percent}% of the context window used`
      }
    >
      <Circle cx={38} cy={38} r={radius} fill="none" stroke={colors.surface2} strokeWidth={7} />
      <Circle
        cx={38}
        cy={38}
        r={radius}
        fill="none"
        stroke={colors.text}
        strokeWidth={7}
        strokeLinecap="round"
        strokeDasharray={`${(share * length).toFixed(1)} ${length.toFixed(1)}`}
        transform="rotate(-90 38 38)"
      />
      <SvgText x={38} y={44} textAnchor="middle" fontSize={18} fontWeight="700" fill={colors.text}>
        {props.percent === null ? "—" : `${props.percent}%`}
      </SvgText>
    </Svg>
  );
}

export function ContextBody(props: {
  readonly detail: SessionDetail;
  readonly catalog: ModelCatalog | undefined;
  /** The broker's stored cost, which replaces the estimate once read. */
  readonly stored?: StoredCost | null;
}) {
  const { view } = props.detail;
  const { colors } = useTheme();
  const meter = contextMeterOf(view, props.catalog, null, props.stored ?? null);
  const percent =
    meter.used === null || meter.window === null ? null : percentUsed(meter.used, meter.window);
  const parts =
    meter.breakdown.kind === "exact"
      ? [...meter.breakdown.categories].sort(
          (a, b) => PART_ORDER.indexOf(a.id) - PART_ORDER.indexOf(b.id),
        )
      : [];
  const note =
    meter.note?.kind === "compacted"
      ? `The agent compacted its conversation from ${compactTokens(meter.note.from)} to ${compactTokens(meter.note.to)}.`
      : meter.note?.kind === "fresh_after_resume"
        ? "This sandbox's conversation started over from the session's summary."
        : null;
  const compacts =
    meter.compactsAt !== null && meter.used !== null && meter.compactsAt > meter.used
      ? `${compactTokens(meter.compactsAt - meter.used)} until auto-compact`
      : null;

  return (
    <DetailSheet
      sessionId={props.detail.sessionId}
      title="Context"
      subtitle={modelLine(view, props.catalog) ?? undefined}
    >
      <ScrollView style={styles.bleed} contentContainerStyle={styles.scroll}>
        <View style={styles.big}>
          <BigRing percent={percent} />
          <View style={styles.grow}>
            <Text variant="nav" style={styles.size} testID="context-size">
              {meter.used === null
                ? "Nothing yet"
                : meter.window === null
                  ? compactTokens(meter.used)
                  : `${compactTokens(meter.used)} of ${compactTokens(meter.window)}`}
            </Text>
            <Text variant="sub" tone="muted">
              {meter.used === null
                ? "The window fills from the first answer."
                : "tokens in this sandbox"}
            </Text>
          </View>
        </View>

        {meter.window !== null && parts.length > 0 ? (
          <View style={styles.meterPad}>
            <View
              style={[styles.meter, { backgroundColor: colors.surface2 }]}
              accessibilityLabel="Context by part"
            >
              {parts.map((part) => (
                <View
                  key={part.id}
                  style={{
                    width: `${Math.min(100, (part.tokens / (meter.window ?? 1)) * 100)}%`,
                    backgroundColor: PART_COLOURS[part.id],
                  }}
                />
              ))}
            </View>
          </View>
        ) : null}
        <Note>{breakdownNote(meter)}</Note>

        {parts.length === 0 ? null : (
          <View style={styles.gap}>
            <Group testID="context-parts">
              {parts.map((part, index) => (
                <GroupRow key={part.id} last={index === parts.length - 1}>
                  <View style={[styles.square, { backgroundColor: PART_COLOURS[part.id] }]} />
                  <Text variant="callout" style={styles.grow}>
                    {part.id === "oncueTools" ? "OnCue" : CATEGORY_LABELS[part.id]}
                  </Text>
                  <Text variant="callout" tone="muted" style={styles.number}>
                    {compactTokens(part.tokens)}
                  </Text>
                </GroupRow>
              ))}
            </Group>
          </View>
        )}

        <View style={styles.gap}>
          <Group>
            <GroupRow last>
              <Icon name="key" size="sm" color={colors.muted} />
              <Text variant="callout" style={styles.grow}>
                This session
              </Text>
              <Text variant="callout" tone="muted" style={styles.number} testID="context-cost">
                {meter.costUsd === null ? "No estimate" : formatUsd(meter.costUsd)}
              </Text>
            </GroupRow>
          </Group>
        </View>
        <Note>{meter.costUsd === null ? null : costNote(meter)}</Note>
        <Note>{note}</Note>
        <Note>{compacts}</Note>
      </ScrollView>
    </DetailSheet>
  );
}

/** What the cost figure is: stored per call, or this phone's estimate, and what it leaves out. */
export function costNote(meter: ContextMeterView): string {
  const low = meter.costLow || meter.costPartial ? ", and it runs low" : "";
  const estimated = meter.costEstimatedCalls;
  const earlier =
    estimated === 0
      ? ""
      : estimated === 1
        ? " One call from before costs were stored is estimated."
        : ` ${estimated} calls from before costs were stored are estimated.`;
  return meter.costStored
    ? `Model tokens at list prices, each call priced when it ended${low}.${earlier} Modal's compute is not in it, and the provider's bill is the record.`
    : `An estimate of model tokens at list prices${low}. Modal's compute is not in it, and the provider's bill is the record.`;
}

/** The body with the stored cost, read again each time the ledger moves. */
export function ContextWithCost(props: {
  readonly detail: SessionDetail;
  readonly catalog: ModelCatalog | undefined;
}) {
  const services = useServices();
  const fetchCost = useCallback(
    (sessionId: string) => fetchSessionCost(services.api, sessionId),
    [services.api],
  );
  const stored = useStoredCost(fetchCost, props.detail.sessionId, props.detail.view.usage);
  return <ContextBody detail={props.detail} catalog={props.catalog} stored={stored} />;
}

export function ContextScreen(props: { readonly sessionId: string }) {
  const catalog = useCatalog();
  return (
    <DetailSession sessionId={props.sessionId}>
      {(detail) => <ContextWithCost detail={detail} catalog={catalog} />}
    </DetailSession>
  );
}

const styles = StyleSheet.create({
  bleed: { marginHorizontal: -SPACE.lg },
  scroll: { paddingBottom: 40 },
  big: {
    flexDirection: "row",
    alignItems: "center",
    gap: 18,
    paddingTop: 6,
    paddingHorizontal: SPACE.xl,
    paddingBottom: 20,
  },
  grow: { flex: 1, minWidth: 0 },
  size: { fontSize: 20, fontVariant: ["tabular-nums"] },
  meterPad: { paddingHorizontal: SPACE.xl, paddingBottom: 6 },
  meter: { height: 10, borderRadius: 5, flexDirection: "row", overflow: "hidden", gap: 2 },
  gap: { marginTop: 14 },
  square: { width: 10, height: 10, borderRadius: 3 },
  number: { fontVariant: ["tabular-nums"] },
});
