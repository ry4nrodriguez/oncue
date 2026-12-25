-- Migration 0023: environment snapshots (record 08). One additive table; no
-- existing row changes. A row names a snapshot image in the workspace's own
-- Modal account: a repository's tree saved after setup, which a later session
-- on the same image restores beside its fresh clone.

CREATE TABLE IF NOT EXISTS environment_snapshot (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace (id),
  repository_id INTEGER NOT NULL,
  -- 'repository' only for now; 'resume' is reserved for a session's own tree.
  kind TEXT NOT NULL CHECK (kind IN ('repository', 'resume')),
  -- The session that saved it, and the generation.
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  -- The prepared image the sandbox ran: a snapshot restores only onto the
  -- same image, since its dependencies were built against it.
  image_reference TEXT NOT NULL,
  -- The commit the saved tree was cloned at. Only ignored files are restored,
  -- so it is informative, never what a later clone lands on.
  head_sha TEXT NOT NULL,
  -- The provider's image id.
  workspace_image_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- The earlier of the snapshot's own lifetime and any snapshot it was made
  -- from, so either reading of how Modal dates a snapshot of a mounted
  -- directory is safe.
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  -- 'ready' may be restored; 'missing', the provider no longer had it;
  -- 'delete_owed', superseded or its session deleted, and the image not yet
  -- deleted; 'deleted', the image is gone.
  state TEXT NOT NULL CHECK (state IN ('ready', 'missing', 'delete_owed', 'deleted'))
);

-- The start path's one read: the newest ready snapshot for a repository on an image.
CREATE INDEX IF NOT EXISTS idx_environment_snapshot_key
  ON environment_snapshot (workspace_id, repository_id, image_reference, state, created_at);

-- A session's deletion finds its rows.
CREATE INDEX IF NOT EXISTS idx_environment_snapshot_session
  ON environment_snapshot (session_id);

-- The sweep: rows whose image is owed a delete, or past their expiry.
CREATE INDEX IF NOT EXISTS idx_environment_snapshot_sweep
  ON environment_snapshot (state, expires_at);
