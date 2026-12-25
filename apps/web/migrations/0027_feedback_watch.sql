-- Migration 0027: when the control plane next reads GitHub's CI results and
-- review comments for a session's branch (records 07, 14, and 16). One
-- additive table; no existing row changes. It holds scheduling only, never
-- GitHub's text: the session object reads GitHub and keeps what it read.

-- One row per session whose branch the session pushed. The object writes it
-- when its push lands and after each read of GitHub, and deletes it when the
-- pull request is closed or merged or the session is archived. The cron's
-- sweep reads the rows that are due. Deleting the session's index row
-- deletes this one with it.
CREATE TABLE IF NOT EXISTS feedback_watch (
  session_id TEXT PRIMARY KEY REFERENCES session_index (session_id) ON DELETE CASCADE,
  -- The branch head the schedule was set for.
  head_sha TEXT NOT NULL,
  next_poll_at TEXT NOT NULL,
  -- Reads made for this head, so the schedule ends.
  polls INTEGER NOT NULL DEFAULT 0 CHECK (polls >= 0),
  -- `ci` while the head's CI may still change, then `reviews`.
  phase TEXT NOT NULL CHECK (phase IN ('ci', 'reviews')),
  updated_at TEXT NOT NULL
);

-- Access pattern: the sweep reads the earliest due rows, a bounded number per
-- tick.
CREATE INDEX IF NOT EXISTS idx_feedback_watch_due ON feedback_watch (next_poll_at);
