-- Migration 0028: how a person arranged the sidebar, kept on their account so
-- it follows them to another browser. One additive table; no existing row
-- changes. A workspace with no row here has the defaults.

-- One row per workspace. One private workspace per user, so this is the
-- user's own arrangement (record 05). `preferences` is one JSON object: the
-- folder order, the folded folders, the two sort orders, which sections show,
-- and the pinned sessions. It is JSON rather than columns because the Worker
-- reads and replaces it whole and never queries inside it; the Worker bounds
-- every list before it writes, and reads a row it cannot parse as the defaults.
CREATE TABLE IF NOT EXISTS sidebar_preferences (
  workspace_id TEXT PRIMARY KEY REFERENCES workspace (id),
  preferences TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
