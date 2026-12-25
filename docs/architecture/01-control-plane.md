# Control plane and session orchestration

**Status:** Approved foundation

## Purpose

The control plane accepts requests, applies platform rules, coordinates sessions, and keeps clients informed while work runs remotely. It stays responsive when an agent works for a long time or a sandbox fails.

It is built from Cloudflare Workers and SQLite-backed Durable Objects. The Worker (`apps/web/worker/index.ts`) handles stateless API concerns. One Durable Object per session (`SessionObject` in `apps/web/worker/session/session-object.ts`, with its logic in `apps/web/worker/session/object/`, built on the Cloudflare Agents SDK's `Agent`) owns that session's ordered state and realtime connections. One small Durable Object per workspace (`WorkspaceObject` in `apps/web/worker/workspace/`) holds the sockets of its open session lists.

## Responsibilities

| Component | Owns |
|---|---|
| Worker | Authentication (Clerk's session cookie, or a native client's bearer; record 05), the allowlist and ownership check before routing (`worker/auth/authorize.ts`), request validation, global records in D1, routing a session id to its object, and GitHub webhooks. It returns promptly and never stays active for the length of agent work. |
| Session Durable Object | The run and sandbox state machines, the ordered event log, commands and their idempotency records, messages, approvals, Git policy, the current sandbox generation, what it owes the bridge (`bridge_dispatch`), the stop sequence (`sandbox_stop`), connected clients and their replay, and the outbox to D1 (record 03). |
| Workspace Durable Object | The sockets of the workspace's open session lists, and nothing else: no storage, alarm, or timer ("The session list's socket"). |

Every change to a session passes through its object, which orders concurrent activity from users, webhooks, and the sandbox. One object and one SQLite database per session gives isolation (a busy session locks nothing shared), one sequence per session, local transactions (a state change, its event, and its outbox row commit together), and horizontal scale. The cost is that session databases are not globally queryable; D1 projections cover discovery and reporting.

## Run operational state model

A session stays open across runs; a terminal run does not close it. Each line below is one allowed run transition. `pnpm check-records` compares this block with `RUN_TRANSITIONS` in `packages/protocol/src/states.ts` and fails when they differ.

```text
created -> queued
created -> cancelled
queued -> provisioning
queued -> cancelled
provisioning -> ready
provisioning -> cancelled
provisioning -> failed
ready -> running
ready -> cancelled
ready -> failed
running -> waiting_for_approval
running -> paused
running -> interrupted
running -> verified
running -> completed_with_warnings
running -> completed
running -> blocked
running -> failed
running -> cancelled
waiting_for_approval -> running
waiting_for_approval -> paused
waiting_for_approval -> interrupted
waiting_for_approval -> cancelled
waiting_for_approval -> blocked
paused -> provisioning
paused -> cancelled
interrupted -> provisioning
interrupted -> cancelled
interrupted -> failed
```

`cancelled` is reachable from every non-terminal state, because a run the user cannot stop is a run the user cannot escape.

| State | Meaning |
|---|---|
| `created` | Exists durably, not yet queued. |
| `queued` | Waiting to provision or attach compute. |
| `provisioning` | A sandbox is starting or being restored. |
| `ready` | The sandbox is connected and can accept a command. |
| `running` | The agent is working. |
| `waiting_for_approval` | The next protected action needs a human decision. |
| `paused` | Durable state kept, active work stopped. |
| `interrupted` | Compute was lost; the run can resume from a durable checkpoint. |
| `verified` | A checks run in which every required check passed with durable evidence (record 14). |
| `completed_with_warnings` | A checks run whose verification is incomplete, failed, skipped, or inconclusive; also the object's downgrade of a refused `verified`. |
| `completed` | Shown as "Done": a prompted run ended with no checks, saying whether it changed files (record 14). |
| `blocked` | Cannot continue without access, information, or a decision. |
| `failed` | Stopped by an error that was not recovered. |
| `cancelled` | Stopped by the user or by policy. |

A terminal run stays readable. A follow-up creates another run in the same session on the same task branch.

### Losing a sandbox

A run and its sandbox are separate state machines (record 11 holds the sandbox's). When a sandbox leaves `active`, the run's next state depends on how it left and whether a checkpoint exists:

| Sandbox left as | Checkpoint known | Run becomes |
|---|---|---|
| `stopped` by the idle stop | either | unchanged: the idle stop starts only when no run is queued, starting, running, or waiting for approval, except a run that waits only on the user's question (record 12) or on a card (record 04), which it pauses; a card's run waits the longer of the idle period and ten minutes first |
| `stopped` by the user | either | `cancelled`, for a run that has not ended |
| `replaced` | yes | `interrupted`, then `provisioning` on the new generation |
| `replaced` | no | `interrupted` |
| `failed` | yes | `interrupted` |
| `failed` | no | `failed` |

A model change whose run cannot start in the attached sandbox also stops it with the idle stop's steps, with the changed run queued; that run is unchanged and starts on the next generation (record 15).

A run already in `provisioning` or `ready` when its sandbox fails moves to `failed`, because no agent work has started that a checkpoint could restore. A run in `waiting_for_approval` follows the `running` rules, and its card stays open: the harness's held call died with the sandbox, so an answer given later resumes the run on a new generation with a message saying what was decided (record 04, "Cards that wait"). The planned replacement ends the card instead, with `run_paused`, because it restarts the run at once and the agent asks again if it still needs to. A checkpoint is known when the session has committed any `repository.checkpointed`. With none, an executing run whose sandbox the provider confirms gone fails at stage `execution`, because the task branch holds only the base commit. The generation's credentials are revoked before the loss is committed, and the loss, `sandbox.credentials_revoked`, and the run's outcome commit together.

## Commands and idempotency

Every mutating request carries a unique command id. The object stores each processed command and its result in the `command` table; a retried command gets the stored result back rather than being applied twice, so the object will return the earlier result for approvals, sandbox creation, and external actions alike. A command is accepted only when it is valid for the current state (`canIssueCommand` in `@oncue/protocol`, applied in `worker/session/commands.ts`).

## Run admission

Before a session is created or a `run.start` is admitted, `decideAdmission` in `worker/admission.ts` checks the `platform_control` row in D1. The Worker calls it on the create route (`worker/routes/sessions.ts`), and the object again (`decideAdmissionNow`) for that create, for a `run.start` from a socket, and for a run it starts itself (checks before a push, a CI fix, a review round). Continuing an open run and releasing a held message are not checked (record 22). An unreadable or malformed row refuses (fail closed); `run_admission = 'stopped'` refuses; work already running continues. The Worker also refuses a user who is not on the allowlist.

Not built: the concurrent-sandbox caps cannot fire, because every caller passes zero for both counts. Nothing writes `platform_control` except its seed, and there is no operator route to terminate a session by id. Record 22 describes the emergency controls; the missing parts are in `../roadmap.md`.

## Realtime connections

The object is the broadcast authority. It validates and commits an event, assigns the next session sequence, and only then broadcasts it. A client must never rely on a message that was not durably committed. The owner's terminal is the one exception, and it is not a message about the session: its frames (record 04, "Terminal frames") are relayed between the bridge and the one browser socket attached to the terminal, never committed, stored, or replayed, and nothing durable is derived from them. Only its opening and closing are events.

A client sends its last applied sequence on connect and receives everything after it. The server replays committed events before resuming live delivery, in batches of at most 200 events and 512 KiB (`DEFAULT_REPLAY_LIMITS` in `worker/session/replay.ts`). A batch concatenates each row's stored envelope, so replay cannot drift from what was broadcast. Hibernating WebSockets keep idle connections open without keeping the object running.

A phone client sends a keepalive text every 25 seconds while its socket is open (record 25), because mobile networks drop quiet sockets silently. The object sets `KEEPALIVE_REQUEST` and `KEEPALIVE_REPLY` (`packages/protocol/src/keepalive.ts`) as its automatic WebSocket response, so the runtime answers it without waking the object or calling `webSocketMessage`. The pair applies to every socket the object accepts; no browser or bridge frame is that exact text, and a bridge that sent it would only be answered.

### The session list's socket

`GET /ws/workspace` (`worker/workspace/ws.ts`) joins an open session list to its workspace's object (`idFromName` of the workspace id). The object sends two frames (`packages/protocol/src/workspace.ts`): `workspace.connected` once, and `workspace.list_changed` with a pace. Neither names a session or carries its data; the client reads `GET /api/sessions` for the answer, so the list has one source and one authorization path.

- **Who signals.** The session object, after a projection reached D1 and only when a field the list shows moved (`worker/workspace/session-signal.ts`), or with a push or rename that may have moved the branch; the archive, restore, and delete routes and the naming step, after their own D1 writes. A signal is an RPC (`listChanged`) reached only through the binding, and it never fails the change it reports.
- **Pace.** `now` is a session that appeared or left, its name or branch, its run's state, or its "needs you" and the reason. `soon` is a working run's activity line or its change totals.
- **The client** (`packages/client/src/workspace-socket.ts`) reads once on every connect, so whatever happened while it heard nothing is in that read, then at most once a second for `now` and once in five seconds for `soon`, however many sessions change. A hidden browser tab passes over `soon`. It sends the phone's keepalive, browser included, which the runtime answers; any other message closes the socket with 1008.
- **A lost signal** is recovered by a read every five minutes. A signal the object could not send is forgotten, so the session's next projection signals again.

### Connection authentication

A browser cannot put an authorization header on a WebSocket upgrade. `worker/routes/ws.ts` authenticates the upgrade with the Clerk session cookie (including Clerk's suffixed `__session_<suffix>` form), or a native client's bearer token under the same rule as the HTTP API (record 05, "Native clients"), resolves the user and workspace, confirms ownership, and forwards a fresh request that carries only the verified `x-oncue-user-id`, so the bearer never reaches the object and the object holds no state for it. The object refuses a socket whose user is not the session's owner and stamps every command from that socket with the verified user. A denial arrives as close code 4401 or 4403 rather than an opaque 1006.

Deleting a session closes its open browser sockets with 4403 and refuses new ones (record 19). Not built: a short-lived connection ticket as an alternative to the cookie (considered for native clients and not chosen, record 05), and closing an open browser socket when the user signs out or the account is disabled.

The session list's upgrade authorizes the user the same way, with no session to own. The Worker chooses the object by the workspace that answer names and forwards a fresh request with only `x-oncue-workspace-id`, and the object refuses one that does not name itself. Like a session socket, it is not authorized again while it stays open; its frames carry no data, and each read that follows is authorized.

The bridge authenticates its upgrade (`worker/routes/ws-bridge.ts`) with the bootstrap credential of one session and one sandbox generation. The Worker cannot check that credential, whose hash lives only in the object, so it hands the upgrade to the object; but first it asks D1 whether the session id was ever recorded (`isKnownSession` in `worker/session/known-session.ts`: the `session_index` row by primary key, or a deletion receipt through `idx_deletion_request_session`). An id nobody created is refused with 404 there, because waking its object would create one, schema and all, that nothing removes. The one-time bearer routes for artifacts and attachments ask the same question before they wake an object. An unreadable D1 answers yes: the object still checks the credential, and a sandbox must not lose its session to a failed read. The object compares it with the stored SHA-256 and closes sockets from any other generation (close code 4000).

## Read cost

Cloudflare bills a Durable Object by rows read, and on the Workers Free plan any daily limit blocks every Durable Object on the account until the limit resets. Every bridge frame, every client message, and every alarm rearm is a request, so a read that grows with the event log is multiplied by traffic. A full-log scan per bridge frame, fed by an unbounded replay exchange, once used a day's quota in minutes. The rules:

- **Every per-frame or per-rearm read uses an index that serves its `WHERE` and its `ORDER BY`.** The duplicate-event check is one lookup on the unique `event_id` index. The event table carries `idx_event_type_generation (event_type, sandbox_generation)` and `idx_event_generation (sandbox_generation)` (`worker/session/schema.sql`), and `idx_event_primary_type`, the first of those over only the rows that carry no subagent's `agentId`, which the resume replay reads the primary agent's messages and tool calls through. A partial index serves only a query whose `WHERE` implies the index's own, so `idx_event_generation_runtime_sequence` (partial on `runtime_sequence IS NOT NULL`) cannot serve `WHERE sandbox_generation = ?`.
- **Every read is bounded.** A hot-path read walks an index and stops at the first match or a fixed limit; it never aggregates over a whole generation. Rarer reads are bounded too: the resume context reads each event type once per resume, each with its own row limit (`REPLAY_READS` in `worker/session/resume-replay.ts`).
- **Every exchange loop with the bridge is bounded on the object's side.** The sandbox is untrusted, and a buggy bridge looks the same as a hostile one. After `MAX_REPLAY_ASKS` (3) `replay_from` asks on one socket with nothing admitted in between, the object logs `replay_unavailable` and closes the socket with 4001 (`handleIngestRejection`; the count is per socket and resets when a frame is admitted). `MAX_OUTCOME_REFUSALS`, `MAX_PROPOSAL_REFUSALS`, `MAX_APPROVAL_REFUSALS`, and `MAX_QUESTION_REFUSALS` (3 per socket; for approvals also `MAX_SESSION_APPROVAL_REFUSALS`, 12 per generation) bound refused `run.verified`, `policy.proposed`, `approval.requested`, and `question.asked` frames the same way (`worker/session/object/constants.ts`). The bridge also stays silent when its 4,096-frame resend ring of sent frames cannot reach the sequence asked for (`replayFrom` in `services/bridge/src/agent-io.ts`), but the object does not rely on that.
- **A refused frame is not free.** It writes nothing but still pays for every read made before the refusal.
- **A fix round's end reads nothing more for a run that is no round.** The round's row is joined into the read of the run's push ask (`afterRunEnded`), which a run that is no round already made and finds empty. A review round's end reads its items by key, at most twenty. A read of the pull request's comments reads one row of what the session holds (`review_sync`), the author answers, and one row per changed item, at most 30 a read (`MAX_ITEMS_PER_RECONCILE`), so a read of a hundred comments stays within a committing wake's budget.
- **GitHub's CI reads nothing per frame** (record 07). A landed push only sets the next read's time in memory and writes D1's schedule; the alarm reads nothing for it unless a read is due; a webhook's poke reads one row and rearms. The read itself runs outside every frame, from a poke, the alarm, Refresh, or the cron, and stays within a wake's budget with a hundred checks (twice that when it commits, as other wakes that commit), which `session-read-cost.test.ts` holds.
- **Environment snapshots read nothing per frame** (record 08). A provisioning reads `session_repository` once and makes one D1 query by `idx_environment_snapshot_key`; a git grant send reads its generation's `generation_environment` row by key; only an `environment.snapshot_ready` frame starts a save, which reads that row and the attachment by key.
- **No preview byte reaches the object, and its two frames read no row.** The browser talks to the sandbox's tunnel (record 09). `webSocketMessage` relays a bridge frame starting `{"type":"preview.` before it reads the session (`object/preview.ts`): a ticket answer settles a waiter in memory, and an activity note is held in memory and written at most every 30 seconds, one keyed `UPDATE`. A ticket request, one per user action and at most 30 a minute, reads the attachment, the stop row, the newest `runtime.connected` through `idx_event_type_generation`, and the generation's `preview` row: four rows, and one write only for the generation's first. The lifecycle reads the preview mark once a wake. `session-read-cost.test.ts` holds both: 200 frames, 0 rows; a ticket, at most 4.
- **An outside connection call reads a few keyed rows** (record 06, "Tool connections"). `webSocketMessage` hands a frame starting `{"type":"connection.request"` to `object/tool-connections.ts` before `handleBridgeFrame`. The in-flight and per-minute bounds are held in memory. A call reads the session row, the session's choices (one read of at most ten rows), and its run's counter by key, then upserts the counter; a call that reaches the vendor inserts one log row and deletes by key range the row a thousand behind it. The vendor's rows are in D1, not here. `session-read-cost.test.ts`, "rows read for outside connection calls", holds at most 4 rows a frame with none chosen.
- **A terminal frame reads and writes no row.** `webSocketMessage` relays a frame starting `{"type":"terminal.` before it reads the session (`object/terminal.ts`). The route is in the sockets' attachments: the browser socket's holds its user and the terminal it is attached to, the bridge socket's says it is negotiated, and its tag names the generation. Cloudflare keeps an attachment through hibernation, up to 16,384 bytes, and loses it when the socket closes ([WebSockets API](https://developers.cloudflare.com/durable-objects/api/websockets/)); it is not storage: Cloudflare bills a Durable Object's storage as SQL rows read and written, key-value calls, and `setAlarm`, and lists nothing else ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)). The relay's bounds are held in memory and reset on eviction, which needs ten quiet seconds a flood never gives. Only an attach (at most three rows), the bridge's `started`, `failed`, or `exited` (one row and a commit), and the owner's typing, written as activity at most every 30 seconds (one row), touch storage.
- **The terminal's loops are bounded on the object's side too.** Over each 10-second window the object relays at most 320 frames and 20 MiB from a bridge socket, twice the bridge's own limits, and at most twice the 128 KiB credit window past the browser's acknowledgement; a window with more than 64 frames dropped (past those bounds, unviewed, or not a terminal frame) is a strike, and the third strike closes the terminal with `rate_exceeded`. A fourth report for a terminal the object did not open closes the bridge socket with 4001 (`MAX_TERMINAL_REFUSALS`). A browser socket sending more than 640 frames in a window is detached with `rate_exceeded` on its third. Every incoming WebSocket message also counts toward Cloudflare's request billing at 20 messages to one request, against 100,000 requests a day on the Workers Free plan, and keeps the object awake, so the frame rate is bounded as well as storage: at the bridge's 16 frames a second, an hour of continuous output costs about 2,900 requests, and output alone never holds the sandbox up (record 11).
- **The session list's facts add no D1 write and one keyed read per commit** (record 03, "Projection rules"). They ride the outbox snapshot each commit already queues, so the drain's one `UPDATE session_index` per row carries them and no new statement or write path exists; an output chunk or a token delta is never stored, so it never reaches them. The facts live in the one-row `list_fact`, written in the commit's transaction by the event that changes one (`recordListFact`, called from `insertEventRow`) and only when its value differs: a call becoming the primary agent's step is one row written and its end one more, and arguments still streaming, a repeated report of the same call, its start, its output, and every other event write nothing. The row is held in memory per object and read by key once a wake and again only after a write changed it, once in the writing commit (which could still roll back, so that read is not kept) and once in the next; the open cards' words (an approval's title, the question count, the proposal) are read only while `readWaitingForUser` already says a card is open, and the policy and pull request rows only for an agent's push ask whose run has ended. The activity therefore changes no more often than the stored events that already project, and needs no timer of its own.
- **A card that waits costs nothing per frame, and the alarm does not sweep cards** (record 04, "Cards that wait"). A card has no deadline, so a rearm reads whether the current run's card is open only while the run is `waiting_for_approval`, one row through `idx_approval_open`. Every change that can end a card (the bridge's pause, a stop's revoke step, the planned replacement, a cancel, a message) sweeps in its own handler. A `bridge.withdraw` frame reads at most two rows by index: the open card its reference names, or else its generation's newest card through `idx_approval_generation`, whose decision is sent again; a reconnect makes that second read once. The per-sandbox counts of asks and questions are one keyed row each (`generation_permission_count`, `generation_question_count`), and an answer given after the run parked makes two keyed reads.
- **A phone's keepalive reads no row and never reaches the object.** The runtime answers it from the automatic response set in the constructor; it still counts toward request billing like any WebSocket message, one every 25 seconds per open phone socket in the foreground, and nothing while the app is in the background.
- **Network presets read nothing per frame** (record 09). A provisioning makes one D1 query by `idx_repository_connection_workspace_repo` before it commits, writes its generation's `generation_network` row in the commit, and reads it back once by key for `sandbox.attached`; when D1 fails it reads the newest row once, on the primary key. A `run.start` admission reads its generation's row by key only while the object does not know the note was told, so after the first run of a wake it reads nothing (`session-read-cost.test.ts`, "rows read for the network preset").
- **Notifications are decided from what the commit already read** (record 17). Each commit's snapshot reads whether a card is open and the current run's state; `noteAttention` classifies those and compares the class with the last one, which is held in memory and read from the one-row `notification_mark` once per wake. The next due notification is held in memory the same way (read once per wake through `idx_notification_outbox_due`), so the drain and `rearm` run no notification query on a frame unless a row can be due. A due row's re-check reads the open cards, the run, and the session once, from the alarm.
- **The usage ledger costs a few keyed rows per model call, and is read whole only to be stated** (record 06). The Model Broker reports each call it forwarded to the object (`POST /internal/usage`), which is one Durable Object request per model call. A report that is only added reads five rows and writes two: the session row, the current run's row, its model's `model_usage` row twice in the one statement that adds to it (`recordUsage` in `object/usage.ts`), and its `model_cost` row once by key to add the call's cost (`addCallCost` in `object/usage-cost.ts`). A model's first report since costs were stored also opens that row from its usage row, two more keyed reads and one write. A wake's first report also tries to write the one-row `usage_mark`, one more row. A model the ledger has no row for is counted against the rows there, at most `MAX_USAGE_MODELS` (16), and past that it is refused and logged, having read 19 rows and written none. A body that is not a report runs no query. Stating the ledger as `usage.updated` reads the mark and every model's row by primary key, at most 17 rows, writes the mark, and is otherwise one commit like any event the object mints. The object's side bounds how often: on a report, at most once in 60 seconds while a run is running or waiting for an approval (`USAGE_EMIT_INTERVAL_MS`; the time is held in memory, so a wake's first report is stated); on a report that finds no run working, at once, but at most four more times within that interval (`MAX_QUIET_USAGE_EMITS`), because code in the sandbox can call a model whenever it likes; and at the bridge's run end when the calls stated differ from the calls held (`flushUsage`), which for a session with no ledger is one empty read. Reading the cost (`GET /api/sessions/:id/cost`, record 06, "Cost") is one Durable Object request that reads the session row, the mark, and at most 16 usage rows each joined to its cost row by key; it writes nothing and the object makes it only when asked. `usage.updated` is not sandbox activity (record 11), so the rearm's read of the generation's last activity passes over at most those few events. Each added report then checks the spending limit (record 06, "Spending limit") from memory held per object (`object/spend-gate.ts`), so a held report still reads five rows. The memory is filled once a wake, from one row of `spend_limit` by key and the ledger's rows by primary key, at most 17 rows; after that each committed report adds its own amounts to it, as the statement that wrote them did, since that statement is the ledger's only writer. A write of `spend_limit` makes the next read go to the table, and that read is kept only from the following commit, as for the list facts. The check writes only when it warns or pauses, each once. A `spend.raise` plans from the same memory. A run's start reads the workspace's amounts from D1 once and writes the one row only when they differ from the session's copy.
- **Handing usage to a run for the usage view costs rows bounded by the ledger, once per run end and per sandbox stop** (record 03, "Usage"; `projectRunUsage` and `recordSandboxSpan` in `object/usage.ts`). A wake's first report also tries to write the one-row `usage_projection_mark`; a session whose mark was new copies its ledger into `usage_projection` once, at most 16 rows. At a run's end, after the ledger is stated, it reads the ledger and `usage_projection` (at most 16 rows each), adds each grown model to the run's `run_usage` row and replaces its `usage_projection` row (two keyed writes a model), then reads the run's totals (at most 16), its `run` row, and its `run.queued`, found through `idx_event_type_generation` newest first, since the current run is the newest, so earlier runs are not walked. With 16 models that is 36 rows read and 32 written; with no ledger it reads nothing. The fact is an outbox row, and the run's terminal frame was already drained, so the run's end drains once more, inside the same request. A sandbox's stop, failure, or replacement reads the session row, the attachment, and its stop cause by key, queues the span, and hands over growth as above. Nothing is read or written per model call beyond the mark.
- **Side chats read nothing per frame** (record 13, "Side chat"). Their two tables, `side_chat` and `side_message`, are read only by the side-chat routes; `session-read-cost.test.ts` fails if a bridge frame runs a query on either. A first question reads the newest stored events once for its digest, newest first by sequence, at most 1,200 rows and 4 MiB (`SIDE_READ_BYTES`); the test measured 1,255 rows against a 5,000-row log. A later question reads at most 300 events after the chat's last, and the test holds it under that plus 100. The answer streams as outgoing socket frames every 100 ms, which Cloudflare does not bill as requests. Against the Workers Free plan's daily limits (Cloudflare's Durable Objects pricing page, last updated 2026-11-13, read 2026-12-03): a question is one Durable Object request of 100,000, a first question about 1,255 rows read of 5 million, and an exchange 22 rows written of 100,000 for a first question and 20 for a later one, measured by the same test, about half of them the usage ledger's report of the call. The tightest is duration, 13,000 GB-s: the object cannot hibernate while an answer streams, so at 128 MB a 30-second answer is about 3.75 GB-s, and one that runs its full 180 seconds about 22.5 GB-s. Storage is bounded per chat by the 400,000-character limit and per session by ten chats, against 5 GB per account and 1 GB per object.
- **The messages waiting for the next run are read only when they change or a client connects, never per frame** (record 10). The list is read through the partial index `idx_queued_message_open`, which holds only the waiting rows, with `LIMIT 20` (`MAX_HELD_MESSAGES`), so its cost is bounded by what waits, not by every message released before. It is read once per client connect, after the replay, and once after each hold, release, edit, removal, or Send now, to broadcast the whole list as a `queue.state` frame; a `run_next` follow-up's admission counts the waiting rows through the same index. `session-read-cost.test.ts` holds both: 2,000 released rows behind 3 waiting cost at most 8 rows for the count and the list, and a run of bridge frames reads the queue not at all.

**The session list is a D1 read, and a signal says when.** `GET /api/sessions` reads the workspace's `session_index` rows and wakes no object. It is read on the triggers records 13 and 25 name, on the workspace socket's signals, and on a timer (`pollDelayFor` in `apps/web/src/features/home/session-list.ts` and `apps/mobile/src/sessions/use-session-list.ts`):

| | Socket up | Socket down, a run working | Socket down, none working |
|---|---|---|---|
| Visible browser tab | every 5 minutes | every 4 seconds | every 5 minutes |
| Hidden browser tab | every 5 minutes while a run works, else never | every 30 seconds | never |
| Phone, list on screen and app in the foreground | every 5 minutes | every 4 seconds | every 15 seconds |

A phone under a session screen or in the background has no socket and reads nothing. A phone build from before the socket polls as in the two right-hand columns.

**A signal reads no row.** The drain compares the list's fields in memory, and one session signals at most once a second for `now` and once in five seconds for `soon`, with the last change held for the end of the gap by a timer of at most five seconds. A drain with no commit before it in a wake reads one row, once. After a wake there is nothing to compare with, so the first projection signals whatever it changed. `soon` is therefore at most 720 object requests an hour for a run whose activity never stops changing, and 720 reads an hour for each visible list, where the 4-second poll was 900.

Against Cloudflare's free plan (read 2026-12-02: 100,000 Worker requests, 100,000 Durable Object requests, 13,000 GB-s, and 5 million D1 rows read a day), eight hours of a run that changes all the time, with one tab visible and one hidden all day, come to:

| | A day | Share |
|---|---|---|
| Durable Object requests: signals, keepalives at 20 messages to a request, connects | about 6,100 | 6 % |
| Worker requests: reads and connects | about 6,200 | 6 % |
| D1 rows read, at about 200 a read of a 100-session list | about 1.2 million | 24 % |
| Duration, if the held signals' timers alone kept the session object awake throughout | 3,600 GB-s | 28 % |

These are calculations; no hosted figure has been read. Cloudflare's [pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/) states the 20 to 1 ratio without naming the free plan; at one to one the object requests are 12.7 %. The workspace object has no timer, so it runs only for each signal and connect. A list whose socket cannot connect tries ten times on the shared backoff and then once a minute.

**The tests.** `worker/session/session-read-cost.test.ts` seeds a 5,000-row log behind a live generation and fails when a hot path's average rows read per frame passes `READ_BUDGET_PER_FRAME` (45), when the resume replay reads past its per-type bounds, and when an alarm wake that checks a lost provisioning or runs owed late stops passes `READ_BUDGET_PER_WAKE` (100; twice that for a wake that also commits events). Its "rows read ..." suites hold the exact figures of the rules above (the keepalive, the terminal, the preview, GitHub's CI, the network preset, notifications, the usage ledger and its hand-over to runs, the session list's facts, the signals to the workspace's lists, and the messages waiting for the next run), and of checks on demand and the draft pull request's text. Add a case when you add a per-frame or per-rearm read. `worker/session/session-replay-loop.test.ts` holds the replay bound against a peer that never converges. Miniflare has no quotas, so these tests are the only local signal. No record shows anyone reading a hosted session's rows-read figure from Cloudflare's analytics (`../roadmap.md`, "Risks still live").

## Sandbox coordination

The object stores a logical attachment per generation (`sandbox_attachment`), not the sandbox: provider name and sandbox id, generation, connection status, runtime protocol version, and start and expiry times. Each new sandbox for a session gets a higher generation, and events from an older generation are rejected, so a replaced sandbox cannot keep writing. `last_heartbeat_at` exists in the schema but nothing writes it.

## Failure and recovery

- **Client disconnect.** The session continues; the client replays from its last applied sequence when it returns.
- **Object restart.** State is restored from SQLite. Hibernation keeps idle sockets; an eviction closes them and clients reconnect and replay. A sandbox process is never authoritative merely because it is still alive.
- **Bridge disconnect.** The object commits `runtime.disconnected` and asks the provider through `getStatus` 15 seconds after the close and again 30 seconds after that (`PROBE_DELAYS_MS` in `worker/session/lifecycle.ts`). A reconnect with the current generation clears the probe. Only a confirmed-gone answer is a loss, handled by the table above. Nothing provisions a replacement on its own; an interrupted run resumes on a new sandbox when the user continues it.
- **Duplicate or late events.** Each runtime event carries an id, the generation, and a runtime sequence. A duplicate is ignored, an old generation is rejected, and a gap is refused with a bounded replay request (record 04, and "Read cost" above).
- **Projection failure.** A failed D1 write does not roll back the session; the outbox row stays and is retried with capped backoff (record 03).

## Boundaries

The control plane does not execute repository commands, store large files in the session database, trust sandbox events without validation, take authorization decisions from client input, treat a WebSocket as durable state, store or log a byte of the owner's terminal, or serve organization-wide reports from session databases.

There is no workflow engine. The object already gives ordered state, alarms, retries, and durable storage, and a second orchestrator would overlap it. Revisit when work spans sessions, waits for days, or needs scheduling the session state machine cannot express.

## Provisional details

These settings may change after load testing; they are not reasons to change the boundaries above.

| Setting | Current value |
|---|---|
| One event's size | 256 KiB (`LIMITS.eventBytes` in `packages/protocol/src/schema.ts`) |
| Replay batch | 200 events or 512 KiB, whichever comes first |
| Bridge heartbeat | every 15 seconds (`DEFAULT_HEARTBEAT_INTERVAL_MS` in `services/bridge/src/protocol.ts`), each with a WebSocket ping the runtime answers without waking the object; the object does not yet time out a missing one |
| Phone keepalive | every 25 seconds while the socket is open and the app is in the foreground; no frame back within 10 seconds closes and replaces the socket (`KEEPALIVE_INTERVAL_MS`, `KEEPALIVE_TIMEOUT_MS` in `packages/client/src/commands.ts`) |
| Session list socket | the same keepalive, in the browser too; signals and the reads they cause 1 second apart for `now` and 5 for `soon` (`worker/workspace/session-signal.ts`, `LIST_READ_SPACING_MS` in `packages/client/src/workspace-socket.ts`) |
| Bridge reconnect | waits of 0.5 to 5 seconds with jitter; one outage gives up after 10 minutes; a link up 30 seconds ends the outage (record 04, "Failure behavior") |
| Disconnect probe | 15 seconds, then 30 |
| Automatic retries | a sandbox create is tried twice more after a retryable failure, 2 and then 5 seconds later (`PROVISION_PACING` in `worker/session/object/constants.ts`, record 02); a run is never retried (record 15) |

Two provider limits are fixed ceilings: a Durable Object SQLite row or value cannot exceed 2 MB, and a WebSocket message received by a Durable Object cannot exceed 32 MiB. Events, batched deltas, and replay batches stay well below both.
