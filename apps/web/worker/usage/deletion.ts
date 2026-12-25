// A deleted session's usage (records 03 and 19): its run and sandbox rows go,
// and its share leaves the day tables, so the totals a person sees are the sum
// of the sessions they still have. Run in the deletion job's D1 batch, in this
// order, so the shares are read before the rows that hold them are removed.
// Every statement is matched on the session and the workspace the request was
// authorized for, and each is safe to repeat: once the rows are gone the
// subtractions find nothing.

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

const SUBTRACT_RUNS = `
  UPDATE usage_day
     SET runs = usage_day.runs - share.runs,
         ${COUNT_COLUMNS.map((column) => `${column} = usage_day.${column} - share.${column}`).join(",\n         ")}
    FROM (SELECT day, provider, model_id, runtime_id, COUNT(*) AS runs,
                 ${COUNT_COLUMNS.map((column) => `SUM(${column}) AS ${column}`).join(", ")}
            FROM usage_run
           WHERE session_id = ?1 AND workspace_id = ?2
           GROUP BY day, provider, model_id, runtime_id) AS share
   WHERE usage_day.workspace_id = ?2 AND usage_day.day = share.day
     AND usage_day.provider = share.provider AND usage_day.model_id = share.model_id
     AND usage_day.runtime_id = share.runtime_id`;

/** A day row with no run left in it is gone, read only on the days the session had. */
const DROP_EMPTY_DAYS = `
  DELETE FROM usage_day
   WHERE workspace_id = ?2 AND runs <= 0
     AND day IN (SELECT day FROM usage_run WHERE session_id = ?1 AND workspace_id = ?2)`;

const SUBTRACT_SPANS = `
  UPDATE usage_sandbox_day
     SET spans = usage_sandbox_day.spans - share.spans,
         seconds = usage_sandbox_day.seconds - share.seconds
    FROM (SELECT day, COUNT(*) AS spans, SUM(seconds) AS seconds
            FROM usage_sandbox_span
           WHERE session_id = ?1 AND workspace_id = ?2
           GROUP BY day) AS share
   WHERE usage_sandbox_day.workspace_id = ?2 AND usage_sandbox_day.day = share.day`;

const DROP_EMPTY_SPAN_DAYS = `
  DELETE FROM usage_sandbox_day
   WHERE workspace_id = ?2 AND spans <= 0
     AND day IN (SELECT day FROM usage_sandbox_span WHERE session_id = ?1 AND workspace_id = ?2)`;

export function usageDeletionStatements(
  db: D1Database,
  sessionId: string,
  workspaceId: string,
): D1PreparedStatement[] {
  return [
    SUBTRACT_RUNS,
    DROP_EMPTY_DAYS,
    "DELETE FROM usage_run WHERE session_id = ?1 AND workspace_id = ?2",
    SUBTRACT_SPANS,
    DROP_EMPTY_SPAN_DAYS,
    "DELETE FROM usage_sandbox_span WHERE session_id = ?1 AND workspace_id = ?2",
  ].map((sql) => db.prepare(sql).bind(sessionId, workspaceId));
}
