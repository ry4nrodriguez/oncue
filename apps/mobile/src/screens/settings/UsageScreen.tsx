/**
 * Settings, Usage: what the workspace spent over a range of days, as the
 * web's Usage section shows it (record 03, "Usage"): totals, then one row
 * per day, model, harness, or session, each with its estimated cost. A
 * session's row opens the session. The words come from `@oncue/client`.
 */
import {
  costText,
  DEFAULT_USAGE_DAYS,
  estimateNotes,
  historyNote,
  lastDays,
  rowLabel,
  runsText,
  sandboxText,
  tokensIn,
  tokensOut,
  tokensText,
  USAGE_GROUP_LABELS,
  USAGE_GROUPS,
  USAGE_RANGE_CHOICES,
  type UsageGroup,
  type UsageReport,
  type UsageRow,
} from "@oncue/client";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { readUsage } from "../../api/usage";
import { useServices } from "../../services";
import {
  ChoiceRow,
  Group,
  GroupFoot,
  GroupLabel,
  Problem,
  Row,
  SettingsPage,
  useLoaded,
} from "./parts";

/** A row's quiet second line: what it called and used, with its runs and sandbox time where they count. */
export function usageDetail(row: UsageRow): string {
  const parts = [
    runsText(row),
    `${row.calls.toLocaleString("en-US")} ${row.calls === 1 ? "call" : "calls"}`,
    `${tokensText(tokensIn(row))} in`,
    `${tokensText(tokensOut(row))} out`,
    row.sandboxSeconds === null ? null : `${sandboxText(row)} sandbox`,
  ];
  return parts.filter((part): part is string => part !== null).join(" · ");
}

function Totals({ report }: { report: UsageReport }) {
  const totals = report.totals;
  return (
    <Group testID="usage-totals">
      <Row label="Estimated cost" value={costText(totals)} />
      <Row label="Tokens in" value={tokensText(tokensIn(totals))} />
      <Row label="Tokens out" value={tokensText(tokensOut(totals))} />
      <Row label="Model calls" value={totals.calls.toLocaleString("en-US")} />
      <Row label="Sandbox time" value={sandboxText(totals)} />
    </Group>
  );
}

export function UsageScreen(props: { readonly now?: () => Date }) {
  const { api } = useServices();
  const router = useRouter();
  const now = props.now ?? (() => new Date());
  const [days, setDays] = useState(DEFAULT_USAGE_DAYS);
  const [group, setGroup] = useState<UsageGroup>("day");
  const usage = useLoaded(() => readUsage(api, lastDays(days, now()), group));
  const today = now().toISOString().slice(0, 10);

  // A new range or grouping is read at once; the first read is the page's own on opening.
  const chosen = useRef(`${days}:${group}`);
  useEffect(() => {
    const key = `${days}:${group}`;
    if (chosen.current !== key) {
      chosen.current = key;
      usage.reload();
    }
  }, [days, group, usage.reload]);

  const result = usage.result;
  const report = result?.kind === "read" ? result.report : null;
  return (
    <SettingsPage
      title="Usage"
      backLabel="Back to settings"
      refreshing={false}
      onRefresh={usage.reload}
    >
      <GroupLabel>Range</GroupLabel>
      <Group testID="usage-range">
        {USAGE_RANGE_CHOICES.map((choice) => (
          <ChoiceRow
            key={choice.days}
            label={`Last ${choice.label}`}
            chosen={choice.days === days}
            onPress={() => setDays(choice.days)}
            testID={`usage-range-${choice.days}`}
          />
        ))}
      </Group>

      {result === null || result.kind === "read" ? null : (
        <Problem>
          {result.kind === "denied"
            ? "You are not allowed to read this workspace's usage."
            : "OnCue couldn't read your usage. Pull down to try again."}
        </Problem>
      )}

      {report === null ? null : (
        <>
          <GroupLabel>Totals</GroupLabel>
          <Totals report={report} />
        </>
      )}

      <GroupLabel>Show</GroupLabel>
      <Group testID="usage-group">
        {USAGE_GROUPS.map((value) => (
          <ChoiceRow
            key={value}
            label={USAGE_GROUP_LABELS[value]}
            chosen={value === group}
            onPress={() => setGroup(value)}
            testID={`usage-group-${value}`}
          />
        ))}
      </Group>

      {report === null ? null : report.rows.length === 0 ? (
        <GroupFoot>Nothing recorded in this range.</GroupFoot>
      ) : (
        <Group testID="usage-rows">
          {report.rows.map((row) => (
            <Row
              key={row.key}
              label={rowLabel(row, report.group, today)}
              detail={usageDetail(row)}
              value={costText(row)}
              {...(report.group === "session" && row.sessionId !== null && row.sessionState !== null
                ? {
                    onPress: () =>
                      router.push({
                        pathname: "/sessions/[id]",
                        params: { id: row.sessionId as string, title: row.title ?? "Session" },
                      }),
                  }
                : {})}
              testID={`usage-row-${row.key}`}
            />
          ))}
        </Group>
      )}

      {report === null ? null : (
        <GroupFoot>
          {[
            ...(report.truncated ? ["Only the costliest sessions are listed."] : []),
            ...estimateNotes(report),
            historyNote(report, today),
          ].join(" ")}
        </GroupFoot>
      )}
    </SettingsPage>
  );
}
