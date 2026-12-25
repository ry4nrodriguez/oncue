-- Migration 0030: what a session-list row says beside its status (records 03,
-- 13, and 25), so the browser and the phone can show it from D1 without waking
-- a session object. `waiting_reason` is why the session needs the person
-- ("Allow npm install?", "Answer 1 question"); `activity` is what a working
-- run is doing ("Running npm test"); `changed_files`, `lines_added`, and
-- `lines_removed` are the session's current diff. Words are at most 80
-- characters and never hold a message, a file's contents, or a secret.
--
-- Projected by the session object with every snapshot, from its `list_fact`
-- row and its open cards; the snapshot every commit already writes carries
-- them, so they add no write of their own. NULL on every existing row until
-- its session next commits, which the list reads as nothing to say. No index:
-- the list reads these columns off rows `idx_session_index_workspace_state`
-- already finds.
ALTER TABLE session_index ADD COLUMN waiting_reason TEXT;
ALTER TABLE session_index ADD COLUMN activity TEXT;
ALTER TABLE session_index ADD COLUMN changed_files INTEGER;
ALTER TABLE session_index ADD COLUMN lines_added INTEGER;
ALTER TABLE session_index ADD COLUMN lines_removed INTEGER;
