-- Migration 0033: outside tool connections (record 06, "Tool connections").
--
-- A connection is one outside account a person signed in to from OnCue, such
-- as a Notion workspace. The control plane holds its grant sealed and makes
-- every call itself; no token from these tables ever reaches a sandbox.
--
-- `provider` has no CHECK, so adding a provider needs no migration; the
-- Worker's catalogue (`worker/connections/catalogue.ts`) refuses unknown ones.
-- Timestamps are ISO text, like every other table.

CREATE TABLE IF NOT EXISTS tool_connection (
  -- OnCue's own id: the credential envelope binds it, so it must be one this
  -- control plane minted.
  connection_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace (id),
  provider TEXT NOT NULL,
  auth_kind TEXT NOT NULL CHECK (auth_kind IN ('oauth', 'api_key', 'github_app')),
  -- 'reauth_required' and 'revoked' rows hold no token: the sealed columns
  -- are NULL. A revoked row stays for the audit trail and to free the unique
  -- index below.
  status TEXT NOT NULL CHECK (status IN ('active', 'reauth_required', 'revoked')),
  -- Raised by every change to the grant. Every write of a token matches the
  -- version it read, so a late writer cannot overwrite a newer grant.
  grant_version INTEGER NOT NULL DEFAULT 0,
  -- The one refresher: who holds the lease and until when. A lease that
  -- outlives its holder simply expires.
  refresh_lease TEXT,
  refresh_lease_until TEXT,
  issuer TEXT,
  client_id TEXT,
  access_token_reference TEXT,
  refresh_token_reference TEXT,
  access_expires_at TEXT,
  authorized_at TEXT,
  -- The latest the vendor keeps a grant alive, whatever refreshes happen.
  grant_expires_at TEXT,
  -- What the vendor said about the account at the first exchange. Shown to
  -- the person; never trusted for a decision beyond matching a reconnect.
  outside_workspace_id TEXT,
  outside_workspace_name TEXT,
  outside_user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Access pattern: a workspace's connections, and the active one for a provider.
CREATE INDEX IF NOT EXISTS idx_tool_connection_workspace_status
  ON tool_connection (workspace_id, status);

-- One live connection per outside account. Partial, so a disconnected row
-- does not block connecting the same account again.
CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_connection_outside_account
  ON tool_connection (workspace_id, provider, outside_workspace_id, outside_user_id)
  WHERE status <> 'revoked';

-- A sign-in in progress. Lives ten minutes; the five-minute cron deletes it
-- after. The callback fills `code_reference` and `finish_hash`; the finish
-- deletes the row as it claims it, so a code is exchanged at most once.
CREATE TABLE IF NOT EXISTS tool_connection_flow (
  flow_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace (id),
  user_id TEXT NOT NULL REFERENCES user (id),
  provider TEXT NOT NULL,
  -- The connection a reconnect replaces, if the vendor returns the same account.
  reconnects TEXT,
  -- SHA-256 of the single-use `state`; the value itself is never stored.
  state_hash TEXT NOT NULL UNIQUE,
  verifier_reference TEXT NOT NULL,
  client_id TEXT NOT NULL,
  issuer TEXT NOT NULL,
  -- Whether the vendor advertised `iss` on its answers, so a missing one is refused.
  iss_required INTEGER NOT NULL DEFAULT 0,
  redirect_uri TEXT NOT NULL,
  return_address TEXT NOT NULL,
  code_reference TEXT,
  finish_hash TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tool_connection_flow_expires
  ON tool_connection_flow (expires_at);

-- A client id OnCue registered itself at a vendor (self-registration), for a
-- deployment that cannot serve a client document, such as one on localhost.
-- Deployment-wide, keyed by the vendor's issuer and the callback address.
CREATE TABLE IF NOT EXISTS tool_oauth_client (
  issuer TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret_reference TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (issuer, redirect_uri)
);

-- What a repository preselects for a new session. It only preselects: the
-- session's own choice is the permission. Set in OnCue, never from a file in
-- the repository, which the agent could edit.
CREATE TABLE IF NOT EXISTS repository_tool_default (
  workspace_id TEXT NOT NULL REFERENCES workspace (id),
  repository_connection_id TEXT NOT NULL REFERENCES repository_connection (repository_connection_id),
  connection_id TEXT NOT NULL REFERENCES tool_connection (connection_id),
  access TEXT NOT NULL CHECK (access IN ('read', 'read_write')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, repository_connection_id, connection_id)
);
