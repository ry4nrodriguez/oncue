# Sandbox lifecycle and caching

**Status:** Approved foundation

## Purpose

The durable session outlives its compute. A Modal sandbox exists only while a session needs a machine: OnCue checkpoints work, stops idle compute, and resumes on a replacement when the user returns. Caching may shorten startup but is never the only copy of session work or of a secret.

`apps/web/worker/session/lifecycle.ts` plans this lifecycle as pure values; the session object (`session-object.ts` and `session/object/sandbox-lifecycle.ts`) carries it out through its single alarm.

## Key decisions

- A sandbox runs while the agent is working, and stops after 5 minutes without activity, with a checkpoint first. A resume on real Modal takes seconds, so a short idle period costs little time and saves the user's Modal credit.
- A sandbox whose run paused because the provider rejected its key stops at once, with a checkpoint first. Nothing can run on it until the key is replaced, and the run then continues on a new sandbox.
- The user can keep it running longer for a bounded period.
- Modal's 24-hour lifetime cap is met by a planned replacement, not a provider termination.
- A resume uses a new sandbox with the same branch, history, configuration, and artifacts, never restored process memory.
- One session has at most one active primary sandbox.
- Secret-bearing snapshots are never used for recovery.

## What survives a sandbox

Session and run history, the task branch and pushed checkpoints, patch bundles in R2, policy and approvals, verification records, artifacts, and attachment and generation records all live outside the sandbox. Processes, temporary files, caches, and unpushed changes inside a stopped sandbox are not assumed to survive.

## Sandbox lifecycle

Each line below is one allowed transition. `pnpm check-records` parses this block and fails when the protocol's transition table disagrees.

```text
requested -> provisioning
provisioning -> ready
provisioning -> failed
ready -> attached
ready -> failed
attached -> active
attached -> stopped
attached -> failed
attached -> replaced
active -> idle
active -> stopped
active -> failed
active -> replaced
idle -> active
idle -> checkpointing
idle -> failed
idle -> replaced
checkpointing -> stopped
checkpointing -> failed
checkpointing -> replaced
```

`attached -> stopped` and `active -> stopped` are the user's stop from the Modal panel, which ends the sandbox at once without a checkpoint. `checkpointing -> replaced` is the planned replacement before the lifetime cap.

`stopped`, `failed`, and `replaced` end a sandbox. Every new or replacement sandbox is a new attachment with a higher generation number that starts again at `requested`. Events and credentials from an older generation are rejected.

## What counts as activity

The idle deadline is five minutes after the newest event the current generation committed, ignoring `sandbox.output`, `sandbox.idle`, `sandbox.keepalive.updated`, `sandbox.credentials_revoked`, `runtime.disconnected`, and `usage.updated` (the usage ledger's totals, record 06, which code in the sandbox can cause by calling a model, so they must not hold a sandbox up). A bridge reconnect (`runtime.connected`) counts. So does the owner typing in the terminal (record 02, "The terminal"): the object holds the newest key in memory and writes it to the terminal's row at most every 30 seconds, and the deadline runs from the later of the two (`terminalInputAtMs` in `object/terminal.ts`, read once a wake). Its output does not count, and neither does a terminal left open, so a forgotten tab cannot keep a billed sandbox running; opening and closing one are events and count once. Use of the live preview counts within a cap (record 09): the relay notes each request the browser makes and each WebSocket frame it sends, the bridge reports that at most every 30 seconds, and the object writes it to the generation's `preview` row at most as often (`previewTrafficAtMs` in `object/preview.ts`, read once a wake). It moves the deadline to at most 15 minutes past the generation's last other activity (`PREVIEW_LIMITS.activityCapMs`), so an app that polls by itself cannot hold a sandbox; "Keep running for an hour" is the way to keep it longer. A run paused on a rejected key ignores it. No idle deadline is set while a run is queued, provisioning, ready, running, or waiting for an approval, except a running run that waits only on the user's answer to a question (record 12), and a run waiting on a card of this sandbox (record 04, "Cards that wait"). Each is idle, and the idle stop pauses it (`run.paused`, `idle_stop`) so the answer can resume it. A card's run waits the longer of the idle period and ten minutes (`approvalHoldMs`, shortened locally by `ONCUE_APPROVAL_HOLD_SECONDS`), so a person who steps away briefly finds the call still held; the card stays open through the stop. A keep-alive pushes the deadline out to its expiry (`idleDeadline` in `lifecycle.ts`).

One pause has no five minutes to wait. When the current run's newest pause in the generation is the bridge's `run.paused` with reason `model_failure` and category `authentication_failed`, the idle deadline is the last activity itself, so the idle stop below starts as soon as the pause is stored. Every model request from that sandbox would be refused until the key is replaced, a message cannot reach a paused run whose sandbox is attached (record 10), and Continue needs a new sandbox, so waiting would only spend the user's Modal credit. The stop is the ordinary idle stop: it checkpoints, its events say `idle`, and the run stays `paused` for Continue (record 15). A keep-alive the user asked for still holds it off until the keep-alive ends. The other two pausing categories, `usage_limit_reached` and `model_unavailable`, keep the five minutes. A pause at the spending limit (record 06, the object's own `run.paused` with reason `spending_limit`) stops the same way at once, since the run is not to spend more until the person allows it (`readPauseStopsAtOnce` in `object/store-lifecycle.ts`).

The object goes by the category in the stored event, not by the connection's row in D1, and reads it only while the run is paused: one row from the end of `idx_event_type_generation` on each rearm (`readRejectedKeyPause` in `session/object/store-lifecycle.ts`; record 01, "Read cost"). The stop needs no new stored state. The alarm finds it due from the run's state and the pause on every wake until the stop row exists, and from the stop row after that, so an early alarm, a second alarm, or an object evicted between any two steps arrives at the same stop.

Leaving a browser tab open does not keep a sandbox alive.

## Idle shutdown

The idle stop is the session object's alarm, not Modal's. Modal's `idle_timeout` counts a sandbox as active only while it has an `exec`'d command, stdin being written, or an open tunnel connection. OnCue's sandbox has none of these, because the bridge dials out, so Modal's timer would never reset and would stop a working sandbox twenty minutes after it started. The controller therefore passes no `idle_timeout`; Modal's 24-hour `timeout` is the only provider backstop (`_EXPIRATION_POLICIES` in `services/sandbox-controller/images.py`).

The object has one alarm for everything that needs time (outbox retries, grant deadlines, the idle deadline, the lifetime ceiling, stop steps, reconciliation probes, the check on a generation whose provisioning is unsettled, and owed late stops) and arms the earliest. A local environment may shorten the idle deadline and the ceiling with `ONCUE_IDLE_ALARM_SECONDS` and `ONCUE_CEILING_SECONDS`; a hosted one ignores both. Defaults are in `DEFAULT_LIFECYCLE_SETTINGS`.

An idle stop runs these steps:

1. Stop accepting new runtime commands for the generation.
2. Ask the bridge for a checkpoint and wait up to ninety seconds for its report.
3. The bridge captures Git status and the current commit.
4. It pushes the checkpoint to the session's hidden ref, `refs/oncue/checkpoints/<session id>`, never the branch, under a push grant, unless the Git policy is `push: never` (records 07 and 09).
5. When the push is unavailable, it stores the change as a patch bundle in R2 instead. Run logs are not uploaded.
6. Revoke the generation's credentials and commit `sandbox.credentials_revoked`: the push token is revoked at GitHub, the Model Broker refuses the generation's model token for forwards and renewals alike, unspent upload and restore tokens are cancelled, and an upload that never started commits `artifact.failed`.
7. Terminate the compute. The generation's end is written to D1 again before every terminate attempt, so a refused terminate cannot leave a running sandbox holding a model token the broker still accepts.
8. Mark the attachment stopped and commit `sandbox.stopped`.

Two things besides the alarm start these steps: archiving a session (record 10), and a model change whose run cannot start in the attached sandbox (record 15). In the second, the changed run is already queued; the stop leaves it queued, and its last step starts it on a new generation.

A session with no repository skips the checkpoint. OnCue does not silently discard the sandbox when a checkpoint fails: a checkpoint that does not report in time, a bridge that is not connected, or a bridge that refuses the checkpoint moves the stop on with a warning on `sandbox.stopped`. A bridge that tried and could not take the checkpoint says so at once with `sandbox.checkpoint_failed`, and that reason becomes the warning. When Git could not take a snapshot at all there is nothing to bundle, and the warning is all there is.

### Stop steps and races

Every stop step is leased (`STEP_LEASE_MS`) and the alarm armed for the lease's end before the step's effect runs. A step's result applies only while the stored stop still holds the lease that step ran under (step, attempt count, and due time), so a late result from a replaced attempt changes nothing and cannot move a stop backwards.

- A user's stop during an idle stop or a planned replacement joins it: no step repeats, a checkpoint still being taken is abandoned, every event not yet committed says `user_requested`, and it ends with `sandbox.stopped` and `run.cancelled` with no replacement.
- A replacement not yet provisioned is cancelled the same way; the old sandbox is already terminated, so the run it would have resumed is cancelled. Once the replacement's generation exists, the user's stop is an ordinary stop of that generation.
- A stop during an ordinary resume, before its generation exists, answers `not_running`, and a run cancelled during that wait is not started.
- Only open runs are cancelled; a run that already reached its outcome keeps it.
- A GitHub token whose mint returns after the stop reached its revoke step is revoked at GitHub and never sent to the bridge.
- The stop route answers `202` while a stop is under way but has not ended the sandbox.

When an attachment reaches `stopped`, `failed`, or `replaced`, the same transaction queues the generation's span for the usage view: its start, its stop, and why, which is the stop's own cause (`idle`, `lifetime_ceiling`, `user_requested`) or the attachment's end (record 03, "Usage"). A stop with no recorded cause reads as `stopped`.

## Keep-alive requests

"Keep running for an hour" in the Modal panel calls `POST /api/sessions/:id/sandbox/keep-alive`. Each request records `sandbox.keepalive.updated` with an expiry an hour away, or at the planned replacement if that is sooner, and the idle deadline waits for it. Keep-alive does not change checkpoint rules or guarantee machine identity.

## Lifetime ceiling

Modal caps a sandbox's life at 24 hours. Thirty minutes before that ceiling, keep-alive or not, the object runs the stop sequence with a checkpoint, commits `run.interrupted` with reason `sandbox_replaced` for an executing run, then `sandbox.replaced` and `sandbox.provisioning` with reason `replacement` on the next generation, which resumes that run on its own. A run waiting on a card is the exception: the ceiling parks it with an idle stop instead, since a restarted run has no call for the card to answer, and the answer resumes it.

## Resuming a session

When a message needs compute and no sandbox is attached:

1. The object checks that the run's model connection is active (record 10) and provisions a new generation from the base image. The generation's harness starts on the model of the run that opens it, which is another model than the last generation's when the owner changed it (record 15).
2. The bridge clones the repository and restores the task branch, and applies the latest patch bundle when one was stored. When the newest checkpoint is at the hidden ref, it fetches that ref, lands on it, and moves HEAD back to the agent's chain tip, so the work not yet committed comes back uncommitted (record 07).
3. The confirmed development secrets are sent again after `runtime.ready`, ahead of the run's first command; a new generation starts with none (record 08).
4. The runtime starts, and the run begins once the bridge reports ready.

Each generation is created under the repository's network preset as it stands when the generation starts (record 09, "Network presets"): the object reads it once, before `sandbox.provisioning` commits, and keeps it in `generation_network`, so a retried create or an adopted sandbox keeps it and a preset changed while a sandbox runs reaches the next generation. Under a narrow preset the note naming it comes first in the resumed run's prompt, ahead of the summary below.

The new sandbox does not pretend to restore hidden process memory. The agent receives an explicit durable context summary and the current repository state. The summary is composed from committed events alone (`apps/web/worker/session/resume-context.ts` and `resume-replay.ts`): that the environment is fresh, the repository, branch, and head, whether a bundle was restored, what work was lost with the previous sandbox, and then a replay of the session. The replay has one entry per earlier run, oldest first: the instruction and any messages sent into it, one line per tool call (name, category, outcome, and the paths its input named), the files it changed from the bridge's own diff, each check's last result, the outcome, and the agent's last message. The plan's last state and the Git policy follow.

Everything the user, the agent, or the sandbox wrote is quoted and clipped so it cannot read as an instruction from OnCue. The replay fits about 5 percent of the model's context window, between 8,000 and 64,000 characters (`RESUME_CONTEXT_LIMITS`), and drops the oldest runs first, saying how many. The object composes it once per resume from one bounded read per event type (`REPLAY_READS`), each walking `idx_event_type_generation` from its newest end, so a long log costs the bounds and not the log. It is sent with the resumed run's first prompt and is not committed as a message.

## Cache layers

Two things are reused between sandboxes:

- **The base image** (operating system, runtimes, browser, bridge, harnesses), one for every sandbox. Modal caches it per workspace, so it is prepared in each user's workspace at Modal connect, after a release, and before every create, never inside one (record 02, "Images and startup").
- **A repository's saved work tree.** A new generation of a repository session clones its commit and restores the ignored files of a recent snapshot beside it, so its dependencies come back without a reinstall (record 08, "Environment snapshots"). A snapshot is keyed by the prepared image, so a new image starts without one. A resumed session gets the same, and nothing else ignored that its own work built, such as a build output or data it seeded.

The session overlay (branch, files, runtime state, temporary credentials) is never shared. Images prepared per repository and shared build caches are not built (`../roadmap.md`). When they are, a change to the image, bridge, security patches, setup definition, runtime version files, lockfiles, build configuration, or declared cache inputs must invalidate them, and reuse must be validated with a clean rebuild as the fallback.

## Secret and snapshot rules

- No whole-filesystem snapshot is taken. A snapshot copies `/workspace` alone, after a setup that scanned clean and before any runtime secret arrives (record 08), and `scripts/check-actor-boundary.mjs` fails `pnpm check` if a whole-filesystem call appears or the snapshot's directory reaches `/var/lib/oncue`, so `/var/lib/oncue/secrets/` is never captured.
- Memory snapshots are not used.
- Reusable images and caches, when built, must be created before any development secret enters the sandbox, and session credentials are never written into shared caches.
- Recovery uses Git, bundles, events, and artifacts.

## Failure behavior

- **Provisioning fails:** what is retried, adopted, and stopped afterwards is in record 02, "Retries, adoption, and the stop after a failure". A failure that stands ends the generation with `sandbox.stopped` (`provisioning_failed`) and fails the run at stage `provisioning`. A bridge that gives up (`runtime.disconnected` with `expectReconnect: false`, for example `boot_failed`) fails a run that had not started at `provisioning` and one that had at `execution` (`planRuntimeLoss` in `dispatch.ts`). The next message provisions a new generation.
- **Checkpoint push disallowed or failed:** store a patch bundle in R2 when there is a patch to bundle.
- **Sandbox disappears before a checkpoint:** recover from the latest pushed branch or bundle and disclose the possible loss. The loss is recorded only once the provider confirms the sandbox is gone, and its credentials are revoked before the loss commits; an object evicted in between asks the provider again and revokes again (record 01, "Losing a sandbox"). When the provider says why the sandbox ended, most usefully that it ran out of memory, the stop and the run's failure say so (record 02, "Sandbox loss").
- **Old sandbox reconnects:** OnCue may start a replacement generation and let the old bridge reconnect; its credential names a past generation and is refused.

## Not built yet

`../roadmap.md`, "Sessions and runs" and "Sandboxes and environments". What that means for the lifecycle today:

- There is no progress tracking, so a run that stays live without progress holds its sandbox until the lifetime ceiling. The protocol reserves a `no_progress` pause reason that nothing emits.
- A rejected key's stop is recorded as `idle`, because the CHECK constraint on `sandbox_stop.cause` cannot change on an existing table; the `run.paused` before it says why.
- A run paused on `usage_limit_reached` or `model_unavailable` gets no early stop, nor does a paused run that a planned replacement carried to a new sandbox, whose pause is in the generation before.
- A service's data is not kept: a new sandbox starts it empty, and setup recreates what the repository needs (record 08, "Services").

## Conditions for reconsideration

Revisit this design if startup measurements show the 5-minute idle policy causes too much delay (a run that waits on the user longer than that resumes on a new generation, with the harness's own conversation replaced by the resume summary), if repository environments cannot be reproduced from declared inputs, or if provider snapshot technology can prove that secrets and cross-user state stay isolated.
