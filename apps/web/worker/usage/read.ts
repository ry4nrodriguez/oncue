// Reads a workspace's usage for a range of UTC days (record 03, "Usage"):
// the day tables by their key's prefix for the totals and the day, model,
// and harness views, and the per-run and per-span rows through their
// `(workspace_id, day)` indexes only for the per-session view. Every query
// names the workspace, so a caller reads its own workspace's rows only.

import { type CostEstimate, estimateCost, PRICES_READ_ON } from "./price";

export const USAGE_GROUPS = ["day", "model", "harness", "session"] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];

/** The longest range one request may ask for, which bounds the rows it reads. */
export const MAX_RANGE_DAYS = 366;
/** The range a request that names none gets: the last 30 days, today included. */
export const DEFAULT_RANGE_DAYS = 30;
/** The most sessions one answer lists, the costliest first. */
export const MAX_SESSION_ROWS = 500;

export interface UsageRange {
  /** The first UTC day, `YYYY-MM-DD`. */
  readonly from: string;
  /** The last UTC day, included. */
  readonly to: string;
}

export interface UsageFigures {
  /**
   * Runs, where a run is counted once: by model, and by session. `null` by
   * day, by harness, and in the totals, where a run that called two models
   * would count twice.
   */
  readonly runs: number | null;
  readonly calls: number;
  readonly interruptedCalls: number;
  readonly longContextCalls: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  /** At list prices; `null` when nothing in it had a price. */
  readonly estimatedUsd: number | null;
  /** Some calls were to a model with no listed price, and are not in the estimate. */
  readonly unpriced: boolean;
  /** One-hour cache writes were priced at the short write's price, so the estimate is low. */
  readonly costLow: boolean;
  /** Some calls were past a provider's long-context line, where list prices rise. */
  readonly longContext: boolean;
  /** Sandbox time, where it can be told apart: by day, by session, and in the totals. */
  readonly sandboxSeconds: number | null;
  readonly sandboxSpans: number | null;
}

export interface UsageRow extends UsageFigures {
  /** The day, `provider/model`, the harness, or the session id. */
  readonly key: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly modelName?: string | null;
  readonly runtimeId?: string;
  readonly sessionId?: string;
  readonly title?: string | null;
  /** `null` for a session whose index row is gone. */
  readonly sessionState?: "active" | "archived" | null;
}

export interface UsageReport {
  readonly from: string;
  readonly to: string;
  readonly group: UsageGroup;
  readonly pricesReadOn: typeof PRICES_READ_ON;
  /**
   * The first day this workspace has any usage recorded, or `null`. Sessions
   * from before usage was recorded have none, so a view says where it starts.
   */
  readonly recordedSince: string | null;
  readonly totals: UsageFigures;
  readonly rows: readonly UsageRow[];
  /** More sessions had usage than `MAX_SESSION_ROWS`; the cheapest were left out. */
  readonly truncated: boolean;
}

export type UsageQuery =
  | { readonly kind: "query"; readonly range: UsageRange; readonly group: UsageGroup }
  | { readonly kind: "invalid"; readonly error: string };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function dayMs(day: string): number | null {
  if (!DAY.test(day)) {
    return null;
  }
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  // `Date.parse` rolls 2026-02-30 over to March; a real day reads back as itself.
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== day ? null : ms;
}

/** The range and grouping a request asks for, or why it cannot be read. */
export function parseUsageQuery(url: URL, now: Date): UsageQuery {
  const group = url.searchParams.get("group") ?? "day";
  if (!(USAGE_GROUPS as readonly string[]).includes(group)) {
    return { kind: "invalid", error: "group must be day, model, harness, or session" };
  }
  const today = now.toISOString().slice(0, 10);
  const to = url.searchParams.get("to") ?? today;
  const toMs = dayMs(to);
  if (toMs === null) {
    return { kind: "invalid", error: "to must be a day, YYYY-MM-DD" };
  }
  const from =
    url.searchParams.get("from") ??
    new Date(toMs - (DEFAULT_RANGE_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  const fromMs = dayMs(from);
  if (fromMs === null) {
    return { kind: "invalid", error: "from must be a day, YYYY-MM-DD" };
  }
  if (fromMs > toMs) {
    return { kind: "invalid", error: "from must not be after to" };
  }
  if ((toMs - fromMs) / DAY_MS + 1 > MAX_RANGE_DAYS) {
    return { kind: "invalid", error: `a range is at most ${MAX_RANGE_DAYS} days` };
  }
  return { kind: "query", range: { from, to }, group: group as UsageGroup };
}

const COUNT_COLUMNS = [
  "calls",
  "interrupted_calls",
  "long_context_calls",
  "input_tokens",
  "cached_input_tokens",
  "cache_write_tokens",
  "cache_write_1h_tokens",
  "output_tokens",
  "reasoning_tokens",
] as const;
type CountColumn = (typeof COUNT_COLUMNS)[number];
type Counts = Record<CountColumn, number>;

const SUMS = COUNT_COLUMNS.map((column) => `SUM(${column}) AS ${column}`).join(", ");

interface DayRow extends Counts {
  readonly day: string;
  readonly provider: string;
  readonly model_id: string;
  readonly runtime_id: string;
  readonly runs: number;
}

interface SandboxDayRow {
  readonly day: string;
  readonly spans: number;
  readonly seconds: number;
}

interface SessionModelRow extends Counts {
  readonly session_id: string;
  readonly provider: string;
  readonly model_id: string;
  readonly title: string | null;
  readonly state: string | null;
}

interface SessionRunsRow {
  readonly session_id: string;
  readonly runs: number;
}

interface SessionSandboxRow {
  readonly session_id: string;
  readonly spans: number;
  readonly seconds: number;
}

/** Adds counts and their estimate up, model by model, so each is priced at its own model's prices. */
class Tally {
  readonly counts: Counts = {
    calls: 0,
    interrupted_calls: 0,
    long_context_calls: 0,
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
    cache_write_1h_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
  };
  runs: number | null = null;
  sandboxSeconds: number | null = null;
  sandboxSpans: number | null = null;
  private usd = 0;
  private priced = false;
  private unpriced = false;
  private low = false;
  private longContext = false;

  add(provider: string, modelId: string, row: Counts): CostEstimate {
    for (const column of COUNT_COLUMNS) {
      this.counts[column] += row[column];
    }
    const estimate = estimateCost(provider, modelId, {
      inputTokens: row.input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      cacheWrite1hTokens: row.cache_write_1h_tokens,
      outputTokens: row.output_tokens,
      reasoningTokens: row.reasoning_tokens,
      longContextCalls: row.long_context_calls,
    });
    if (estimate.usd === null) {
      this.unpriced ||= row.calls > 0;
    } else {
      this.usd += estimate.usd;
      this.priced = true;
    }
    this.low ||= estimate.oneHourAtShortPrice;
    this.longContext ||= estimate.longContext;
    return estimate;
  }

  addSandbox(spans: number, seconds: number): void {
    this.sandboxSpans = (this.sandboxSpans ?? 0) + spans;
    this.sandboxSeconds = (this.sandboxSeconds ?? 0) + seconds;
  }

  figures(): UsageFigures {
    const c = this.counts;
    return {
      runs: this.runs,
      calls: c.calls,
      interruptedCalls: c.interrupted_calls,
      longContextCalls: c.long_context_calls,
      inputTokens: c.input_tokens,
      cachedInputTokens: c.cached_input_tokens,
      cacheWriteTokens: c.cache_write_tokens,
      cacheWrite1hTokens: c.cache_write_1h_tokens,
      outputTokens: c.output_tokens,
      reasoningTokens: c.reasoning_tokens,
      // Nothing to price is a cost of nothing; only calls to unpriced models are unknown.
      estimatedUsd: this.priced || !this.unpriced ? this.usd : null,
      unpriced: this.unpriced,
      costLow: this.low,
      longContext: this.longContext,
      sandboxSeconds: this.sandboxSeconds,
      sandboxSpans: this.sandboxSpans,
    };
  }
}

/** A view's tally for a key; `withSandbox` where sandbox time can be told apart, so none reads as nothing. */
function tallyOf<K>(tallies: Map<K, Tally>, key: K, withSandbox: boolean): Tally {
  let tally = tallies.get(key);
  if (tally === undefined) {
    tally = new Tally();
    if (withSandbox) {
      tally.addSandbox(0, 0);
    }
    tallies.set(key, tally);
  }
  return tally;
}

const RANGE = "workspace_id = ?1 AND day >= ?2 AND day <= ?3";

/** The day tables' rows in the range, by key prefix: a few hundred for 90 days. */
const DAY_ROWS = `SELECT day, provider, model_id, runtime_id, runs, ${COUNT_COLUMNS.join(", ")}
  FROM usage_day WHERE ${RANGE}`;
const SANDBOX_DAY_ROWS = `SELECT day, spans, seconds FROM usage_sandbox_day WHERE ${RANGE}`;

/** Each table's first day by its key's prefix: one row each. */
const RECORDED_SINCE = `SELECT MIN(first) AS first FROM (
  SELECT MIN(day) AS first FROM usage_day WHERE workspace_id = ?1
  UNION ALL
  SELECT MIN(day) AS first FROM usage_sandbox_day WHERE workspace_id = ?1)`;

/**
 * The range's runs, summed per session and model through the workspace and
 * day index, with each session's title from its own index row.
 */
const SESSION_MODEL_ROWS = `SELECT g.*, si.title AS title, si.state AS state
  FROM (SELECT session_id, provider, model_id, ${SUMS}
          FROM usage_run INDEXED BY idx_usage_run_workspace_day
         WHERE ${RANGE}
         GROUP BY session_id, provider, model_id) AS g
  LEFT JOIN session_index AS si ON si.session_id = g.session_id AND si.workspace_id = ?1`;

/** Each session's runs, counted once whatever models they called. */
const SESSION_RUNS = `SELECT session_id, COUNT(DISTINCT run_id) AS runs
  FROM usage_run INDEXED BY idx_usage_run_workspace_day
 WHERE ${RANGE} GROUP BY session_id`;

const SESSION_SANDBOX = `SELECT session_id, COUNT(*) AS spans, SUM(seconds) AS seconds
  FROM usage_sandbox_span INDEXED BY idx_usage_sandbox_span_workspace_day
 WHERE ${RANGE} GROUP BY session_id`;

function listedState(state: string | null): "active" | "archived" | null {
  return state === "active" || state === "archived" ? state : null;
}

function byCostThenCalls(a: UsageRow, b: UsageRow): number {
  return (
    (b.estimatedUsd ?? 0) - (a.estimatedUsd ?? 0) || b.calls - a.calls || a.key.localeCompare(b.key)
  );
}

/** One D1 batch: the day tables always, the run and span rows only for the per-session view. */
export async function readUsage(
  db: D1Database,
  workspaceId: string,
  range: UsageRange,
  group: UsageGroup,
): Promise<UsageReport> {
  const bounds = [workspaceId, range.from, range.to];
  const statements = [
    db.prepare(DAY_ROWS).bind(...bounds),
    db.prepare(SANDBOX_DAY_ROWS).bind(...bounds),
    db.prepare(RECORDED_SINCE).bind(workspaceId),
  ];
  if (group === "session") {
    statements.push(
      db.prepare(SESSION_MODEL_ROWS).bind(...bounds),
      db.prepare(SESSION_RUNS).bind(...bounds),
      db.prepare(SESSION_SANDBOX).bind(...bounds),
    );
  }
  // D1 answers a batch with one result per statement, in order; the last
  // three are there only for the per-session view, which alone reads them.
  const [dayRows, sandboxDays, firstDays, models, runs, sandboxes] = (
    await db.batch(statements)
  ).map((result) => result.results) as [
    DayRow[],
    SandboxDayRow[],
    { first: string | null }[],
    SessionModelRow[],
    SessionRunsRow[],
    SessionSandboxRow[],
  ];
  // MIN over no rows is one row holding NULL.
  const recordedSince = (firstDays[0] as { first: string | null }).first;

  const totals = new Tally();
  totals.addSandbox(0, 0);
  for (const row of dayRows) {
    totals.add(row.provider, row.model_id, row);
  }
  for (const row of sandboxDays) {
    totals.addSandbox(row.spans, row.seconds);
  }

  let rows: UsageRow[];
  let truncated = false;
  switch (group) {
    case "day": {
      const tallies = new Map<string, Tally>();
      for (const row of dayRows) {
        tallyOf(tallies, row.day, true).add(row.provider, row.model_id, row);
      }
      for (const row of sandboxDays) {
        tallyOf(tallies, row.day, true).addSandbox(row.spans, row.seconds);
      }
      rows = [...tallies.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, tally]) => ({ key: day, ...tally.figures() }));
      break;
    }
    case "model": {
      const tallies = new Map<
        string,
        { provider: string; modelId: string; tally: Tally; name: string | null; runs: number }
      >();
      for (const row of dayRows) {
        const key = `${row.provider}/${row.model_id}`;
        let entry = tallies.get(key);
        if (entry === undefined) {
          entry = {
            provider: row.provider,
            modelId: row.model_id,
            tally: new Tally(),
            name: null,
            runs: 0,
          };
          tallies.set(key, entry);
        }
        entry.name = entry.tally.add(row.provider, row.model_id, row).modelName;
        entry.runs += row.runs;
      }
      rows = [...tallies.entries()]
        .map(([key, entry]) => ({
          key,
          provider: entry.provider,
          modelId: entry.modelId,
          modelName: entry.name,
          ...entry.tally.figures(),
          runs: entry.runs,
        }))
        .sort(byCostThenCalls);
      break;
    }
    case "harness": {
      const tallies = new Map<string, Tally>();
      for (const row of dayRows) {
        tallyOf(tallies, row.runtime_id, false).add(row.provider, row.model_id, row);
      }
      rows = [...tallies.entries()]
        .map(([runtimeId, tally]) => ({ key: runtimeId, runtimeId, ...tally.figures() }))
        .sort(byCostThenCalls);
      break;
    }
    case "session": {
      const sessions = new Map<
        string,
        { tally: Tally; title: string | null; state: string | null }
      >();
      const entryOf = (sessionId: string) => {
        let entry = sessions.get(sessionId);
        if (entry === undefined) {
          entry = { tally: new Tally(), title: null, state: null };
          entry.tally.addSandbox(0, 0);
          sessions.set(sessionId, entry);
        }
        return entry;
      };
      for (const row of models) {
        const entry = entryOf(row.session_id);
        entry.tally.add(row.provider, row.model_id, row);
        entry.title = row.title;
        entry.state = row.state;
      }
      for (const row of runs) {
        entryOf(row.session_id).tally.runs = row.runs;
      }
      for (const row of sandboxes) {
        entryOf(row.session_id).tally.addSandbox(row.spans, row.seconds);
      }
      const all = [...sessions.entries()]
        .map(([sessionId, entry]) => ({
          key: sessionId,
          sessionId,
          title: entry.title,
          sessionState: listedState(entry.state),
          ...entry.tally.figures(),
        }))
        .sort(byCostThenCalls);
      truncated = all.length > MAX_SESSION_ROWS;
      rows = all.slice(0, MAX_SESSION_ROWS);
      break;
    }
  }

  return {
    from: range.from,
    to: range.to,
    group,
    pricesReadOn: PRICES_READ_ON,
    recordedSince,
    totals: totals.figures(),
    rows,
    truncated,
  };
}
