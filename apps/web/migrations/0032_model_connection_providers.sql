-- More model providers than the first two (record 06, "Model connection
-- record"). The provider CHECK named each provider, so every new one needed a
-- table rebuild; it now holds the name to a format, and the Worker holds it to
-- the providers it has an adapter for (`parseProviderId`) before any write.
--
-- SQLite cannot change a CHECK in place, so the table is rebuilt with its
-- eleven columns, every row and its sealed credential envelope copied
-- unchanged, and its index made again. Nothing declares a foreign key to this
-- table, so dropping the old one breaks no key. 0032 because 0031 is taken by
-- an open branch.
--
-- Take a D1 backup (a Time Travel bookmark) before applying this to hosted.

CREATE TABLE model_connection_next (
  connection_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace (id),
  -- A lower-case name of letters, digits and hyphens, starting with a letter.
  provider TEXT NOT NULL CHECK (
    length(provider) BETWEEN 2 AND 32
    AND provider GLOB '[a-z]*'
    AND provider NOT GLOB '*[^a-z0-9-]*'
  ),
  auth_type TEXT NOT NULL CHECK (auth_type IN ('api_key', 'subscription')),
  credential_reference TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('active', 'invalid', 'expired', 'revoked', 'attention_required')
  ),
  provider_account_hint TEXT,
  expires_at TEXT,
  last_validated_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO model_connection_next (
  connection_id, workspace_id, provider, auth_type, credential_reference, status,
  provider_account_hint, expires_at, last_validated_at, created_at, updated_at
)
SELECT
  connection_id, workspace_id, provider, auth_type, credential_reference, status,
  provider_account_hint, expires_at, last_validated_at, created_at, updated_at
FROM model_connection;

DROP TABLE model_connection;

ALTER TABLE model_connection_next RENAME TO model_connection;

CREATE INDEX IF NOT EXISTS idx_model_connection_workspace_status
  ON model_connection (workspace_id, status);
