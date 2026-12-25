-- Migration 0024: where a workspace's notifications go (record 17). Three
-- additive tables; no existing row changes. A workspace with no rows here has
-- the defaults: browser notifications for "needs you" once a browser
-- subscribes, none for "finished", and no webhook.

-- The workspace's categories per channel. An absent row reads as the
-- defaults in the column definitions. One private workspace per user, so
-- this is the user's own preference (record 05).
CREATE TABLE IF NOT EXISTS notification_settings (
  workspace_id TEXT PRIMARY KEY REFERENCES workspace (id),
  push_needs_you INTEGER NOT NULL DEFAULT 1 CHECK (push_needs_you IN (0, 1)),
  push_finished INTEGER NOT NULL DEFAULT 0 CHECK (push_finished IN (0, 1)),
  webhook_needs_you INTEGER NOT NULL DEFAULT 1 CHECK (webhook_needs_you IN (0, 1)),
  webhook_finished INTEGER NOT NULL DEFAULT 0 CHECK (webhook_finished IN (0, 1)),
  updated_at TEXT NOT NULL
);

-- One browser's Web Push subscription. The endpoint is a capability URL and
-- the two keys encrypt to that browser, so all three are sealed together under
-- the credential keyring, bound to `id | workspace_id | push_subscription`.
-- `endpoint_hash` (SHA-256 of the endpoint) finds the row again when the same
-- browser subscribes twice, without opening anything.
CREATE TABLE IF NOT EXISTS push_subscription (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace (id),
  user_id TEXT NOT NULL,
  endpoint_hash TEXT NOT NULL,
  sealed_subscription TEXT NOT NULL,
  -- The push service's host, for the device list. Not a secret.
  push_service TEXT NOT NULL,
  -- What the browser called itself ("Chrome on macOS"), at most 60 characters.
  device_label TEXT NOT NULL,
  -- The origin the browser subscribed from: the notification's link and the
  -- VAPID subject.
  app_origin TEXT NOT NULL,
  -- Which VAPID key the browser subscribed with; a push service refuses a
  -- subscription made under another key, and such a row is deleted.
  vapid_key_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_success_at TEXT,
  last_failure_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  UNIQUE (workspace_id, endpoint_hash)
);

CREATE INDEX IF NOT EXISTS idx_push_subscription_workspace ON push_subscription (workspace_id);

-- The workspace's one outbound webhook. The URL is sealed because a chat
-- tool's incoming-webhook URL is itself a bearer secret; only its host is kept
-- in the clear, for Settings. The signing secret is sealed too and shown to
-- the user only when it is made.
CREATE TABLE IF NOT EXISTS notification_webhook (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL UNIQUE REFERENCES workspace (id),
  sealed_url TEXT NOT NULL,
  url_host TEXT NOT NULL,
  sealed_secret TEXT NOT NULL,
  app_origin TEXT NOT NULL,
  -- 'disabled' after too many deliveries in a row were refused for good;
  -- saving the URL again makes it active.
  state TEXT NOT NULL CHECK (state IN ('active', 'disabled')),
  disabled_reason TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  last_status INTEGER,
  last_success_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
