-- Migration 0029: the name a session's branch had before its newest rename on
-- GitHub (record 07). GitHub renames a branch by deleting the old ref and
-- creating the new one, and the App's push webhook for that deletion names a
-- ref `task_branch` no longer holds; the incident rule counts this column as
-- one of the session's refs, so the rename is audited, not read as a foreign
-- push. It holds no name for another session: only `task_branch` does. NULL on
-- every row whose branch was never renamed after a push.
ALTER TABLE session_index ADD COLUMN previous_task_branch TEXT;
