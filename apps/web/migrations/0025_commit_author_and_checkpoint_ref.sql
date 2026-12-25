-- Migration 0025: two nullable columns for the Git workflow (record 07). No
-- existing row changes, and NULL in either reads as the behaviour before it.

-- The verified GitHub user's login, beside the id the connection flow already
-- keeps. Together they make the user's GitHub no-reply address,
-- `<id>+<login>@users.noreply.github.com`, which the session's commits carry
-- as their author. Written by the connection flow and filled on a later
-- re-verification when it is NULL. A NULL login keeps OnCue as the author.
ALTER TABLE github_installation ADD COLUMN github_user_login TEXT;

-- The deletion receipt's second remembered ref: the session's hidden
-- checkpoint ref (`refs/oncue/checkpoints/<session id>`), as SHA-256 over the
-- GitHub repository id and the full ref, the same shape as
-- `released_ref_hash`. The `push` webhook treats a ref whose hash a recent
-- receipt holds as a session's own, and the scheduled deletion sweep blanks
-- it with the other once the window has passed. NULL on every receipt of a
-- session that never saved such a ref.
ALTER TABLE deletion_request ADD COLUMN released_checkpoint_ref_hash TEXT;

-- Access pattern: the webhook's one lookup by hash. Partial, so receipts
-- without one never enter it.
CREATE INDEX IF NOT EXISTS idx_deletion_request_released_checkpoint_ref
  ON deletion_request (released_checkpoint_ref_hash)
  WHERE released_checkpoint_ref_hash IS NOT NULL;
