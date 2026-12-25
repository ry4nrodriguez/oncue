-- The session Durable Object's SQLite schema (record 03). It runs on every
-- wake, so every statement is IF NOT EXISTS. There is no migration mechanism:
-- an existing table never gains a column, so later additions are new tables.
--
-- The event table is the source of truth; run, approval, sandbox_attachment,
-- checkpoint, artifact, and review_item are same-transaction caches of it.

CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  task_id TEXT,
  owner_user_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'archived', 'deletion_pending')),
  title TEXT,
  current_run_id TEXT,
  sandbox_generation INTEGER NOT NULL DEFAULT 0,
  -- Not derivable from the event table: ephemeral frames consume a runtime
  -- sequence but are never stored. NULL before this generation's first frame.
  last_runtime_sequence INTEGER,
  protocol_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS run (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL,
  outcome TEXT,
  trigger TEXT NOT NULL,
  instruction_message_id TEXT,
  continues_run_id TEXT,
  sandbox_generation INTEGER NOT NULL,
  created_by_command_id TEXT NOT NULL,
  queued_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_run_session ON run (session_id);

-- session_sequence is the rowid, so replay is a rowid range scan. The object
-- assigns it explicitly so the stored value matches what it broadcast.
CREATE TABLE IF NOT EXISTS event (
  session_sequence INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  run_id TEXT,
  sandbox_generation INTEGER NOT NULL,
  runtime_sequence INTEGER,
  occurred_at TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  envelope_json TEXT NOT NULL
) STRICT;

-- Duplicate event ids are rejected by storage, not only in memory.
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_event_id ON event (event_id);

-- One committed frame per sandbox-origin slot. Partial because control-origin
-- events have a NULL runtime_sequence.
CREATE UNIQUE INDEX IF NOT EXISTS idx_event_generation_runtime_sequence
  ON event (sandbox_generation, runtime_sequence)
  WHERE runtime_sequence IS NOT NULL;

-- Hot paths (every bridge frame, every rearm) read the log by type and by
-- generation, and Durable Objects are billed by rows read, so these reads must
-- never scan the table (record 01). The partial index above cannot serve a
-- generation-only filter, so idx_event_generation is not redundant. Entries end
-- in the rowid, so "newest of a type in a generation" is one step from the
-- index's end.
CREATE INDEX IF NOT EXISTS idx_event_type_generation ON event (event_type, sandbox_generation);
CREATE INDEX IF NOT EXISTS idx_event_generation ON event (sandbox_generation);

-- The same order without a subagent's own messages and calls, which carry its
-- `agentId` (record 12). The resume replay reads the primary agent's rows of a
-- type newest first to a bound, and a run's subagents can write far more rows
-- than it does, so that read must not walk theirs. An index on the stored JSON
-- rather than a column, because an existing table never gains one; every row
-- written before subagents has no `agentId` and is in it. SQLite refuses to
-- read JSON nested past its depth limit, which a sandbox's tool input can be,
-- so the test is guarded: such a row is stored and counted as the primary
-- agent's rather than failing its insert.
CREATE INDEX IF NOT EXISTS idx_event_primary_type ON event (event_type, sandbox_generation)
  WHERE CASE WHEN json_valid(envelope_json) THEN json_extract(envelope_json, '$.payload.agentId') END IS NULL;

-- Command idempotency (record 01): a retry returns result_json verbatim.
CREATE TABLE IF NOT EXISTS command (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  command_type TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  issued_by_user_id TEXT NOT NULL,
  result_kind TEXT NOT NULL CHECK (result_kind IN ('acknowledged', 'rejected')),
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS approval (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('requested', 'approved', 'rejected', 'expired')),
  title TEXT NOT NULL,
  intended_action TEXT NOT NULL,
  category TEXT NOT NULL,
  risk TEXT NOT NULL,
  resource TEXT NOT NULL,
  requested_scope TEXT NOT NULL,
  tool_call_id TEXT,
  requested_generation INTEGER NOT NULL,
  requested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decision TEXT,
  decided_by TEXT,
  decided_command_id TEXT,
  decided_for_generation INTEGER,
  decided_at TEXT,
  expired_effect TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_approval_run ON approval (run_id);

-- Keyed by generation so a replaced generation's row stays readable (record 01).
CREATE TABLE IF NOT EXISTS sandbox_attachment (
  generation INTEGER PRIMARY KEY,
  provider TEXT,
  provider_sandbox_id TEXT,
  state TEXT,
  last_heartbeat_at TEXT,
  runtime_protocol_version INTEGER,
  started_at TEXT,
  expires_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS checkpoint (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  kind TEXT NOT NULL,
  head_sha TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS artifact (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  kind TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER,
  checksum TEXT,
  state TEXT NOT NULL CHECK (state IN ('uploading', 'created', 'failed')),
  classification TEXT,
  object_key TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS review_item (
  id TEXT PRIMARY KEY,
  pull_request_number INTEGER NOT NULL,
  action_state TEXT NOT NULL,
  github_id TEXT NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- A pending projection to D1. The row's existence is the pending flag; the
-- drain deletes it once applied.
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  fact_type TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_outbox_sequence ON outbox (sequence);

-- What the object owes the current bridge. A row is an intent, never a
-- credential: `payload_json` holds only the coordinates a token is minted
-- from, at send time.
CREATE TABLE IF NOT EXISTS bridge_dispatch (
  intent_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  -- Later grant kinds are stored as 'git_grant' because existing objects keep
  -- this CHECK; payload_json holds the real kind (`DISPATCH_COLUMN_KIND`).
  kind TEXT NOT NULL CHECK (kind IN ('command', 'model_grant', 'git_grant')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'accepted', 'rejected')),
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  settled_at TEXT
) STRICT;

-- Redelivery reads by generation and unsettled state; an ack reads the key.
CREATE INDEX IF NOT EXISTS idx_bridge_dispatch_open ON bridge_dispatch (generation, state);

-- A `run_next` follow-up waiting for the active run to end, released in
-- insertion order, one per terminal event. Survives a generation change.
CREATE TABLE IF NOT EXISTS queued_message (
  message_id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL,
  issued_by_user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments_json TEXT NOT NULL,
  held_at TEXT NOT NULL,
  released_at TEXT,
  released_run_id TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_queued_message_open ON queued_message (held_at) WHERE released_at IS NULL;

-- The effort a queued follow-up named. No row keeps the model record's effort;
-- a NULL `effort` means the model has no effort parameter.
CREATE TABLE IF NOT EXISTS queued_message_effort (
  message_id TEXT PRIMARY KEY,
  effort TEXT
) STRICT;

-- The bridge bootstrap credential's SHA-256, per generation. The credential
-- itself is never stored, so reading this database cannot open a bridge
-- socket. Compared in constant time.
CREATE TABLE IF NOT EXISTS bridge_credential (
  generation INTEGER PRIMARY KEY,
  credential_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

-- The session's repository, set at creation: identifiers only, never
-- credentials. No row means no repository and no git grant.
CREATE TABLE IF NOT EXISTS session_repository (
  session_id TEXT PRIMARY KEY,
  installation_id INTEGER NOT NULL,
  repository_id INTEGER NOT NULL,
  full_name TEXT NOT NULL,
  clone_url TEXT NOT NULL,
  -- The session's one branch (record 07): the existing branch it works on, or
  -- a new branch named at its first push (or by a rename before it), NULL
  -- until then. Sessions from when names were given at creation keep theirs.
  task_branch TEXT,
  base_sha TEXT NOT NULL,
  git_grant_revoked INTEGER NOT NULL DEFAULT 0
) STRICT;

-- The base branch cloned until a push creates the task branch. One row,
-- written at creation. `requested_name` held a name typed before the first
-- push; branches are now named at creation and it is neither written nor read.
CREATE TABLE IF NOT EXISTS session_branch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  base_branch TEXT NOT NULL,
  requested_name TEXT
) STRICT;

-- Present only when the user chose, at creation, to work directly on an
-- existing branch (record 07): `session_repository.task_branch` holds it from
-- creation, and before each push grant the object confirms with GitHub that
-- it is still there, unprotected, and not the default branch. Read when a
-- checkpoint or pull request is made, never per frame.
CREATE TABLE IF NOT EXISTS session_existing_branch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- 1 once the session adopted a pull request a person opened for the branch:
  -- its title and description stay theirs, and only the verification section
  -- is OnCue's to write.
  pull_request_adopted INTEGER NOT NULL DEFAULT 0 CHECK (pull_request_adopted IN (0, 1))
) STRICT;

-- Written when a new task branch is named, at creation or, on an older
-- session, for its first push grant (record 07). Until a push lands, the name
-- has no ref and is not a clone target. Absent on a session working directly
-- on an existing branch, and on objects whose branch always existed.
CREATE TABLE IF NOT EXISTS task_branch_ref (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- 1 once a push has landed on the branch; 0 from the mint until then.
  pushed INTEGER NOT NULL CHECK (pushed IN (0, 1))
) STRICT;

-- The agent's `branch_rename` asks in one run (record 07): the newest words,
-- which the run's end decides on, and how many it made. One keyed row, so the
-- bound costs one read.
CREATE TABLE IF NOT EXISTS run_rename_ask (
  run_id TEXT PRIMARY KEY,
  words TEXT NOT NULL,
  asks INTEGER NOT NULL
) STRICT;

-- Each rename of the session's branch, oldest first (record 07). Bounded by
-- `MAX_BRANCH_RENAMES`. Its `from_branch` values ride on every publish grant,
-- so a running bridge that still holds an old name moves to the new one; read
-- when a push grant is minted or a rename decided, never per frame.
CREATE TABLE IF NOT EXISTS branch_rename (
  id INTEGER PRIMARY KEY,
  from_branch TEXT,
  to_branch TEXT NOT NULL,
  on_github INTEGER NOT NULL CHECK (on_github IN (0, 1)),
  renamed_at TEXT NOT NULL
) STRICT;

-- The latest moment a generation's create may start a sandbox (the
-- `notAfter` the driver sends). Written before each create attempt, so the
-- failed generation's stop sweep and a lost provisioning's recovery wait until
-- a create in flight can no longer land. Its own table, because CREATE TABLE
-- IF NOT EXISTS reaches existing objects and a new column would not.
CREATE TABLE IF NOT EXISTS create_deadline (
  generation INTEGER PRIMARY KEY,
  not_after_ms INTEGER NOT NULL
) STRICT;

-- A stop by name owed once a generation's last create can no longer land
-- (`create_deadline` plus grace): a stop or a sweep that ran earlier may have
-- found nothing while the create was still in flight. The alarm runs it, so it
-- survives an eviction. Rows are deleted once done.
CREATE TABLE IF NOT EXISTS late_stop (
  generation INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  due_at_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_late_stop_due ON late_stop (due_at_ms);

-- A generation's stop and the step it reached (`lifecycle.ts`), so a double
-- alarm or an eviction resumes rather than repeats a step.
CREATE TABLE IF NOT EXISTS sandbox_stop (
  generation INTEGER PRIMARY KEY,
  cause TEXT NOT NULL CHECK (cause IN ('idle', 'lifetime_ceiling', 'user_requested')),
  step TEXT NOT NULL CHECK (step IN ('checkpoint', 'awaiting_checkpoint', 'revoke', 'terminate', 'replace', 'done')),
  started_at_ms INTEGER NOT NULL,
  due_at_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  checkpoint_json TEXT,
  warning TEXT,
  requested_by_user_id TEXT,
  interrupted_run_id TEXT
) STRICT;

-- When to next ask the provider whether a disconnected generation still
-- exists (record 02).
CREATE TABLE IF NOT EXISTS sandbox_probe (
  generation INTEGER PRIMARY KEY,
  due_at_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;

-- One-time tokens for an artifact upload or a patch bundle restore. Only the
-- hash is kept; `used_at` makes each token single use.
CREATE TABLE IF NOT EXISTS artifact_access (
  token_sha256 TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('upload', 'restore')),
  generation INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  used_at TEXT
) STRICT;

-- One row per check attempt. The completion gate (record 14) reads this by
-- primary-key prefix, never the event log, so it costs only the run's rows.
CREATE TABLE IF NOT EXISTS verification_check (
  run_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  sandbox_generation INTEGER NOT NULL,
  classification TEXT NOT NULL,
  revision TEXT NOT NULL,
  result TEXT,
  evidence_artifact_id TEXT,
  PRIMARY KEY (run_id, check_id, attempt)
) STRICT;

-- The bridge's rollup, used only to cross-check the gate's own count.
CREATE TABLE IF NOT EXISTS run_verification (
  run_id TEXT PRIMARY KEY,
  required_total INTEGER NOT NULL,
  user_skipped_count INTEGER NOT NULL,
  sandbox_generation INTEGER NOT NULL
) STRICT;

-- A request to skip required checks, keyed by its instruction message; the
-- row's existence is the flag.
CREATE TABLE IF NOT EXISTS check_skip_request (
  message_id TEXT PRIMARY KEY
) STRICT;

-- The Git policy in force and at most one open proposal (records 07 and 09).
-- No row means the default. Read by key, never per frame. `open_*` are all
-- null or all set.
CREATE TABLE IF NOT EXISTS session_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  policy_json TEXT NOT NULL,
  open_proposal_id TEXT,
  open_base_version INTEGER,
  open_to_json TEXT
) STRICT;

-- Steers sent into a run, so a `policy.proposed` frame's message can be
-- checked by key instead of trusting the sandbox or scanning the log.
CREATE TABLE IF NOT EXISTS run_message (
  message_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL
) STRICT;

-- Proposals admitted per run, so a sandbox cannot fill the log with them.
CREATE TABLE IF NOT EXISTS run_proposal_count (
  run_id TEXT PRIMARY KEY,
  admitted INTEGER NOT NULL
) STRICT;

-- A publish is a push the object asked for. Push reports naming any other
-- push are refused; at most one publish per run and one open at a time. Read
-- by key, never per frame.
CREATE TABLE IF NOT EXISTS publish (
  push_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('requested', 'pushed', 'failed', 'nothing_to_push')),
  head_sha TEXT,
  requested_at TEXT NOT NULL,
  -- When the checkpoint report ending this publish arrived. Only a report with
  -- a publish waiting triggers GitHub calls, so a sandbox cannot drive them by
  -- repeating the frame.
  reported_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_publish_open ON publish (state) WHERE state = 'requested';
CREATE INDEX IF NOT EXISTS idx_publish_unreported ON publish (requested_at) WHERE reported_at IS NULL;
-- The newest publish, for the pull request a publish's report opens or updates.
CREATE INDEX IF NOT EXISTS idx_publish_requested_at ON publish (requested_at);

-- The session's draft pull request; no row means none is ever opened. `number`
-- is null until it is opened, then the same one is updated (record 07). Read
-- when a publish ends, never per frame.
CREATE TABLE IF NOT EXISTS pull_request (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  base_branch TEXT NOT NULL,
  app_origin TEXT NOT NULL,
  number INTEGER,
  url TEXT,
  section_version INTEGER NOT NULL DEFAULT 0,
  -- From the `pull_request` webhook. OnCue only opens drafts.
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'open', 'closed', 'merged'))
) STRICT;

-- A check's display name for the verification section. Sandbox text, never
-- evidence; cleaned before it reaches a pull request body.
CREATE TABLE IF NOT EXISTS verification_check_name (
  run_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (run_id, check_id)
) STRICT;

-- Serves "is one open" and "earliest expiry" on each rearm. Partial, so
-- closed approvals cost those reads nothing.
CREATE INDEX IF NOT EXISTS idx_approval_open ON approval (expires_at) WHERE state = 'requested';

-- `sandbox_ref` is the sandbox's own request id, used only to tell the bridge
-- which call was answered; never shown, stored in an event, or accepted from a
-- browser. `delivered_generation` is set when the bridge acknowledges the value.
CREATE TABLE IF NOT EXISTS approval_request (
  approval_id TEXT PRIMARY KEY,
  sandbox_ref TEXT NOT NULL,
  secret_name TEXT NOT NULL,
  delivered_generation INTEGER
) STRICT;

-- Approvals admitted per run; one keyed row, so the bound costs one read.
CREATE TABLE IF NOT EXISTS run_approval_count (
  run_id TEXT PRIMARY KEY,
  admitted INTEGER NOT NULL
) STRICT;

-- Counted refusals per generation: a reconnect does not reset it, and a new
-- sandbox starts clean so an earlier generation's refusals do not last forever.
CREATE TABLE IF NOT EXISTS approval_refusal_count (
  generation INTEGER PRIMARY KEY,
  refused INTEGER NOT NULL
) STRICT;

-- Whether the launch's project file was refused; such a session cannot end
-- verified, since the file may name a required secret. One row.
CREATE TABLE IF NOT EXISTS session_declaration (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  invalid INTEGER NOT NULL CHECK (invalid IN (0, 1))
) STRICT;

-- Secrets sent to a generation, written before the frame leaves, so the
-- redactor can be rebuilt after a wake by row id even if the value was since
-- replaced. Names and ids only.
CREATE TABLE IF NOT EXISTS secret_sent (
  generation INTEGER NOT NULL,
  secret_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (generation, secret_id)
) STRICT;

-- Bounds the unrequested `secret_in_changes` push reports stored per generation.
CREATE TABLE IF NOT EXISTS secret_withholding_count (
  generation INTEGER PRIMARY KEY,
  stored INTEGER NOT NULL
) STRICT;

-- The secret declaration pinned at launch (record 08); mid-run requests are
-- judged against it, never the bridge's later read. Names only. `selected`
-- marks names confirmed at launch.
CREATE TABLE IF NOT EXISTS session_secret (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('required', 'optional')),
  selected INTEGER NOT NULL CHECK (selected IN (0, 1)),
  supplied_generation INTEGER
) STRICT;

-- The latest agent description of its pull request (record 07).
-- `applied_version` is what the pull request last took, so it is rewritten
-- only when there is something new. Never read per frame.
CREATE TABLE IF NOT EXISTS pull_request_description (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  title TEXT,
  body TEXT,
  branch_name TEXT,
  version INTEGER NOT NULL,
  applied_version INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Descriptions admitted per run; one keyed row, so the bound costs one read.
CREATE TABLE IF NOT EXISTS run_description_count (
  run_id TEXT PRIMARY KEY,
  admitted INTEGER NOT NULL
) STRICT;

-- Agent commits admitted per run: the object's own bound on rows from an
-- untrusted peer, looser than the bridge's (record 07).
CREATE TABLE IF NOT EXISTS run_commit_count (
  run_id TEXT PRIMARY KEY,
  admitted INTEGER NOT NULL
) STRICT;

-- One-time tokens for the bridge to fetch a message's attachment.
-- Separate because `artifact_access`'s CHECK cannot gain
-- a purpose on existing objects. Only the hash is kept.
CREATE TABLE IF NOT EXISTS attachment_access (
  token_sha256 TEXT PRIMARY KEY,
  attachment_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  used_at TEXT
) STRICT;

-- The session's harness, written once at creation. No row means OpenCode.
-- Never read per frame.
CREATE TABLE IF NOT EXISTS session_runtime (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  runtime_id TEXT NOT NULL
) STRICT;

-- A subagent the run's agent started (record 12), written with its
-- `agent.started` and its `agent.completed`. Read by key when one of those
-- two frames, one of its own messages or calls, or a stop arrives, and by run
-- (at most `MAX_AGENTS_PER_RUN` rows a sandbox generation) when one starts or
-- its run is interrupted.
CREATE TABLE IF NOT EXISTS subagent (
  agent_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  sandbox_generation INTEGER NOT NULL,
  parent_tool_call_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  started_at TEXT NOT NULL,
  completed_at TEXT,
  result_summary TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_subagent_run ON subagent (run_id, status);

-- Counts a run's subagents on one sandbox generation, as the bridge counts
-- them: a run continued on a new sandbox starts again from none.
CREATE INDEX IF NOT EXISTS idx_subagent_run_generation ON subagent (run_id, sandbox_generation);

-- Serves "did the object allow this call to start a subagent" by key when one
-- is announced (record 12).
CREATE INDEX IF NOT EXISTS idx_approval_tool_call ON approval (tool_call_id);

-- The session's approval mode for the agent's own permission asks (record 09):
-- 'ask' or 'session'. No row is 'ask'; 'always' is the workspace's, in D1.
-- Read by its key once per ask.
CREATE TABLE IF NOT EXISTS session_approval_mode (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('ask', 'session'))
) STRICT;

-- Categories a card allowed for the rest of this session; one row each, so
-- the read is bounded by the number of categories.
CREATE TABLE IF NOT EXISTS session_approval_rule (
  category TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
) STRICT;

-- `approval_request`'s twin for a permission ask: the sandbox's own reference,
-- used only to tell the bridge which held call was answered, and the category,
-- which decides which answers a card may offer.
CREATE TABLE IF NOT EXISTS permission_request (
  approval_id TEXT PRIMARY KEY,
  sandbox_ref TEXT NOT NULL,
  category TEXT NOT NULL
) STRICT;

-- Permission asks admitted per run; one keyed row, so the bound costs one read.
CREATE TABLE IF NOT EXISTS run_permission_count (
  run_id TEXT PRIMARY KEY,
  asked INTEGER NOT NULL
) STRICT;

-- Repeated identical calls a run made without a card (record 09). Read and
-- written by key, only for a repeated call.
CREATE TABLE IF NOT EXISTS run_repeat_count (
  run_id TEXT PRIMARY KEY,
  repeated INTEGER NOT NULL
) STRICT;

-- Questions the agent asked the user (record 12). `sandbox_ref` is the
-- bridge's own reference, used only to tell it which question was answered;
-- never shown or accepted from a browser. `questions_json` and `answers_json`
-- let an answer given after the sandbox stopped become the resumed run's
-- message. At most one is open.
CREATE TABLE IF NOT EXISTS question (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'dismissed')),
  sandbox_ref TEXT NOT NULL,
  requested_generation INTEGER NOT NULL,
  questions_json TEXT NOT NULL,
  answers_json TEXT,
  asked_at TEXT NOT NULL,
  settled_at TEXT
) STRICT;

-- Serves "is one open" on every commit and rearm. Partial, so settled
-- questions cost those reads nothing.
CREATE INDEX IF NOT EXISTS idx_question_open ON question (asked_at) WHERE state = 'open';

-- Serves a reconnecting bridge's "what became of my question": its generation's newest.
CREATE INDEX IF NOT EXISTS idx_question_generation ON question (requested_generation);

-- Questions admitted per run; one keyed row, so the bound costs one read.
CREATE TABLE IF NOT EXISTS run_question_count (
  run_id TEXT PRIMARY KEY,
  admitted INTEGER NOT NULL
) STRICT;

-- Written once a delete reaches this object, including before any session
-- exists, and kept through erasure. A session id is derived from the create
-- request, so a create retried after a delete, or one that arrives after the
-- delete, would otherwise make the session again. Create and both socket
-- upgrades refuse while the row exists. Holds a time and nothing else.
CREATE TABLE IF NOT EXISTS session_tombstone (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  deleted_at TEXT NOT NULL
) STRICT;

-- Environment (record 08): the setup-only secret names pinned at launch with
-- a value saved, sent with every generation's git grant and given to the
-- setup step alone. Names only. Read when a git grant is sent, never per frame.
CREATE TABLE IF NOT EXISTS session_setup_secret (
  name TEXT PRIMARY KEY
) STRICT;

-- Notifications (record 17). The class of the last commit's attention: what
-- `noteAttention` compares the next commit with. Absent on a session made
-- before notifications, which records its first class without notifying.
CREATE TABLE IF NOT EXISTS notification_mark (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  kind TEXT NOT NULL CHECK (kind IN ('none', 'needs_you', 'finished')),
  run_id TEXT
) STRICT;

-- Notifications waiting to be sent. `due_at_ms` is the settle delay, then a
-- lease while one is being delivered, then the retry's backoff. No title or
-- content: the title is read when the row is sent.
CREATE TABLE IF NOT EXISTS notification_outbox (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('needs_you', 'finished')),
  run_id TEXT,
  due_at_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  done_targets_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_notification_outbox_due ON notification_outbox (due_at_ms);

-- Environment snapshots (record 08): what this generation restores and
-- whether it saves. `restore_state` 'pending' holds the git grant while the
-- restore runs; 'restored' tells the bridge a saved tree is mounted. Written
-- after the image is prepared; absent for a session with no repository, or
-- one made before snapshots, which clones as before. Read by generation.
CREATE TABLE IF NOT EXISTS generation_environment (
  generation INTEGER PRIMARY KEY,
  repository_id INTEGER NOT NULL,
  base_sha TEXT NOT NULL,
  restore_state TEXT NOT NULL CHECK (restore_state IN ('none', 'pending', 'restored', 'failed')),
  snapshot_id TEXT,
  workspace_image_id TEXT,
  image_reference TEXT NOT NULL,
  save_requested INTEGER NOT NULL CHECK (save_requested IN (0, 1)),
  save_state TEXT NOT NULL CHECK (save_state IN ('none', 'saving', 'saved', 'failed'))
) STRICT;

-- Record 09: the outbound network preset each generation was created with,
-- chosen once before its create from the repository's setting, so a retried
-- create or an adopted sandbox keeps it. `domains_json` is exactly the host
-- list the create sent, NULL for all public HTTPS. `note_state` 'pending' is
-- a policy note the agent has not been told yet, for a generation that
-- started with no run. No row: a generation from before presets, which got
-- all public HTTPS. Read by generation.
CREATE TABLE IF NOT EXISTS generation_network (
  generation INTEGER PRIMARY KEY,
  preset TEXT NOT NULL CHECK (preset IN ('all_public_https', 'package_managers', 'none')),
  extra_hosts_json TEXT NOT NULL,
  domains_json TEXT,
  note_state TEXT NOT NULL CHECK (note_state IN ('pending', 'sent'))
) STRICT;

-- Record 14: what a run's terminal event said about the code, kept by run so
-- the publish cover reads it with the run rows. Written with the terminal
-- event, no read. `changes` is "files" or "unmeasured" for a Done run that
-- changed code; a run with no row changed nothing, as every run did before
-- prompted runs stopped running checks.
CREATE TABLE IF NOT EXISTS run_result_fact (
  run_id TEXT PRIMARY KEY,
  changes TEXT CHECK (changes IN ('files', 'unmeasured'))
) STRICT;

-- Serves the publish cover's walk (`readRunsForCover`): newest runs first
-- from the asking run, at most `MAX_COVER_RUNS` rows, rather than a sort of
-- every run the session has had.
CREATE INDEX IF NOT EXISTS idx_run_queued ON run (queued_at);

-- Record 14: the user's own choice (`checks.set`) of whether a publish runs
-- OnCue's checks first when none describes the code. No row means off. Read
-- only when a publish is decided, never per frame.
CREATE TABLE IF NOT EXISTS check_preference (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  before_publish INTEGER NOT NULL CHECK (before_publish IN (0, 1))
) STRICT;

-- Git workflow (record 07). The session owner as the author of its commits:
-- their GitHub login and no-reply address, from the verified installation at
-- creation. OnCue stays the committer. Absent on a session made before, or
-- whose installation had no login yet: its commits are authored by OnCue.
-- Read when a git grant is sent, never per frame.
CREATE TABLE IF NOT EXISTS session_commit_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  author_name TEXT NOT NULL,
  author_email TEXT NOT NULL
) STRICT;

-- Record 07: every push the object asks for, from the Push button or the
-- agent's `git_push`, several a run if one fails and is tried again. Replaces
-- `publish`, whose `run_id` is unique; an older object's `publish` rows are
-- still read for the newest push. `open_pull_request` is 1 when the push
-- should open the draft pull request once it lands. Read by key or the
-- partial indexes, never per frame.
CREATE TABLE IF NOT EXISTS git_push (
  push_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('user', 'agent')),
  open_pull_request INTEGER NOT NULL DEFAULT 0 CHECK (open_pull_request IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('requested', 'pushed', 'failed', 'nothing_to_push')),
  head_sha TEXT,
  requested_at TEXT NOT NULL,
  reported_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_git_push_open ON git_push (state) WHERE state = 'requested';
CREATE INDEX IF NOT EXISTS idx_git_push_unreported ON git_push (requested_at) WHERE reported_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_git_push_run ON git_push (run_id, requested_at);
CREATE INDEX IF NOT EXISTS idx_git_push_requested_at ON git_push (requested_at);

-- Record 07: the composer's toggle for one run. A row lets the agent push
-- itself during that run; `pull_request` 1 lets it open the draft pull
-- request too. No row: only the session's own setting can.
CREATE TABLE IF NOT EXISTS run_git_allowance (
  run_id TEXT PRIMARY KEY,
  pull_request INTEGER NOT NULL CHECK (pull_request IN (0, 1))
) STRICT;

-- Record 07: the agent's `git_push` asks, one row a run, kept until the run
-- ends; `asks` bounds them (`MAX_PUSH_ASKS_PER_RUN`).
CREATE TABLE IF NOT EXISTS run_push_ask (
  run_id TEXT PRIMARY KEY,
  open_pull_request INTEGER NOT NULL CHECK (open_pull_request IN (0, 1)),
  asks INTEGER NOT NULL
) STRICT;

-- Record 07: a push waiting on the checks run the user's "Run checks before
-- pushing" started (record 14). Decided again when that checks run ends, and
-- replaced by the next one. `agent_rule` is the agent's allowance as it
-- stood when the push was asked for, since the checks run carries none.
CREATE TABLE IF NOT EXISTS pending_push (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  source TEXT NOT NULL CHECK (source IN ('user', 'agent')),
  open_pull_request INTEGER NOT NULL CHECK (open_pull_request IN (0, 1)),
  agent_rule TEXT CHECK (agent_rule IN ('session_allowance', 'message_allowance')),
  checks_run_id TEXT NOT NULL
) STRICT;

-- Record 07: a checkpoint saved at the session's hidden ref,
-- `refs/oncue/checkpoints/<session id>`. `chain_sha` is the agent's chain tip
-- the checkpoint commit sits on, which a resume moves HEAD back to.
-- `published_sha` is the branch commit the person's Push made from it on a
-- stopped sandbox, which the next generation clones instead.
CREATE TABLE IF NOT EXISTS hidden_checkpoint (
  checkpoint_id TEXT PRIMARY KEY,
  chain_sha TEXT NOT NULL,
  ref TEXT NOT NULL,
  published_sha TEXT
) STRICT;

-- The owner's terminal (records 01, 02, and 13): one row per terminal opened,
-- at most twenty a generation. Written when an open is admitted, when the
-- bridge says it started or failed, when it closes, and `last_input_at` at
-- most every thirty seconds while the owner types (record 11's activity).
-- Never read or written per terminal frame: the relay's route lives in the
-- sockets' attachments. Holds no byte of what was typed or shown.
CREATE TABLE IF NOT EXISTS terminal (
  terminal_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'open', 'closed')),
  opened_by TEXT NOT NULL,
  rows INTEGER NOT NULL,
  cols INTEGER NOT NULL,
  requested_at TEXT NOT NULL,
  opened_at TEXT,
  closed_at TEXT,
  close_reason TEXT,
  last_input_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_terminal_generation ON terminal (generation, state);

-- GitHub's CI for the session's branch (records 07 and 14), read by the
-- object's reconcile, the only writer. One row of reading state: when GitHub
-- was last read, the last read's failure (so `ci.read_failed` is committed
-- once per change), the head the schedule follows, how many reads it has had,
-- and whether it has moved on to review comments.
CREATE TABLE IF NOT EXISTS feedback_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_read_at_ms INTEGER NOT NULL,
  last_failure TEXT,
  watched_head TEXT,
  polls INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('ci', 'reviews')),
  last_activity_ms INTEGER NOT NULL
) STRICT;

-- One row per head whose CI the session recorded, the newest five kept.
-- `digest` changes exactly when what the session shows would; `events` bounds
-- the `ci.observed` events one head commits.
CREATE TABLE IF NOT EXISTS ci_head (
  head_sha TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  settled INTEGER NOT NULL CHECK (settled IN (0, 1)),
  events INTEGER NOT NULL,
  observed_at_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_ci_head_observed ON ci_head (observed_at_ms);

-- The newest run of each check for a kept head, as GitHub reported it. Names
-- and app names are GitHub's text. Read when the person asks to fix CI.
CREATE TABLE IF NOT EXISTS ci_check (
  head_sha TEXT NOT NULL,
  check_run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  app TEXT NOT NULL,
  status TEXT NOT NULL,
  conclusion TEXT,
  details_url TEXT,
  completed_at TEXT,
  actions_job INTEGER NOT NULL CHECK (actions_job IN (0, 1)),
  PRIMARY KEY (head_sha, check_run_id)
) STRICT;

-- A Fix CI or Address feedback run (records 14 and 16): which kind, the head
-- or the review items it took up. Its run's end settles the items and
-- decides its push from the stored allowance like any agent's ask.
CREATE TABLE IF NOT EXISTS feedback_round (
  run_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('ci', 'review')),
  head_sha TEXT,
  review_item_ids TEXT
) STRICT;

-- Review comments imported from the session's pull request (record 16), from
-- authors with write access only: a comment from anyone else never gets a
-- row. `body` is GitHub's text, cut to 8,000 characters. `item_key` is
-- `<kind>:<GitHub id>` and is the item's id in events.
CREATE TABLE IF NOT EXISTS review_feedback_item (
  item_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('review', 'review_comment', 'issue_comment')),
  author_login TEXT NOT NULL,
  body TEXT NOT NULL,
  path TEXT,
  line INTEGER,
  review_state TEXT,
  outdated INTEGER NOT NULL CHECK (outdated IN (0, 1)),
  action_state TEXT NOT NULL,
  github_updated_at TEXT NOT NULL,
  run_id TEXT
) STRICT;

-- GitHub's last answer on whether a commenter has write access, by GitHub
-- user id, believed for a day.
CREATE TABLE IF NOT EXISTS review_author (
  author_id TEXT PRIMARY KEY,
  permission TEXT NOT NULL,
  checked_at_ms INTEGER NOT NULL
) STRICT;

-- One row: what the last read of the pull request's comments imported and
-- left out, as counts, and the update time of every imported item by key, so
-- a read tells what changed from one row.
CREATE TABLE IF NOT EXISTS review_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  imported INTEGER NOT NULL,
  no_write_access INTEGER NOT NULL,
  bot INTEGER NOT NULL,
  over_limit INTEGER NOT NULL,
  seen_json TEXT NOT NULL
) STRICT;

-- Record 07: the update from base in flight, one at a time; cleared by the
-- bridge's `git.base.updated` or after `BASE_UPDATE_TIMEOUT_MS`.
CREATE TABLE IF NOT EXISTS base_update_open (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  grant_id TEXT NOT NULL,
  requested_at TEXT NOT NULL
) STRICT;

-- Record 07: an update from base left conflicts. The next commit the bridge
-- makes takes `base_sha` as its second parent, in this generation or the
-- next, whose git grant carries it.
CREATE TABLE IF NOT EXISTS pending_base_merge (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  base_sha TEXT NOT NULL,
  base_branch TEXT NOT NULL
) STRICT;

-- The live preview (record 09): one row per sandbox generation that issued a
-- ticket. `origin` is the tunnel's public origin, asked of the controller
-- once; `last_traffic_at` is preview use, written at most every thirty
-- seconds (record 11's activity). Never read or written per preview request,
-- which never reaches the object. Holds no ticket or cookie.
CREATE TABLE IF NOT EXISTS preview (
  generation INTEGER PRIMARY KEY,
  origin TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  last_traffic_at TEXT
) STRICT;

-- The session's model usage (record 06): one row per provider and model, the
-- sums of what the Model Broker read from the provider's own counters on each
-- call it forwarded. Token kinds do not overlap: `cache_write_tokens` is the
-- short-lived cache write only, and `cache_write_1h_tokens` the 1-hour write.
-- Written once per forwarded call, by key, and held to a fixed number of rows
-- by the statement that writes it. Numbers and the two ids only.
CREATE TABLE IF NOT EXISTS model_usage (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  calls INTEGER NOT NULL,
  interrupted_calls INTEGER NOT NULL,
  long_context_calls INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_write_1h_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  PRIMARY KEY (provider, model_id)
) STRICT, WITHOUT ROWID;

-- What each model's calls cost (record 06, "Cost"), beside `model_usage` and
-- keyed the same: the sum of each priced call's cost in nanodollars when it
-- ended, never recomputed, and the calls OnCue had no price for. `baseline_*`
-- are the tokens the model's row held before its first priced call, which are
-- priced once when read and shown as an estimate. A table of its own because
-- an existing object's tables gain no columns. Numbers, the two ids and one
-- date only; at most one row per `model_usage` row.
CREATE TABLE IF NOT EXISTS model_cost (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  cost_nano_usd INTEGER NOT NULL,
  priced_calls INTEGER NOT NULL,
  unpriced_calls INTEGER NOT NULL,
  last_price_from TEXT,
  baseline_calls INTEGER NOT NULL,
  baseline_long_context_calls INTEGER NOT NULL,
  baseline_input_tokens INTEGER NOT NULL,
  baseline_cached_input_tokens INTEGER NOT NULL,
  baseline_cache_write_tokens INTEGER NOT NULL,
  baseline_cache_write_1h_tokens INTEGER NOT NULL,
  baseline_output_tokens INTEGER NOT NULL,
  baseline_reasoning_tokens INTEGER NOT NULL,
  PRIMARY KEY (provider, model_id)
) STRICT, WITHOUT ROWID;

-- When the ledger above began, and how many calls the last `usage.updated`
-- stated, so a run's end can tell whether the timeline is behind the ledger
-- without comparing every count.
CREATE TABLE IF NOT EXISTS usage_mark (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  since TEXT NOT NULL,
  reported_calls INTEGER NOT NULL
) STRICT;

-- The ledger's projection to D1's usage tables (record 03, "Usage"). The
-- mark is written by the first report a wake sees, and only once: a session
-- whose ledger predates it takes the ledger at that moment as already
-- projected, so its earlier calls never reach D1.
CREATE TABLE IF NOT EXISTS usage_projection_mark (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  since TEXT NOT NULL
) STRICT;

-- The ledger's totals as last handed to a run, per model: at most
-- `MAX_USAGE_MODELS` rows, like `model_usage`. A run's end or a sandbox's stop
-- hands the difference to the run.
CREATE TABLE IF NOT EXISTS usage_projection (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  calls INTEGER NOT NULL,
  interrupted_calls INTEGER NOT NULL,
  long_context_calls INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_write_1h_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  PRIMARY KEY (provider, model_id)
) STRICT, WITHOUT ROWID;

-- Each run's share of the ledger, per model, so its D1 fact can carry the
-- run's absolute totals and a retried fact cannot count twice. Written only
-- when a share is handed over, never per call; read by `run_id`.
CREATE TABLE IF NOT EXISTS run_usage (
  run_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  calls INTEGER NOT NULL,
  interrupted_calls INTEGER NOT NULL,
  long_context_calls INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cache_write_1h_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  reasoning_tokens INTEGER NOT NULL,
  PRIMARY KEY (run_id, provider, model_id)
) STRICT, WITHOUT ROWID;

-- The session's spending limit (record 06, "Spending limit"): the workspace's
-- amounts in cents, copied from D1 when a run starts; what the person allowed
-- past them with the card; whether the warning was stated; and the run the
-- limit paused, until it is continued. One row, read by key on each report.
CREATE TABLE IF NOT EXISTS spend_limit (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  warn_cents INTEGER NOT NULL,
  pause_cents INTEGER NOT NULL,
  raised_cents INTEGER NOT NULL,
  warned INTEGER NOT NULL,
  paused_run_id TEXT
) STRICT;

-- The session list's own facts (records 03 and 25), each written with the
-- event that changes it and only when its value changes, and read by key with
-- every outbox snapshot. `step_*`: the primary agent's call under way, in its
-- timeline words, cleared when that call settles. `pause_*`: a model
-- failure's words for the run that paused on it. `ask_*`: the agent's push
-- ask until a push or a refusal answers it. `changed_files`, `lines_added`,
-- `lines_removed`: the newest session-wide diff, NULL when it changed
-- nothing. Short, bounded words and counts; never content.
CREATE TABLE IF NOT EXISTS list_fact (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  step_run_id TEXT,
  step_tool_call_id TEXT,
  step_text TEXT,
  pause_run_id TEXT,
  pause_text TEXT,
  ask_run_id TEXT,
  ask_pull_request INTEGER CHECK (ask_pull_request IN (0, 1)),
  changed_files INTEGER,
  lines_added INTEGER,
  lines_removed INTEGER
) STRICT;

-- Cards that wait (record 04, "Approval flow"). The key an allowed permission
-- ask is matched by when its run redoes the call on a new sandbox: the
-- bridge's digest of the whole resource and the kind of tool, or a
-- subagent's name with an empty kind. Written at admission when the ask has
-- one; never shown, and never the resource itself.
CREATE TABLE IF NOT EXISTS permission_ask_key (
  approval_id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  tool_kind TEXT NOT NULL
) STRICT;

-- A one-time allowance: a card allowed after its sandbox stopped lets the
-- run's next ask with the same key through once, without a card. Dropped
-- when used, when the run ends, or when the person sends another message.
-- At most a few rows, each from a person's click.
CREATE TABLE IF NOT EXISTS approval_allowance (
  run_id TEXT NOT NULL,
  category TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, category, resource_key, tool_kind)
) STRICT;

-- Serves a reconnecting bridge's "what became of my card": its generation's newest.
CREATE INDEX IF NOT EXISTS idx_approval_generation ON approval (requested_generation);

-- Permission asks and questions admitted per sandbox of a run: one keyed row
-- each, so the bound costs one read, and a run resumed on a new sandbox
-- counts again. The per-run tables above are no longer written.
CREATE TABLE IF NOT EXISTS generation_permission_count (
  run_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  asked INTEGER NOT NULL,
  PRIMARY KEY (run_id, generation)
) STRICT;

CREATE TABLE IF NOT EXISTS generation_question_count (
  run_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  admitted INTEGER NOT NULL,
  PRIMARY KEY (run_id, generation)
) STRICT;

-- Side chats (record 13, "Side chat"): questions about the session answered
-- by its own model, never by the agent. Kept out of the event log, because
-- resume reads that back to the agent and a stored event counts as activity.
-- The chat id counts up and is never reused, so a device still showing a
-- deleted chat cannot open a new one by its number.
CREATE TABLE IF NOT EXISTS side_chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  -- What the chat was first told, byte for byte as it is sent each time.
  digest TEXT NOT NULL,
  -- The newest session_sequence the chat has been told of.
  context_through INTEGER NOT NULL,
  -- Everything the chat sends the model, so a long chat is refused before it is too big.
  stored_chars INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS side_message (
  position INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  -- The question's id is the client's, so a retried question is answered once.
  message_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  state TEXT NOT NULL CHECK (state IN ('answering', 'done', 'stopped', 'failed', 'interrupted')),
  text TEXT NOT NULL,
  -- Questions: what the session did since the last one, as it was sent.
  news TEXT,
  -- Answers: the provider, model, effort, and what the answer cost.
  model_json TEXT,
  -- Answers that did not finish: a fixed category, never the provider's words.
  failure TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_side_message_id ON side_message (message_id);
CREATE INDEX IF NOT EXISTS idx_side_message_chat ON side_message (chat_id, position);

-- The outside connections this session may use (record 06, "Tool
-- connections"): at most ten, set by the user and read with each call.
-- A connection's grant and status live in D1; this is only the choice.
CREATE TABLE IF NOT EXISTS session_tool_connection (
  connection_id TEXT PRIMARY KEY,
  access TEXT NOT NULL CHECK (access IN ('read', 'read_write')),
  chosen_at TEXT NOT NULL
) STRICT;

-- Each outside call the sandbox made: which tool, when, and how it ended,
-- never its arguments or result. Only the newest thousand are kept.
CREATE TABLE IF NOT EXISTS tool_connection_call (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  called_at TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  tool TEXT NOT NULL,
  outcome TEXT NOT NULL,
  result_chars INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL
) STRICT;

-- Outside calls admitted per run; one keyed row, so the bound costs one read.
CREATE TABLE IF NOT EXISTS run_connection_call_count (
  run_id TEXT PRIMARY KEY,
  admitted INTEGER NOT NULL
) STRICT;
