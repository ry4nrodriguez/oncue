# Data retention and deletion

**Status:** Approved foundation; partly built. Session deletion and archiving are built; artifact expiry and account deletion are not.

## Purpose

OnCue keeps session history, and lets a user delete a session and its stored files across every OnCue store without touching their GitHub resources. Large temporary data is meant to expire after 90 days; the expiry is recorded but not enforced.

## Key decisions

- Session history stays until the user deletes the session or account.
- Artifacts have two retention classes, fixed at creation: essential evidence, kept with the session, and temporary, deleted after 90 days.
- Deleting a session never deletes its GitHub branch, commits, or pull request; they belong to the repository.
- Deletion is not recoverable and there is no trash. Archiving deletes nothing.

## Data classes

### Durable session record

The session object's database (record 03) and D1's index row and projections stay until deletion. Nothing compacts high-volume progress output. The session's side chats (record 13, "Side chat") are in that database, so they stay until the session is deleted, unless the owner deletes one first, and go with the rest when it is erased. A delete or an erase also stops every answer still being written, so none is stored afterwards.

### Artifacts

`classificationFor` in `apps/web/worker/artifacts/policy.ts` fixes the class from the producer when the bridge declares an artifact:

| Class | What | Retention |
| --- | --- | --- |
| `essential_evidence` | Checkpoint patch bundles, the recovery data for work not yet on GitHub | Kept with the session; `expires_at` is NULL |
| `temporary` | Everything else, including verification logs and tool output | `expires_at` set to 90 days after creation (`ARTIFACT_LIMITS.temporaryRetentionMs`) |

`apps/web/worker/artifacts/upload.ts` writes the class and `expires_at` into D1's `artifact_index`. Nothing reads `expires_at`, so no temporary artifact is ever removed. When a verification log expires, the check rows that cite it remain (record 14).

### Message attachments

Composer attachments go to R2 before the message is sent. `sweepUnclaimedAttachments` (`apps/web/worker/attachments/store.ts`) deletes uploads no message claimed within a day, bytes first, on each upload and from the scheduled handler. A claimed attachment stays with the session.

### Sandbox data

The sandbox's files, processes, and temporary credentials exist only while it runs. An ordinary stop checkpoints repository state first (record 11); development secret values are cleared at shutdown (record 08).

### Workspace connections

Removals the user makes take effect at once: revoking a model key blanks its sealed value and marks the row `revoked`; disconnecting Modal deletes the `modal_connection` row; disconnecting a tool connection marks its `tool_connection` row `revoked`, blanks its sealed token references, deletes its `repository_tool_default` rows, and asks the vendor to revoke the grant (record 06; a revoked row keeps the account's name and dates, and no token); deleting a development secret deletes its row; removing a repository sets `repository_connection.removed_at`, which Restore clears. Record 22 lists them with their effects.

### Operational telemetry

Worker log lines carry identifiers, not content; record 18 owns their retention.

## Scheduled work

`scheduled()` in `apps/web/worker/index.ts` runs every five minutes (the `triggers.crons` entry in `apps/web/wrangler.jsonc`). It runs these sweeps in this order through `runScheduledSweeps`, each on its own, so one that throws is logged (`scheduled.sweep`, `failed`) and the others still run:

- `sweepCreatingSessions` removes `session_index` rows left in `creating` for more than an hour whose object confirms it never committed a session (record 03).
- `sweepUnclaimedAttachments` removes uploads no message claimed within a day.
- `runPendingDeletions` works up to five owed deletion requests, least recently tried first (`DELETION_BATCH`, through the partial index `idx_deletion_request_open`). A request is retried on every run for the first half hour after it was asked for, then once an hour, and once it is a day old every six hours (`RETRY_WAITS`), so a deletion that cannot finish wakes its object and the provider a bounded number of times a day; a request still waiting never holds a newer one back. The pace goes by the request's age, not its attempt count, so attempts that come quickly use up nothing. The same run blanks the released-ref hashes on receipts older than three days (see "The job").
- `sweepEnvironmentSnapshots` (`worker/deletion/snapshots.ts`), after the deletions, so a session deleted on this run has its snapshot images deleted on it too. It drops, without asking the provider, every row Modal no longer holds (past its expiry, or found missing at a restore). Then it deletes at most twenty owed images (`SNAPSHOT_DELETES_PER_RUN`), oldest expiry first, one request per workspace with that workspace's own Modal credential, opened for the call and kept nowhere. A failed delete leaves its rows for the next run. A workspace with no credential left cannot be asked, so its rows go and its images expire in its own account.
- `sweepFeedbackWatch` (`worker/github/feedback-sweep.ts`) asks at most 25 sessions that are due to read GitHub's CI and review comments again (record 07).
- `sweepExpiredFlows` (`worker/connections/flow.ts`) deletes tool-connection sign-ins left unfinished past their ten minutes, with the sealed verifier or code they hold (record 06).

Nothing expires artifacts.

## Session deletion

The confirmation, offered from the session row's menu in the sidebar and from the session screen (`features/home/SessionMenu.tsx`), says what is erased (the conversation, diffs, logs, attachments, and artifacts stored in OnCue) and what stays (the GitHub branch and any pull request). There is no trash.

### The request

`DELETE /api/sessions/:id` (`apps/web/worker/routes/session-delete.ts`):

1. `authorizeSessionRequest` runs the fresh check: signed in, allowlisted, and the owner. This route alone still authorizes a session already `deletion_pending`, so a repeated delete gets the same answer.
2. One D1 batch marks `session_index` `deletion_pending` and inserts a `deletion_request` unless one is already open. From that moment the list leaves the session out, every other route answers it as missing, and the job owes it, so a failure anywhere later cannot strand the session half deleted.
3. The session object is then told (`deleteSession` in `apps/web/worker/session/object/session-state.ts`). It writes a tombstone, stores `deletion_pending`, and from then on refuses every new run, steer, approval, and added context (`commands.ts`), closes its browser sockets with 4403, refuses new ones, ends any bridge that dials back with close code 4401 (which the bridge does not retry, record 04; a bare refusal it would retry for ten minutes while its sandbox ran), and starts no resume. It stops its sandbox through the user's stop (`stopGeneration` in `session/object/sandbox-stop.ts`): no checkpoint, since the content is being erased and pushed work stays on GitHub; every credential the generation held revoked; terminate. A message held for the next run is not released. If the object cannot be reached, the job's first step tells it instead.
4. The route answers 202 and starts the job's first attempt after the response (`waitUntil`).

A projection never moves the row back (record 03, "Projection rules").

**The tombstone** (`session_tombstone` in the object) is written even when the object holds no session yet, and survives erasure. A session id is derived from the create request, so without it a create that arrives after the delete, or one retried with the same command id, would make the session again. `createSession` refuses on it (`plan: "deleted"`), and the create route then removes its own `creating` row, hands the request's attachment claims back to the workspace when that row was its own to remove (`releaseClaims`, so the unclaimed sweep removes them; the uploads of a session still `deletion_pending` stay claimed for the job), and answers 410 `session_deleted`.

**A sandbox asked for when the delete arrives.** A stop ends a sandbox by name, and one whose create has not answered yet does not exist, so the provider reports it gone. Two rules keep it from outliving its session:

- *Provisioning notices.* After every provider answer, the image build's polls included, it asks whether the generation now has a stop or the session left `active` (`stoppedMeanwhile` in `session/object/provisioning.ts`). If so it creates and writes nothing more, stops by name whatever a create may have started (`abandonGeneration`), and owes a `late_stop` by name until that create can no longer land. `createSession` mints the bootstrap before its commit, so no await sits between the commit and provisioning.
- *The erase waits.* `sandboxWorkUnderWay` in `session-state.ts` refuses it while a resume is committing, a provisioning or the sweep after a failed one is running (`provisioningsPending`), the alarm is recovering a provisioning (`provisioningInFlight`), a stop is being carried forward (`stopsAdvancing`, since a stop marks its generation ended and only then commits the sandbox's last output), an attachment is still starting, or a late stop is owed. It is asked again after the erase's own provider calls. So no `late_stop` row is erased unpaid. After an eviction mid-create, the attachment still `provisioning` keeps the erase waiting until the alarm's recovery abandons the generation.

### The job

`runDeletion` in `apps/web/worker/deletion/job.ts` works one request through the same steps on every attempt, each safe to repeat:

| Step | What it does |
|---|---|
| guard | Proceeds only when the session's index row is `deletion_pending` for the request's workspace, or, with the row already gone, when the object says a delete reached it (its tombstone, read without changing anything). Otherwise it closes the request with `outcome = 'skipped'` and `skip_reason = 'session_not_deleting'` and touches nothing. A request recorded before the object was told of deletions, whose session someone may still be using, ends this way. |
| `stop` | Tells the object again; a stop still under way or refused by the provider leaves the request owed. The object opens its own Modal pair. |
| `r2` | Removes, in batches of 1,000 keys, every object under the session's own prefix `workspaces/<workspace>/sessions/<session>/`, built from the request's ids (at most ten listing pages per attempt; the rest waits for the next), which catches an upload no row names; plus the artifact keys `artifact_index` names (at most 1,000 rows an attempt, `ARTIFACT_ROWS_PER_ATTEMPT`; every artifact's key is under the prefix, so the listing removes the rest) and every claimed attachment's key from `message_attachment.session_id`, each only when it is exactly the key OnCue would write for this workspace and session (`worker/deletion/ownership.ts`). An attachment's key is rebuilt from the workspace and its id, never trusted from the row, and attachments are never found by prefix since they live under the workspace. Anything else is left alone and counted in the log. |
| `d1` | Deletes `artifact_index`, `message_attachment`, `audit_entry`, and `projection_cursor` rows keyed by the session and the request's workspace. Another workspace's row naming the same session id stays. In the same batch the session's usage leaves the day totals before its `usage_run` and `usage_sandbox_span` rows go, and a day row left with no runs or spans is dropped (`worker/usage/deletion.ts`, record 03, "Usage"); a batch is one transaction, so a crash in it subtracts nothing, and the rerun subtracts once. A usage fact the object drains after this step writes nothing, because the index row is `deletion_pending` or gone. |
| `object` | The object closes every socket, deletes its alarm and all its storage (its `terminal` rows among it; no terminal byte was ever stored), and lays its empty schema and the tombstone down again. It refuses while its sandbox has not stopped, one may still be made, or a stop is still writing. Just before, it stops by name once more each generation that failed after a create was sent (the newest three, `stopFailedGenerations` in `provisioning.ts`): those were only ever stopped by name, and nothing else will try again once the object is empty. A refusal of that last stop is logged (`session.deletion`, `failed_sandbox_not_stopped`) and the erase goes on. |
| `receipt` | One batch sets `completed_at`, `outcome = 'deleted'`, `released_ref_hash`, and `released_checkpoint_ref_hash` on every open request for the session and deletes the `session_index` row, which takes its `feedback_watch` row with it (`ON DELETE CASCADE`). |

R2 goes before the rows that name its keys, so a rerun after a crash can still find what is left. A failed attempt records `failed_step`, `attempts`, and `last_attempt_at` and leaves `completed_at` NULL; only the receipt or the guard closes a request, so a rerun converges and the receipt is written once. The scheduled handler retries every owed request until it closes.

The receipt is the `deletion_request` row itself: request id, session id, workspace id, requesting user, request time, attempts, last attempt, completion time, outcome, and skip reason. It holds no content.

**The released branch.** The session's task branch stays on GitHub while its index row, which is how the `push` webhook knows a ref is a session's, is removed. A push delivered late or redelivered after the receipt would then read as the App pushing outside every session and lock down every session of the repository (record 07). So the receipt also keeps `released_ref_hash`: SHA-256 over the repository's GitHub id and the full ref, never the branch name, read from the index row just before the batch. The webhook treats a ref whose hash a receipt closed within three days holds as a session's branch (`RELEASED_REF_WINDOW_MS` in `worker/deletion/released-refs.ts`), and the scheduled run blanks the hash after that, so an old receipt holds identifiers and times only. The window is short on purpose: for that long, the App's own push to that ref is not treated as an incident, unless it is forced. The branch may be a person's own, when the session worked directly on an existing branch (record 07); it is hashed the same way. Removing the index row is also what releases the branch, so another session may take it at once, and the webhook reads live sessions' rows before any receipt, so that session is known as the branch's holder whatever the receipt says. `deletion_request` has no foreign key to `session_index`, because the receipt outlives that row. The session's hidden checkpoint ref, `refs/oncue/checkpoints/<session id>` (record 07), also stays on GitHub, so the receipt keeps its hash the same way in `released_checkpoint_ref_hash`, for every session with a repository. GitHub sends no `push` webhook for that ref, so this is a second guard rather than one that fires today.

An object woken after erasure (the job's rerun, a stale socket, a late create) holds empty tables and the tombstone only. Work that was already in flight when the erase ran, such as a pull-request call GitHub had not yet answered, writes nothing when it resumes: `planAndCommit` refuses a command when it finds no session row, and `commitControlEvents` refuses once the instance has erased its session, a mark kept in memory (`erased`) so no commit pays a read for it (`session/object/commit.ts`). Only work in flight in that same memory can hold the erased session's row, and a restart leaves none.

### Limits

- A stop owes a late stop by name until the generation's last create can no longer land (record 02: the create deadline plus its grace, about 70 s after the create). The erase waits for it, so a deletion requested soon after a session started finishes on the scheduled run after that, up to about six minutes later. The session is hidden and closed from the request on.
- A deletion whose stop can never finish, for example because the workspace's Modal connection was removed while a sandbox ran, stays owed with `failed_step = 'stop'` until the connection returns, retried at the slowing pace above. Nothing shows it in the app; an operator reads it in D1.
- A sandbox of a failed generation that refuses even the erase's last stop is left to the workspace's Modal account: the timeline note that named it is erased with the session, and only the log line remains.
- A pull-request call already sent to GitHub when the delete arrives still opens or updates that pull request there; the erased session records nothing of it.
- A session's pending notifications live in its object (`notification_outbox`, record 17) and are erased with it; one already sent cannot be recalled from a browser or a webhook receiver.
- An environment snapshot (record 08) is an image of a repository's work tree after setup, in the workspace's own Modal account, with an `environment_snapshot` row. Deleting a session marks its snapshots owed a delete in the D1 step, which the same scheduled run's snapshot sweep carries out, so the images normally go within one run, at most five minutes after the receipt. A delete that keeps failing leaves the image in the user's account until Modal removes it, seven days after it was made, at the latest. A superseded snapshot is deleted the same way.
- Disconnecting Modal (`DELETE /api/modal-connection`) first deletes every snapshot image the workspace's rows name, with the credential being withdrawn, at most five requests of twenty, then every row, and then the credential. The answer counts the images whose delete failed (`snapshotImagesLeft`); those stay in the user's own account until Modal removes them at expiry, since OnCue no longer holds a credential to ask with.

## Account deletion

Not built (`../roadmap.md`, "Accounts and stored data"). The design extends session deletion to the whole workspace: stop sessions, delete credentials, secrets, sessions, artifacts, the workspace's push subscriptions, notification settings, and webhook (record 17), its approval settings (record 09), its sidebar preferences (record 13), its environment snapshots and their images, its tool connections (each revoked at its vendor first) with their sign-ins and repository defaults, its `audit_entry` rows that name no session, and metadata, disconnect from the GitHub App, and close the Clerk identity, leaving only a non-content receipt. `user.status` allows `deletion_requested`, but nothing writes it.

## Archive

Archiving deletes nothing and changes no retention. It makes the session read-only and stops its sandbox as an idle stop does, checkpointing first. Record 10, "Archiving", owns it.

## Automatic artifact expiry

Not built (`../roadmap.md`, "Accounts and stored data"). The design: a scheduled job finds temporary artifacts past `expires_at`, lets any running download or verification finish, deletes the R2 object, and keeps only metadata (kind, size, checksum, creation and deletion time), never content or a usable URL. Promoting an artifact to essential is an explicit, audited action.

## GitHub and providers

Deleting a session or account never deletes branches, commits, pull requests, comments, or checks. OnCue cannot recall content already sent to GitHub or a model provider.

## Out of scope

User-configurable retention, organization policies and legal holds, regional rules, automatic deletion of GitHub resources, recoverable trash or grace periods, export before delete, and formal deletion commitments.
