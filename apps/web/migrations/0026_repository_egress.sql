-- A repository's outbound network preset (record 09), chosen by the
-- workspace in Settings, Repositories, never by the repository's own files,
-- which the agent can edit. NULL is "all public HTTPS", today's policy, so
-- every existing row keeps it. `egress_hosts` is a JSON array of the extra
-- host names the preset "package_managers" allows; it is kept, unused, under
-- the other two presets so switching back keeps it. The columns ride on the
-- row, so a disconnect, a re-sync, or a remove and restore keeps them.
-- Each change also writes an `audit_entry` row (`repository.egress_changed`).
ALTER TABLE repository_connection ADD COLUMN egress_preset TEXT
  CHECK (egress_preset IS NULL OR egress_preset IN ('all_public_https', 'package_managers', 'none'));
ALTER TABLE repository_connection ADD COLUMN egress_hosts TEXT;
ALTER TABLE repository_connection ADD COLUMN egress_updated_at TEXT;
