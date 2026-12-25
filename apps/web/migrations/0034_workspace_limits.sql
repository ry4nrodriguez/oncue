-- Records 06 and 09: a workspace's limits. Model spend per session is
-- estimated by the session object from its usage ledger: past the warning the
-- person is told, and at the limit a running run pauses until they allow more.
-- A workspace with no row has the defaults in code (warn at $1, pause at $2).
-- Amounts are US cents, held to the ceiling the code also enforces.
CREATE TABLE workspace_limits (
  workspace_id TEXT PRIMARY KEY REFERENCES workspace (id),
  spend_warn_cents INTEGER NOT NULL CHECK (spend_warn_cents BETWEEN 0 AND 100000),
  spend_pause_cents INTEGER NOT NULL CHECK (spend_pause_cents BETWEEN 1 AND 100000),
  updated_at TEXT NOT NULL,
  CHECK (spend_warn_cents <= spend_pause_cents)
);
