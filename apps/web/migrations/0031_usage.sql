-- Migration 0031: what each workspace spent, per run and per sandbox, so one
-- view can show sessions, harness, model, tokens, estimated cost, and sandbox
-- time over time without waking a session object (record 03, "Usage").
--
-- The session object projects these through its outbox drain, the same one
-- that already writes `session_index`, so they add no Worker request:
--
--   usage_run           one row per run and model the run called, written
--                       when the run ends and topped up when its sandbox
--                       stops. Each fact carries the run's absolute totals, so
--                       a retried or reordered fact cannot count twice: a row
--                       is replaced only by a fact with more calls.
--   usage_sandbox_span  one row per sandbox generation, written when it stops.
--   usage_day           per day, model, and harness, the sum of `usage_run`,
--                       kept in the same batch that writes it.
--   usage_sandbox_day   per day, the sum of `usage_sandbox_span`.
--
-- Tokens only. Cost is computed from list prices when the rows are read, so a
-- price is never frozen into a row. Counts and ids only; never content.
--
-- A session that predates this migration has no rows: its object takes its
-- ledger at that moment as already counted, and only later calls project.
-- A deleted session's rows go with it, and its share leaves the two day
-- tables (record 19).
CREATE TABLE IF NOT EXISTS usage_run (
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  -- The harness the session runs (`session_index.runtime`).
  runtime_id TEXT NOT NULL,
  -- The model connection the run was queued with; NULL when it named none.
  model_connection_id TEXT,
  -- The UTC day the run's usage was first projected, which the day tables use.
  day TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  calls INTEGER NOT NULL,
  interrupted_calls INTEGER NOT NULL,
  long_context_calls INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_write_1h_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, run_id, provider, model_id)
);

-- Access pattern: a workspace's runs over a range of days, for the per-session
-- view. The primary key serves one session's rows and the deletion.
CREATE INDEX IF NOT EXISTS idx_usage_run_workspace_day ON usage_run (workspace_id, day);

CREATE TABLE IF NOT EXISTS usage_sandbox_span (
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  provider TEXT,
  started_at TEXT NOT NULL,
  stopped_at TEXT NOT NULL,
  -- The UTC day the sandbox stopped.
  day TEXT NOT NULL,
  seconds INTEGER NOT NULL,
  -- idle, lifetime_ceiling, user_requested, failed, replaced, or stopped (a
  -- stop with no recorded cause).
  reason TEXT NOT NULL,
  PRIMARY KEY (session_id, generation)
);

CREATE INDEX IF NOT EXISTS idx_usage_sandbox_span_workspace_day
  ON usage_sandbox_span (workspace_id, day);

CREATE TABLE IF NOT EXISTS usage_day (
  workspace_id TEXT NOT NULL,
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  runtime_id TEXT NOT NULL,
  -- Runs that called this model on this day.
  runs INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  interrupted_calls INTEGER NOT NULL,
  long_context_calls INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_write_1h_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, day, provider, model_id, runtime_id)
);

CREATE TABLE IF NOT EXISTS usage_sandbox_day (
  workspace_id TEXT NOT NULL,
  day TEXT NOT NULL,
  spans INTEGER NOT NULL,
  seconds INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, day)
);
