# Data and artifact architecture

**Status:** Approved foundation

## Purpose

OnCue's data has three access patterns, and each gets its own store. A live session needs ordered, transactional state. Lists and policy checks need queries across sessions. Logs, patches, and uploaded files need cheap object storage.

## Storage ownership

| Store | Holds | Authority |
|---|---|---|
| SQLite in each session Durable Object | The session's state, runs, messages, ordered event log, commands and their results, approvals, sandbox generations, checkpoints, and artifact metadata | Wins over D1 for anything local to a session, except the columns "Projection rules" names |
| Cloudflare D1 (`DB`) | Identity and workspaces, connections, secrets, the session index, platform controls, workspace settings, and indexes of artifacts and attachments | Wins for everything that is not one session's |
| Cloudflare R2 (`ARTIFACTS`) | Artifact bytes and the files a person attaches | None. It makes no access decision; every read passes the Worker's authorization first |

D1 never receives streamed tokens, message bodies, or command output. Provider keys, the Modal credential, secret values, push subscriptions, and webhook addresses are stored only sealed, and never in events or projections. Only the Worker touches R2; the object hands out one-time tokens and records results.

## Suggested record model

This is the model as built. The title stays because an applied migration cites it.

### Session database

The schema is `apps/web/worker/session/schema.sql`, run on every wake. There is no migration mechanism, so every statement is `CREATE ... IF NOT EXISTS` and **a change adds a table, never a column**: an existing object keeps the tables it has. The `event` table is the source of truth; `run`, `approval`, `sandbox_attachment`, `checkpoint`, and `artifact` are caches written in the same transaction as the events that prove them.

Each table's comment in `schema.sql` says what it holds and when it is read. They group like this; `schema.sql` has a few smaller ones besides:

| Concern | Main tables | Record |
|---|---|---|
| The session and its log | `session`, `run`, `event`, `command`, `queued_message`, `run_message`, `session_runtime`, `session_tombstone` | 01, 10, 19 |
| Side chats, outside the log | `side_chat`, `side_message` | 01, 13, 19 |
| Exchange with the bridge | `bridge_dispatch` (what is owed, never a credential), `bridge_credential` (a SHA-256) | 01, 04 |
| Sandbox lifecycle | `sandbox_attachment`, `sandbox_stop`, `sandbox_probe`, `create_deadline`, `late_stop`, `generation_environment`, `generation_network`, `terminal`, `preview` | 02, 08, 09, 11 |
| Git | `session_repository`, `session_branch`, `session_existing_branch`, `task_branch_ref`, `branch_rename`, `session_commit_identity`, `session_policy`, `git_push`, `pending_push`, `hidden_checkpoint`, `pull_request`, `pull_request_description`, `base_update_open`, `pending_base_merge` | 07 |
| Checks and GitHub's feedback | `verification_check`, `run_verification`, `run_result_fact`, `check_preference`, `feedback_state`, `ci_head`, `ci_check`, `feedback_round`, `review_feedback_item` | 14, 16 |
| Asks and secrets | `approval`, `approval_request`, `permission_request`, `question`, `session_approval_mode`, `session_approval_rule`, `subagent`, `session_secret`, `session_setup_secret`, `secret_sent` | 08, 09, 12 |
| Artifacts | `artifact`, `artifact_access`, `attachment_access` (tokens as hashes only) | below |
| Model usage and the spending limit | `model_usage`, `usage_mark`, `spend_limit`; for the usage view, `usage_projection_mark`, `usage_projection`, `run_usage` | 06, "Usage" below |
| Outside connections | `session_tool_connection` (the session's choice), `tool_connection_call` (each call's tool and outcome, never its arguments or result; the newest thousand), `run_connection_call_count` | 06 |
| What leaves the object | `outbox`, `notification_outbox`, `notification_mark`, `list_fact` | below, 17 |

The `*_count` tables, with `run_rename_ask` and `run_push_ask`, bound what the sandbox may submit per run or generation. `review_item` is written by nothing. `publish` is read only for what older objects wrote in it.

### D1

The schema is the migrations in `apps/web/migrations/`. An applied migration is never edited.

| Concern | Tables | Record |
|---|---|---|
| Identity | `user`, `external_identity`, `workspace`, `workspace_member` | 05 |
| Session list | `session_index`: one row per session, with its state, repository, branches, model connection, current run, waiting flag, and list facts | "Projection rules" |
| Connections | `model_connection`, `modal_connection`, `github_installation`, `repository_connection` (its network preset too) | 02, 06, 07, 09 |
| Tool connections | `tool_connection` (a sealed outside grant), `tool_connection_flow` (a sign-in in progress, ten minutes), `tool_oauth_client` (a self-registered client id, deployment-wide), `repository_tool_default` (what a repository preselects) | 06 |
| Development secrets | `development_secret`, `development_secret_superseded`, `repository_secret_disclosure` | 08 |
| GitHub | `webhook_delivery` (deduplication), `feedback_watch` (when to read CI and reviews next; scheduling only, never GitHub's text) | 07 |
| Files | `artifact_index`, `message_attachment` | below |
| Environment snapshots | `environment_snapshot` | 08 |
| Workspace settings | `workspace_approval_setting`, `workspace_approval_rule`, `workspace_limits`, `notification_settings`, `push_subscription`, `notification_webhook`, `sidebar_preferences` | 06, 09, 17, 13 |
| Usage | `usage_run`, `usage_sandbox_span`, `usage_day`, `usage_sandbox_day` | "Usage" below |
| Operation | `platform_control` (admission and caps), `deletion_request` (a deletion's work item, then its receipt), `audit_entry` | 22, 19 |

`audit_entry` is written when a repository's network preset changes and when a tool connection is connected, reconnected, or disconnected; nothing reads it. `task` and `projection_cursor` exist and are never written.

`sidebar_preferences` is one JSON object per workspace, read and replaced whole through `/api/sidebar-preferences`; an absent row, or one that does not parse, reads as the defaults (`worker/sidebar/preferences.ts`).

A stored row written before a field existed must stay readable, so a new column is nullable or has a default that means the old behavior.

## Transactional outbox

SQLite and D1 cannot share a transaction, so every commit writes its projection beside itself (`worker/session/outbox.ts`, `enqueueOutboxSnapshot` in `worker/session/object/commit.ts`):

1. The object applies the change and inserts one `outbox` row, a full snapshot of the projected facts with the commit's sequence, in the same transaction.
2. After the commit, and from its alarm, it drains the rows to D1. The drain is the object's own; there is no separate process.
3. D1 applies a snapshot only when `last_projected_sequence` is lower than the row's sequence, so redelivery and reordering change nothing.
4. The row is deleted once applied; its existence is the pending flag. A failure backs off exponentially, at most five minutes, so a D1 outage never becomes a hot loop.

The outbox also carries `environment_snapshot.fact` rows (record 08), and the usage facts `usage.run` and `usage.sandbox_span` ("Usage" below); the statements of both are idempotent. Notifications have their own outbox in the object (record 17).

The session's own view is current at once; a list may briefly lag, and the interfaces tolerate that.

## Session creation ordering

Creation touches both stores, so its order is fixed (`worker/routes/sessions.ts`, `createSession` in `worker/session/object/provisioning.ts`):

1. The Worker authorizes the request, decides admission, and checks the repository, the Modal credential, and the model key. It derives the session id from the workspace and the command id, so a retry reaches the same object.
2. It claims the message's attachments and inserts a `session_index` row in state `creating`.
3. It sends the create command to the object. From here the object is authoritative, and it decides admission again.
4. The object commits the session, the first run, and an outbox row in one transaction. The object awaits that outbox row's first drain before it answers, so the index row has usually left `creating` by the time the create does. If D1 refuses it, the create still succeeds and the row stays `creating` until the alarm's retry.
5. If step 3 fails, the Worker answers the error and the row stays: a timeout looks the same as a slow success.

The session list leaves `creating` rows out. Every five minutes `sweepCreatingSessions` reads at most 100 rows more than an hour old, through a partial index, and asks each row's object whether it ever committed a session. It deletes only a row whose object says no, and only while still `creating`. An object that did commit retries its owed projection, and one that cannot answer keeps its row until the next run.

Because the index row comes first, and a deleted session leaves a receipt, an id in neither table was never a session. The bridge's socket and the one-time-token routes check that before they reach the object (`isKnownSession`), since asking an object nobody created would make it.

## Projection rules

Project only facts needed outside the session, each traced to an authoritative field. Messages, token deltas, terminal output, and large results are never projected.

**In the snapshot:** last activity, the sandbox's provider reference and generation, the ended generation, whether the session waits for the user, the current run and its state, and the list facts. Two fields have their own rule:

- **`state`** moves only out of `creating`. Archiving, restoring, and deleting change the object first, and their routes then write the column, so an older snapshot cannot undo them and a `deletion_pending` row never moves back.
- **`model_connection_id`** is written only by the commit that changes the session's model (record 15), whatever the row's sequence. The value is read when the row is applied, so it is neither lost behind a later snapshot nor moved backwards.

**Written to D1 outside the outbox,** because the ordering guard skips a write that has no new event:

- The ended generation, when a stop revokes credentials and again before each terminate. The broker refuses tokens at or below it, and the column only grows.
- The branch name and the one before its newest rename, in one statement that also checks no other session of the repository holds it (record 07).
- The pull request number, once known.
- The title, at creation and by the naming step (record 15). The snapshot carries a title that is not applied, so an old one cannot undo a rename.

**The list facts** are what a list row shows beside its status, on the browser and the phone (records 13 and 25): `waiting_reason`, why the session needs the person; `activity`, what a working run is doing; and `changed_files`, `lines_added`, and `lines_removed` from the newest session-wide diff. Their words come from `packages/client` (`worker/session/list-facts.ts`), one line of at most 80 characters. They are built from event data redacted before it was stored and from the object's own card titles, never from a message, a file's contents, a tool's output, or a provider's raw error; a command line appears as its timeline row shows it. `list_fact` is written only when a value changes and held in memory, so a snapshot adds no D1 write and, after the first one following a wake or a write, no read of it. The open cards' words are read only while the session waits for the person.

**The workspace is told after the write.** When a drain has applied a snapshot whose list fields differ from the last one this instance saw, the object signals the workspace's open lists (record 01, "The session list's socket"). The branch is written outside the outbox, so `git.push.requested` and `git.branch.renamed` mark the next drain instead.

## Usage

What each workspace spent, per run and per sandbox, so one view can show sessions, harness, model, tokens, estimated cost, and sandbox time over time without waking a session object (migration 0031, `worker/usage/`).

**What is stored.** Counts, ids, and times; never a price, and never content.

- `usage_run`: one row per run and model the run called, with every token kind the ledger keeps (record 06), the calls, the harness, the model connection the run was queued with, and when the run started and ended.
- `usage_sandbox_span`: one row per sandbox generation, with its provider, start, stop, whole seconds, and why it stopped: `idle`, `lifetime_ceiling`, `user_requested`, `failed`, `replaced`, or `stopped` when the stop recorded no cause.
- `usage_day`, per workspace, UTC day, provider, model, and harness, and `usage_sandbox_day`, per workspace and day: the sums of the two tables above, written in the same D1 batch as the rows they sum, so a 90-day view reads a few hundred rows.

There is never a row per model call. Cost is not stored: a reader computes it from list prices, so it is an estimate and follows the catalog's prices.

**Pricing.** Every reader prices through `estimateCost` in `worker/usage/price.ts`, the only code that reads the catalog's prices for usage. It follows the browser's estimate (`costOf` in `packages/client/src/context-meter.ts`): a one-hour cache write with no listed price of its own is charged at the short write's price and flagged as low, reasoning is charged as output, and a model with no listed price is left out and flagged as unpriced. A later model package replaces the catalog lookup in that one function.

**Reading it.** Two routes, both scoped by the control plane, never by the client (`worker/usage/routes.ts`):

- `GET /api/usage?from=&to=&group=day|model|harness|session` reads the caller's own workspace for a range of UTC days, at most 366 and by default the last 30, and wakes no object. The totals and the day, model, and harness views come from the day tables by key prefix. The per-session view also reads `usage_run` and `usage_sandbox_span` through their `(workspace_id, day)` indexes, the runs twice (once for the sums per model, once for each session's runs counted once), joins each session's title from `session_index`, and lists at most 500 sessions, the costliest first. Runs are given only where a run counts once, by model and by session; sandbox time only where it can be told apart, by day, by session, and in the totals. The answer names the day the workspace's first usage was recorded, so a view can say that older sessions have no history.
- `GET /api/sessions/:id/usage` asks the owner's session object for its cost so far (`sessionCostSoFar` in `object/usage.ts`), from its ledger by key: current to the last report, and what a spending limit reads. A caller already in the Worker uses `readSessionCostSoFar`, one Durable Object request.

Settings, Usage shows the first route on the web (record 13) and on the phone (record 25). Both read the last 30 days by default, so a per-session view reads about a third of the 90-day figure below. The words both draw, from the labels to the notes on what the estimate leaves out, are `packages/client/src/usage-view.ts`.

**How a run gets its usage.** The ledger is per model only, because the broker's token names no run (record 06). The object keeps `usage_projection`, the ledger as it stood when it was last handed over. At a run's end (`flushUsage`), the growth since is added to that run's `run_usage` rows and the run's totals are queued as a `usage.run` fact. When a sandbox generation stops, fails, or is replaced (`moveAttachment` in `object/sandbox-lifecycle.ts`, and the two failure writes in `object/provisioning.ts`), a `usage.sandbox_span` fact is queued and any further growth goes to the session's current run, so a report that arrives after its run ended still counts. Calls made while no run is current go to the next run that ends, or to the latest run when its sandbox stops first.

**Through the outbox.** The facts are outbox rows, drained to D1 by the object's own drain like every other projection, so capture adds no Worker request. A run fact carries the run's absolute totals: D1 replaces a run's row only with more calls, and adds only the difference to the day the run was first counted, so a retried, repeated, or reordered fact counts once. A span is added to its day only with its own row. A fact for a session whose index row is gone or `deletion_pending` writes nothing. A fact that cannot be read is logged as `malformed_usage_fact` and dropped, since a retry could never succeed; a D1 failure keeps the row for the drain's backoff.

**Older sessions.** There is no backfill. A session that predates migration 0031 takes its ledger, at its first report after the deploy, as already counted (`usage_projection_mark`), so only later calls reach D1. Its earlier runs, and every sandbox stopped before the deploy, have no rows, and the usage view says that its history starts there.

**Deletion.** Record 19's `d1` step subtracts the session's rows from both day tables, drops a day row left with no runs or spans, and deletes the rows, keyed by the session and the request's workspace, in its one batch.

**The free-plan budget.** OnCue stays inside Cloudflare's free plan. Its daily limits as published on 2026-12-03 (Workers limits, D1 pricing and limits, Durable Objects pricing, and the D1 changelog of 2026-09-01 on developers.cloudflare.com):

| Service | Free-plan limit |
|---|---|
| Workers | 100,000 requests a day; 10 ms of CPU per request |
| D1 | 5,000,000 rows read and 100,000 rows written a day, 5 GB stored; the counts reset at 00:00 UTC, and since 2026-09-01 a query past a limit fails. Writing an indexed column writes one more row per index. |
| Durable Objects (SQLite) | 100,000 requests a day; 5,000,000 rows read and 100,000 rows written a day |

What a fact costs D1, measured per model (`worker/usage/project.test.ts`, "what a fact costs D1"): a run fact's first application reads 2 rows and writes 5; a top-up reads 5 and writes 2; a repeat reads 4 and writes none. A span reads 2 rows and writes 5.

| A heavy day: 100 runs of 1.5 models each, 50 sandbox spans, each span topping up its run | Rows | Share of the free plan |
|---|---|---|
| D1 written: 150 × 5 + 50 × 5 + 75 × 2 | about 1,150 | 1.2% of 100,000 |
| D1 read by the projection: 150 × 2 + 50 × 2 + 75 × 5 | about 775 | under 0.1% of 5,000,000 |
| D1 read by a 90-day view by day, model, or harness: the day tables by key prefix | a few hundred | |
| D1 read by a 90-day per-session view: `usage_run` twice through `idx_usage_run_workspace_day`, one row per run and model, plus spans and titles | about 27,000 at this rate; 20 such views a day read 540,000 | 10.8% of 5,000,000 |
| Worker requests | none for capture; one per view | |
| Session object, at a run's end with 16 models (record 01, "Read cost") | 36 read, 32 written, and one more outbox drain | |

## Rebuilding and reconciliation

Not built (`../roadmap.md`, "Accounts and stored data"). Projections must stay reconstructable from the session objects, and reconciliation has to exist before a projection backs compliance evidence or an irreversible policy action. The usage tables back only a view of estimates: a spending limit reads the session object's own ledger, never them. A usage fact is retried until D1 takes it, so only a malformed one is lost, and each object keeps `run_usage`, from which its run facts could be queued again.

## Artifacts

An artifact is metadata in the session, a compact row in `artifact_index`, and immutable bytes in R2 under `workspaces/{workspace}/sessions/{session}/runs/{run}/{artifact}` (`artifactObjectKey` in `worker/artifacts/policy.ts`). The key organizes data and grants nothing. A changed result is a new artifact.

### Upload and download flow

Uploads stream through the Worker on the R2 binding, because presigned URLs would need an R2 credential in the Worker.

1. The bridge declares an artifact with `artifact.uploading`.
2. The object checks it against `ARTIFACT_LIMITS` (25 MiB for one artifact, 100 MiB for one run). It commits `artifact.failed` at stage `authorize`, or sends a `bridge.grant` of kind `upload` with a one-time token that lives ten minutes. Only the token's hash is stored. Once the sandbox's stop has begun revoking, there is no grant.
3. The bridge sends `PUT /api/sessions/:id/artifacts/:artifactId`. The Worker spends the token and streams exactly the declared length into R2, which verifies the SHA-256 the bridge sent.
4. Only after R2 accepts the object does the session commit `artifact.created`; the Worker then writes `artifact_index`. A failure there costs discovery, never the artifact. A length, checksum, or storage failure commits `artifact.failed`, and bytes the session no longer wants are deleted.

An upload that never started is failed after a terminate or a loss, or when the run's next declaration finds its token expired, so nothing stays uploading. A failed artifact does not count toward the run's limit.

`GET /api/sessions/:id/artifacts/:artifactId` authorizes the owner and serves the bytes as an `application/octet-stream` attachment with `nosniff` and `content-security-policy: sandbox`, never under the type the sandbox declared. A missing object answers `404 artifact_unavailable`. `GET .../restore` gives a new generation's bridge a patch bundle for its own one-time token.

Unverified: an upload to the hosted deployment's own bucket. Running a check in a hosted session and downloading its log would settle it.

### Message attachments

A person's files arrive before the message that carries them, sometimes before the session exists, so they belong to the workspace until a message claims them (`worker/attachments/`, `ATTACHMENT_LIMITS` in `packages/protocol/src/attachments.ts`).

- `POST /api/attachments` decides the type from the bytes, never from the name or declared type (`sniffAttachment`): PNG, JPEG, GIF, or WebP up to 10 MiB; PDF or UTF-8 text up to 5 MiB; never HTML, SVG, or script. It refuses a declared length over 10 MiB before reading. Bytes go under `workspaces/{workspace}/attachments/{attachment}`. At most 50 wait unsent per workspace.
- The Worker claims the first message's uploads, the object a later message's. A claimed row is never claimed by another session. At most 10 per message.
- `DELETE /api/attachments/:id` removes an unclaimed upload. One unclaimed for a day is swept, bytes first (record 19).
- `GET /api/sessions/:id/attachments/:attachmentId` serves the owner an image inline as its sniffed raster type and anything else as a download, always with `nosniff`, a sandboxing content security policy, and `Cross-Origin-Resource-Policy: same-origin`.
- `GET .../attachments/:attachmentId/content` is the bridge's fetch, with a single-use token for that attachment and generation.

Attachments are not in `artifact_index`, which needs a run and a producer.

### Unchanged repository files

OnCue stores no copy of a file the session never changed. `GET /api/sessions/:id/files?path=` (`worker/routes/session-files.ts`) reads it from GitHub at the session's base commit, without waking the object, under a `contents: read` token narrowed to one repository and revoked afterwards. Previews (at most 1 MiB) are cached in the Workers Cache API by repository, commit, and path, and the cache answers only after every ownership check has passed. Downloads (at most 20 MiB) are not put in that cache. Responses are text, a raster image recognized from its bytes, or a download, with the same safe headers. Unverified: whether that cache ever answers on a `workers.dev` host. Reading a file twice on the hosted deployment and looking for the second GitHub call would settle it; a miss is only slower.

## Retention and deletion

Record 19 owns both. An artifact's class is fixed at creation (`classificationFor`): a checkpoint's patch bundle is essential evidence, kept for the session's life; everything else is temporary and recorded to expire after 90 days, which nothing enforces yet.

## Security and privacy

- Every record belongs to a workspace, and a session id alone grants nothing.
- Every artifact and attachment read passes an authorization check, or spends a one-time token.
- Secrets are redacted before events and logs are committed (record 08).
- Checksums catch incomplete or corrupted transfers.
- Production data is never copied into a sandbox because a task asks for it.

Regional placement of the data is not designed.

## Why not Postgres or a vector database

Postgres would add a provider, connection management, and a second source of truth before the workload needs it. D1 is enough for global metadata, and the data-access code avoids unusual D1 behavior so a move stays possible. A vector index would add ingestion, freshness, permission, and deletion work before any retrieval problem has been measured; if one is ever added, it is derived data, never the authority for documents or permissions.

Revisit the storage design when cross-session transactions become necessary, D1 limits come close, people need full-text or semantic search across large histories, retention becomes region-specific, or mutable collaborative documents become a main artifact type.

## Failure behavior

- **D1 unavailable.** Running work continues. Creating a session, or starting a run from a new message, needs the admission row and fails closed (record 22). Outbox rows stay pending.
- **R2 unavailable or unbound.** The artifact is never announced as created; `artifact.failed` is committed. Attachment routes answer 503 with no bucket bound.
- **Duplicate or late projection.** Ignored by the sequence guard.
- **Missing R2 object.** A download answers `artifact_unavailable`; metadata is kept.
- **Session database unavailable.** The session cannot act. D1 is never promoted to session authority.
