# Remote execution

**Status:** Approved foundation

## Purpose

Remote execution gives each active session an isolated cloud environment where an agent does real work: the repository, language runtimes, Git, test dependencies, and a coding harness. OnCue uses Modal Sandboxes. A session has at most one active sandbox, identified by `(sessionId, generation)`. A sandbox is temporary compute; stopping or replacing it loses nothing durable.

## Sandbox contents

`base_image` in `services/sandbox-controller/images.py` builds one image for every sandbox, on Modal's Debian slim image with Python 3.12. The pins below are constants there.

- Four single-file bundles built from `services/bridge`: the bridge, the root supervisor, the runtime host, and OnCue's Pi extension. The runtime host and the extension sit root-owned and 0444 in `/usr/local/lib/oncue`.
- The harnesses the operator's image installs, each pinned and checked (see "Harnesses" and "Harnesses in the image"): always OpenCode at `/opt/opencode`, Codex at `/opt/codex`, and Pi at `/opt/pi`; and only when the operator names them, Claude Code at `/opt/claude` and Antigravity 1.5.23 at `/opt/antigravity/bin/agy` (Google's tarball, pinned by size and the SHA-512 its installer's manifest publishes).
- Node.js 24.21.0 from nodejs.org, pinned by version, size, and SHA-256 and unpacked into `/usr/local`, because Debian's Node 18 cannot install repositories that need a current Node; with its npm, and pnpm 10.24.0. Yarn is not installed.
- Git, curl, CA certificates, `tini`, `util-linux`, `procps`, `less`, and Chromium from the distribution. `procps` and `less` are for the owner's terminal.
- The agent's browser (see "The browser"): the browser host bundle, root-owned and 0444 at `/usr/local/lib/oncue/browser-host.mjs`, with `playwright-core` 1.65.0 installed beside it from a committed lockfile (`harnesses/playwright`); Chrome for Testing's `chrome-headless-shell` 158.0.8127.18, the build that `playwright-core` names, at `/opt/oncue-browser`; and fonts (`fonts-liberation`, `fonts-noto-color-emoji`). The shell is pinned by size and SHA-256 (`CHROME_HEADLESS_SHELL_SHA256`). Google publishes only the object's MD5 and CRC32C, so the SHA-256 is OnCue's own, measured from a download whose MD5 and CRC32C matched Google's. With no checksum the image would install no shell, the bridge would find no browser (`imageHasBrowser`), and no browser tool would be offered.
- The terminal host (`sandbox/terminal_host.py`), root-owned and 0444 at `/usr/local/lib/oncue/terminal-host.py`, run by the image's own `/usr/local/bin/python3`. It needs no native module and no other package.
- Postgres and Redis from the distribution, which bring their own users. Neither runs until a repository asks (record 08, "Services").

The build fails when anything under `/usr/local`'s `bin`, `lib`, or `include`, under each installed harness's directory (`/opt/codex`, `/opt/pi`, and `/opt/claude` or `/opt/antigravity` when installed), or under `/opt/oncue-browser`, is not root's or is writable by group or others (`RUNTIME_OWNERSHIP_CHECK`, `image_ownership_check`), and when that Python or `/bin/bash` is missing (`TERMINAL_HOST_CHECK`).

Repository-specific dependencies do not belong in the base image. The setup installs them when a sandbox starts (record 08), and checks install nothing in the work tree (record 14).

## Lifecycle

### 1. Prepare

The session object mints a random bootstrap credential for the new generation and stores only its SHA-256. It asks the `SandboxDriver` for `prepareImage` until the base image is built in the workspace that will run the sandbox, then for `create` from that image ("Images and startup"). A create normally names the bridge connection; the object asks `start` and `getConnection` only of a driver that did not (an older controller, or the fake driver, which opens its bridge on `start`).

The spec is `SandboxCreateSpec` in `apps/web/worker/sandbox/driver.ts`: the session id, generation, prepared image reference, resource class, region preference, expiration policy, bootstrap credential, the network policy under a narrow preset, `preview: true` where the deployment has previews on (record 09), and `notAfter`, the latest moment the provider may start the sandbox. `notAfter` is 40 seconds after the create is sent (`createNotAfterMs`), 20 seconds before the driver's own deadline, so the controller gives up first. It is stored per generation (`create_deadline`) before each attempt, so a restart mid-call still knows how long a sandbox may take to appear.

### 2. Start

The entrypoint (`ENTRYPOINT_SCRIPT`) removes setuid and setgid files, sets `/tmp`, `/var/tmp`, and `/dev/shm` to mode 1777, sets umask 022, and execs `tini -s` with the root supervisor as its child. Both file changes happen at container start because Modal's image capture does not keep deletions or mode changes to files from the package layer, and Modal starts `/tmp` at 777 with no sticky bit.

When the container was created with the preview's tunnel, the supervisor binds the preview port before anything else and keeps it for the sandbox's life ("The preview port"). It moves the bootstrap credential from its environment into a file only the bridge user can read, opens its Unix socket, and starts the bridge as the unprivileged bridge user. The bridge dials out to the session object and reports `runtime.connected`. No harness exists yet.

### 3. Configure

After the handshake the object sends only what the session needs, as `bridge.grant` frames (record 04, "Credentials"): a Git grant when the session has a repository, and a model grant with a Model Broker token (record 06). The bridge clones as its own user. The token reaches git through an inherited file descriptor and a root-owned askpass script, never through `argv`, the environment, or a file, and the bridge revokes it when the clone returns.

The bridge reports `repository.status`, asks the supervisor to hand `/workspace` to the agent user, and starts the harness with an allowlisted environment. A session with no repository has nothing to clone, but its empty `/workspace` is handed over the same way. `TMPDIR` is `/home/oncue-agent/.tmp`, the agent's alone at 0700, for the harness and every check. `/tmp`, `/var/tmp`, and `/dev/shm` stay writable by both users; the sticky bit keeps either from removing the other's files, and neither the bridge nor the supervisor writes there.

Repository commands are resolved from `.oncue/project.yaml` and `package.json` with their provenance recorded. One runs at configure time: the setup, between the hand-over and the harness's start, with only the setup-only secrets, followed by an end to every agent process and a scan for secret values (record 08, "Setup"). The others run as checks (record 14).

### 4. Attach

The bridge polls the harness's health check through its runtime adapter and sends `runtime.ready`, naming the runtime and the version the harness reported, once it answers. OpenCode's probe is bounded at 500 ms (`HEALTH_PROBE_TIMEOUT_MS` in `services/bridge/src/opencode.ts`): in a Modal sandbox the probe that lands as OpenCode starts listening can hang to its whole bound while the next one answers at once. The object sends no `run.start` to a generation before its `runtime.ready` is committed; an earlier one waits in `bridge_dispatch`.

### What the session records during start

The timeline is built from committed events only, so the object records each step it drives:

- `sandbox.provisioning` before it calls the driver, and `sandbox.attached` once the sandbox runs and its connection is named.
- On a driver failure before attach, `sandbox.stopped` with `provisioning_failed` and `run.failed` at stage `provisioning`, so the run ends instead of waiting for a bridge that will never connect.
- `sandbox.output` on the `controller` stream: a note while the workspace builds the image, how long each driver call took, and a line when a lost create was adopted or a failed generation's sandbox could not be stopped.
- On the Modal driver, `sandbox.output` with what the entrypoint printed, polled with `getOutput` every 2 seconds until the generation ends, the driver errs, 2 minutes pass, or 8 polls after `runtime.connected`, because Modal surfaces a line some seconds late (`OUTPUT_POLL_INTERVAL_MS`, `OUTPUT_POLL_BUDGET_MS`, `OUTPUT_DRAIN_POLLS` in `session/object/constants.ts`).

Output is untrusted text: the timeline shows it verbatim, tagged by stream, and nothing in the control plane acts on it. The bridge never prints a URL, header, or token.

What the object owes the current bridge is stored as rows in `bridge_dispatch`: a command envelope, or the coordinates a grant is minted from, never a credential. A grant's token is minted when the frame is sent and then dropped; a reconnect re-sends every unsettled row and re-mints. Record 04, "Acknowledgement", has the bridge's answers.

When the bridge socket closes, the object commits `runtime.disconnected` with `connection_lost` and `expectReconnect: true`, then, for a generation the Modal driver created, reconciles with `getStatus` (record 01, "Failure and recovery"; record 04, "Failure behavior"). Only `not_found`, `stopped`, or `failed` is a loss. The generation's credentials are then revoked, `sandbox.stopped` is committed with outcome `failed` and reason `disappeared` and a warning naming the last checkpoint, and the run follows record 01's "Losing a sandbox".

### 5. Work

The harness does the task. The bridge streams normalized events, sends heartbeats, runs checks, uploads artifacts, and relays approvals (record 04).

### 6. Pause or stop

Every stop takes one path, a stored sequence of steps in the object (`worker/session/lifecycle.ts`, `sandbox_stop`): checkpoint, wait for the bridge's report, revoke the generation's credentials, terminate, and, for a planned replacement, provision the next generation. Each step is committed, so a repeated alarm or an evicted object finishes the sequence without repeating a step. The idle stop, the user's stop (`POST /api/sessions/:id/sandbox/stop`, which skips the checkpoint and cancels the run), and the planned replacement before Modal's ceiling all start it. Record 11 owns the steps, their timing, and the races.

Cancelling a run is not a stop; it keeps the sandbox. When the provider refuses a terminate, the credentials are already revoked and the alarm retries with capped backoff. An alarm-driven step has no request carrying the workspace's Modal credential, so the object unseals it for that one step without storing it, and never falls back to the fake driver for a Modal generation.

### 7. Resume

A `run.start` with no live generation, a held message released after a stop, or Continue on a paused or interrupted run provisions a new generation with `sandbox.provisioning` reason `resume`. A command that arrives while a generation is starting joins it, and one that arrives during a stop is picked up when the stop finishes. Resume never depends on process memory or on a provider's memory snapshot. Record 11, "Resuming a session", has what the new generation is given.

## `SandboxDriver` boundary

The control plane talks to sandboxes through one small interface instead of calling Modal throughout the code (`apps/web/worker/sandbox/driver.ts`):

```text
prepareImage(waitMs) -> ready with an image reference, or building
create(spec) -> sandbox reference, and the bridge connection when the provider names it
start(reference)
stop(reference)
destroy(reference)
getStatus(reference) -> status, and why it ended when the provider says
execute(reference, command) -> execution reference
getConnection(reference) -> bridge connection details
previewTunnel(reference) -> the preview tunnel's https origin; not_found for a sandbox created without one
getOutput(reference, since) -> entrypoint lines since the cursor, and the next cursor
snapshotWorkspace(reference, ttlSeconds) -> the image id of a snapshot of /workspace alone
restoreWorkspace(reference, imageId) -> mounts that image at /mnt/oncue-restore; not_found once it expired or was deleted
deleteSnapshots(imageIds) -> how many; one already gone counts as deleted
```

Every operation returns a `DriverOutcome`: a value, or a stable failure category (`capacity`, `configuration`, `image_preparation`, `credentials`, `repository_setup`, `not_found`, `conflict`, `unknown`) with a retryable flag. `attempt` is the one translation point.

Two drivers implement it: `createModalSandboxDriver` (`modal-driver.ts`) and `createFakeSandboxDriver` (`fake-driver.ts`) for tests. `selectSandboxDriver` (`select.ts`) picks the real one only when the controller bindings and the workspace's Modal credential are both present. The fake driver, and the scripted model a workspace with no model connection would run, are for a local Worker only (`ONCUE_ENV=local`). `POST /api/sessions` refuses before writing anything rather than run a session on either where it does not belong:

- 503 `controller_unconfigured` on a hosted Worker whose controller origin or token is missing, or whose origin is not https (`refuseHostedStandIn` in `apps/web/worker/routes/sessions.ts`).
- 409 `model_connection_required` on a hosted Worker when the workspace has no active model connection, which would run a real sandbox behind the scripted model (record 15).
- 409 `modal_connection_required` on any Worker with a configured controller when the workspace's Modal credential is missing (`prepareModalCredential`).

`selectSandboxDriver` keeps its fake branches as the last guard, because the session object also selects a driver for a resume or a stop with no create request in front of it.

The product calls neither `execute` nor `destroy`. A durable checkpoint is a Git push or a patch bundle the bridge takes (record 07), never a provider snapshot. The snapshot operations copy and mount fixed directories only (record 08, "Environment snapshots"); `scripts/check-actor-boundary.mjs` fails `pnpm check` if a whole-filesystem snapshot appears, since it would copy development secrets.

The interface keeps provider ids, lifecycle quirks, and error translation out of session logic and lets tests simulate start, failure, and reconnection. It does not try to make every provider interchangeable.

## Sandbox controller

Modal's SDKs speak gRPC, which Workers cannot, and Modal has no public REST API for sandboxes. So the driver has two halves: an HTTPS client in the Worker and object, and the sandbox controller (`services/sandbox-controller/app.py`), a FastAPI app deployed on Modal that uses the Modal Python SDK. It exposes `POST /v1/<operation>` for each driver operation, plus `/v1/connection/test` for the Modal connection setup step.

Handlers are plain functions, which FastAPI runs on its thread pool, because the Modal SDK's calls block; and the deployed function takes many requests at once (`CONCURRENT_REQUESTS`), so one workspace's create or image build does not queue another's. Each driver call has its own deadline in `modal-driver.ts`: 60 seconds for `create` (`CREATE_TIMEOUT_MS`) and `restoreWorkspace`, 150 for `snapshotWorkspace`, the requested wait plus 15 for `prepareImage`, and 20 for the rest (`DEFAULT_CONTROLLER_TIMEOUT_MS`).

Its rules:

- It authenticates the control plane with a dedicated bearer token, compared in constant time, and refuses everyone when no token is configured.
- It holds no Modal credential. The control plane sends the workspace's token pair in headers on each request, and the controller uses it for that request and keeps nothing.
- It receives sandbox specs, image references, the network policy, and the bootstrap credential for the entrypoint. It never receives model credentials, GitHub tokens, development secret values, session history, or artifacts.
- With no `networkPolicy` it creates with `outbound_domain_allowlist=["*"]`; with one, with exactly that host list plus the host of the control-plane origin it gives the bridge (`network.py`; record 09, "Network presets").
- It makes no product or policy decisions.
- It holds no sandbox state apart from Modal's own. If it restarts, the Durable Object reconciles using `getStatus`. Its one memory is `prepare.py`'s: image builds under way and the ids of images already prepared, per workspace and image version. Losing it costs a build's time, never correctness, because Modal keeps every finished layer. A build holds the caller's Modal client in memory until it ends, the one place the controller keeps a credential past its request.
- Its calls are idempotent using the session identifier and generation number, so a retried create does not produce two sandboxes.
- Provider errors are translated in `errors.py` so that no exception text carrying a credential reaches a log.
- It is deployed by hand (record 20); a merge deploys nothing.

The bridge inside the sandbox connects outbound to the Durable Object directly. The controller is only a lifecycle API and is not on the event path.

### Whose Modal account

Sandboxes are created in the user's own Modal workspace on a credential the user connected, and Modal bills the user, as model providers do (record 06). A shared operator account would need billing and quotas. That is why the controller borrows the credential per request rather than holding one: the control plane stores it sealed in `modal_connection` (record 06).

### Idempotent creation

Modal has no create-or-get for sandboxes: creating under a name a running sandbox holds raises `AlreadyExistsError`, and looking up an unused name raises `NotFoundError`. `create` in `sandboxes.py` looks the name up, creates when nothing is found, and on a collision looks up again, which tells a losing retry about the winner's sandbox.

Names are unique among running sandboxes only, so a finished sandbox frees its name and a retry could start a second one. `Sandbox.from_name` and the SDK's `Sandbox.list` see only running ones, but the `SandboxList` call underneath, with `include_finished=True` and the session and generation tags as its filter, also returns finished sandboxes with their exit codes. With it:

- `create` refuses a generation whose sandbox already ran and exited (`conflict`, not retryable).
- `getStatus` reports such a generation `stopped` (exit 0, or 137 after OnCue's terminate) or `failed`, and answers `not_found` only for a generation Modal never had.
- `create` starts nothing once the request's `notAfter` has passed, since the caller has stopped waiting, and it terminates a sandbox of its own that Modal finished creating after `notAfter`, never a concurrent create's winner.

How long Modal keeps finished sandboxes listable is not documented; a retry happens within a minute of the create.

### Retries, adoption, and the stop after a failure

`apps/web/worker/session/object/provisioning.ts` holds all of this; the pacing is `PROVISION_PACING` in `session/object/constants.ts`.

**Retry.** `createOrAdopt` retries a retryable create failure twice, after 2 and 5 seconds. Before each retry it looks the generation up by name with `getStatus`, because a create whose answer was lost may have started the sandbox: a running sandbox is adopted and provisioning continues, an exited one fails the generation, and only `not_found` (or no answer) leads to another create. The controller's refusal above keeps a retry from ever starting a second sandbox. In a provisioning, no other operation but `prepareImage` is retried.

**Stop after a failure.** A generation that fails after any create was sent is stopped by its deterministic name, whether or not a provider id was ever recorded. It is repeated, because a create whose answer was lost can land after an earlier stop found nothing:

- On Modal the stop is sent three times: at once, 15 seconds after that one answers, and 45 seconds after the second answers (`sweepGeneration`, `failedStopDelaysMs`). Those stops run in the object's memory.
- Before the first is sent, `sweepFrom` writes a durable late stop (`late_stop`), so a controller that hangs through the sweep, or an eviction during it, still leaves a stop owed. It is due when the last create's `notAfter` plus 30 seconds of grace has passed, or one minute from the failure when it already has.
- A sweep stop that succeeds after the last create can no longer land pays the late stop; one that succeeds earlier does not.
- The alarm runs late stops (`runLateStops`), retrying a failed one every minute, up to five times. Then the log says `late_sandbox_left_running` and the generation's output names the sandbox and tells the user to stop it in Modal's dashboard.
- A user's or lifecycle stop's terminate step owes a late stop too when a create's deadline is still ahead.
- Each rearm reads the earliest owed late stop through `idx_late_stop_due`, one row, and one wake runs at most four.

Stop converges: an absent sandbox is success. A preparation that fails or runs out of time sends no create and stops nothing.

**A generation that ended meanwhile.** A provisioning asks `stoppedMeanwhile` after every provider answer, the image poll's `ready` included: a stop row for the generation, its attachment ended, or the session no longer active on that generation (a delete or archive). It then writes nothing more, since the stop recorded the outcome, and if a create was sent it runs the same stop sweep (`abandonGeneration`).

**Attaching.** The check before `sandbox.attached` is made with no await before the commit. The commit stores the sandbox's id and expiry on any attachment that has not ended, and moves its state to `attached` only from `provisioning`: a bridge is accepted while the row is `provisioning`, and its `runtime.ready` may already have moved the row to `active`.

**A provisioning the object lost.** Provisioning runs in the object's memory, so a restart or eviction (a deploy, or a long image build with nobody connected) would leave the generation `provisioning` with nothing driving it. `provisioningInFlight` on the object names the generation its memory is provisioning, so the alarm can tell a lost one from a running one; a provisioning clears it only while it still names its own generation.

- While a generation is `provisioning` the alarm wakes every 90 seconds (`PROVISION_CHECK_MS`), and when nothing in memory drives it (`recoverProvisioning`) it asks the provider by name. A running sandbox is adopted and attached, since its bridge holds the credential whose hash is stored; otherwise the generation fails with a message asking the user to send again, and the stop sweep runs. Recovery cannot send a new create, because the bootstrap credential is kept only as a hash.
- It does not call a generation lost before its last create's `notAfter` plus grace, and while the provider cannot answer it asks again at the next check, for up to 20 minutes from the start (`PROVISION_GIVE_UP_MS`).
- The adopted sandbox's output is relayed after the alarm returns, so the relay does not hold the alarm's other work. Each check reads the attachment row the alarm already reads.
- The same check covers a generation whose row is live but has no expiry (`provisioningUnsettled` in `lifecycle.ts`): its bridge connected and reported ready, and the attach never ran, so nothing would schedule its replacement before Modal's ceiling. That sandbox ran, so the check never fails or stops it. It attaches a sandbox the provider names, and otherwise stores the expiry alone.
- In a recovery the expiry counts from when the provisioning began, the earliest the sandbox can have started. When only the expiry is stored and it has already passed, the replacement is put at least one check ahead (`storeCeiling`), because the alarm weighs the ceiling before the idle stop and would otherwise start a new sandbox for a session nobody may be using. Whether a live sandbox has gone is still the disconnect probe's question (record 01).
- A recovery that finds its generation ended while no stop owns the ending marks the attachment `failed` before it stops the sandbox by name, so the row does not bring the alarm back every 90 seconds (`abandonRecovery`).

## Harnesses

A harness is the coding-agent program that runs the model loop in the sandbox. The bridge drives each through a runtime adapter (record 04, "Runtime adapters"). `RUNTIME_CATALOG` in `packages/protocol/src/runtimes.ts` is the shared list of harnesses, their pins, and what each can drive. The image can install five; the open-source three are installed by default and the proprietary two only when the operator names them ("Harnesses in the image"):

| Harness | Pinned | Installed | Installed from |
|---|---|---|---|
| OpenCode (default) | 1.19.4 | always | The release's standalone binary, checked by size and SHA-256 |
| Codex | 0.164.0 | always | The npm registry's linux-x64 tarball, checked against its sha512 |
| Pi | 1.4.0 | always | `npm ci` with install scripts off, from the lockfile in `services/sandbox-controller/harnesses/pi`, which pins every package by integrity. Its `overrides` raise five of Pi's own dependencies (`cross-spawn`, `minimatch`, `semver`, `undici`, `ws`) past published advisories; Pi 1.4.0 pins the older releases exactly, and its local tests pass with the raised ones |
| Claude Code | 2.1.310 | when named | The native binary in the npm registry's linux-x64 tarball of Agent SDK 0.3.310, checked against its sha512 |
| Antigravity | 1.5.23 | when named | Google's tarball, checked by size and the SHA-512 its installer's manifest publishes |

Being in the image enables nothing: a deployment offers OpenCode alone unless `ONCUE_RUNTIME_ALLOWLIST` names others. A session's harness is chosen once (record 04, "Choosing the harness").

Each harness but OpenCode has its own image layer after the OpenCode, Node, and pnpm layer (`HARNESS_LAYERS` in `images.py`), the open-source ones first, so a version bump rebuilds only its layer and what follows, and naming a proprietary harness never rebuilds Codex's or Pi's. `test_images.py` fails when the layers and the catalog's `inImage` disagree, or the default set and its `installedByDefault`.

A layer only downloads the vendor's published artifact, checks its size and checksum, unpacks it, and installs it root-owned; it never strips, patches, or rewrites a binary, and a test fails on a layer command that could (`test_no_harness_layer_alters_a_vendors_binary`). Each layer runs the binary once to check its version.

### Harnesses in the image

The controller setting `ONCUE_SANDBOX_HARNESSES` names the proprietary harnesses the image installs: comma-separated ids (`claude`, `antigravity`), or `all` for all five. Unset or blank, the image installs OpenCode, Codex, and Pi. Naming one of those three is accepted and changes nothing. An unknown name fails the build and the deploy with a message that lists the valid names (`parse_sandbox_harnesses` in `images.py`).

It is read where the image is defined. `pnpm controller` and `scripts/build_sandbox_image.py` read it from their shell. `modal deploy` reads it in the deploying shell and sets its canonical value in the controller's own image environment (`controller_image`), so the deployed controller, which has no shell of its own, builds the set that was named, and an unknown name fails the deploy (record 20). The set is part of `image_version()`, so two sets never share a prepared image, and a different set is a different image to Modal too, since its layers differ.

`prepareImage` answers with the harness ids its image installs (`harnesses`). Before creating a sandbox, the session object compares the session's harness with that list and, when the image lacks it, fails the run without creating anything (`harnessNotInstalled` in `provisioning.ts`), with a message that names the harness and the setting: "Claude Code is allowed on this OnCue but is not installed in its sandbox image, so this session cannot run it. The operator installs it by adding `claude` to the sandbox controller's ONCUE_SANDBOX_HARNESSES and deploying the controller again." A controller from before the setting sends no list; its image installs every harness, and nothing is refused. The Worker does not learn the list before a session starts, so Settings and the composer still offer every harness the allowlist names; keeping the allowlist within the installed set is the operator's part.

### Licences

Each harness is the vendor's program under the vendor's terms; OnCue installs it unmodified and does not relicense it. The operator who installs a harness and offers it to people is responsible for meeting its terms.

| Harness | Licence | Checked |
|---|---|---|
| OpenCode | MIT | `LICENSE` at the `v1.19.4` tag of `anomalyco/opencode`, and the npm registry's `opencode-ai`, 2026-12-15 |
| Codex CLI | Apache-2.0 | The npm registry's `@openai/codex` 0.164.0, and `LICENSE` at the `rust-v0.164.0` tag of `openai/codex`, 2026-12-15 |
| Pi | MIT | The npm registry's `@earendil-works/pi-coding-agent` 1.4.0 (the package the image installs, earlier published as `@mariozechner/pi-coding-agent`, also MIT) and its entry in `harnesses/pi/package-lock.json`, 2026-12-15 |
| Claude Code | Proprietary: Anthropic's Commercial Terms of Service (API users) or Consumer Terms of Service (subscription plans) | The package's `LICENSE.md` ("All rights reserved. Use is subject to the Legal Agreements outlined here") and [Claude Code's legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance), 2026-12-15 |
| Antigravity | Proprietary: the Google Terms of Service and the Google Antigravity Additional Terms of Service | [Antigravity's terms page](https://antigravity.google/terms), 2026-12-15 |

OnCue supports Claude Code only with API keys: each user's own Anthropic key, held by the Model Broker and used through its relay. It never supports signing in with a Claude subscription or any OAuth login. Anthropic's page, read on 2026-12-15, says that running Claude Code in a product's hosted sandboxes requires the Commercial Terms and these conditions: the binary must not be modified; it must be installed and run as published, without removing, disabling, or restricting any authentication method built into it; the product must not pay for, resell, or intermediate Claude usage on its users' behalf, each user authenticating with their own credential and billed directly; and the Claude Code name may be used only in plain text to say the product runs it. Whether OnCue's relay and its pinned settings meet the second and third conditions has not been confirmed.

Antigravity's Additional Terms, read on 2026-12-15, permit running the unmodified harness through its supported interfaces, and name a third-party interface over the Agent Client Protocol and the CLI in headless mode as examples. They forbid modifying or bypassing its runtime, using the entitlements or sign-in tokens it issues outside that runtime, turning the harness into a plain model proxy for another agent loop, and sharing, pooling, or reselling one person's entitlements. OnCue starts the unmodified `agy` over the Agent Client Protocol with each user's own Google API key, through the relay; whether that meets these terms has not been confirmed, and is the operator's to judge before installing it.

The supervisor starts a harness only from its row in `RUNTIME_SPAWN_RULES` (`services/bridge/src/supervisor-protocol.ts`); a request naming no runtime uses OpenCode's.

Each harness is one definition in `packages/protocol/src/harnesses/<id>.ts`: its catalog facts, its binary, the environment keys beyond the base set, its placeholder keys, its fresh state directories, how the bridge drives it (`http`, `native`, or `acp`), and its port. `RUNTIME_SPAWN_RULES`, `RUNTIME_CATALOG`, the runtime host's fresh directories, and the dev host's binary variables are built from these definitions, which are plain data compiled into the supervisor's bundle, so the privilege boundary is still fixed when the bundle is built. `harness-definitions.test.ts` holds each generated row equal to a literal copy, so a change to a definition that widens a row fails a test that names the row.

- A `direct` row (OpenCode) starts exactly its binary.
- A `hosted` row (Codex, Pi, Claude Code, and every harness driven over the Agent Client Protocol) starts exactly Node, the runtime host, `--port N --`, and that harness's binary, then the flags that follow.
- Each row lists the environment keys it may pass. A row may mark a key as a placeholder, accepted only when its value is exactly `oncue-relay`, for a harness that refuses to start without a credential. Claude Code's `ANTHROPIC_AUTH_TOKEN` and Antigravity's `GEMINI_API_KEY` are the two. The model relay drops Claude Code's before attaching the broker's token; dropping Antigravity's is for the relay's Google route, which the providers work adds. No key a definition lists beyond its placeholders and loopback passwords ends in `TOKEN`, `KEY`, `SECRET`, or `PASSWORD`, or starts with `ONCUE_`, and a test holds it so.
- A row may also mark a key as a loopback password, accepted only as 64 lowercase hex digits (`LOOPBACK_PASSWORD_PATTERN`), a shape no provider, GitHub or Clerk credential has. Only OpenCode's `OPENCODE_SERVER_PASSWORD` is one. The bridge makes a new one for each of its processes and sends it on every request to OpenCode (`withOpenCodePassword` in `opencode.ts`); without it OpenCode 1.19.4 acts on a `text/plain` POST from any web page and gives a `localhost` page its CORS. The agent's processes can read it, as they could reach OpenCode anyway; a page cannot.
- A `hosted` row may also fix keys to exact values (`fixedEnv`): the start is refused (`env_value_not_allowed`) unless each is present with its value. Every row whose harness has seeded files or links fixes `RUNTIME_HARNESS` to its own id. A row may also refuse flags in the harness's own arguments (`refusedArgs`), alone or as `flag=value`; no row does now.

OpenCode serves on 4096. Every hosted harness shares 4098: the supervisor refuses a second agent while one is live (`already_running`), and a session's harness is chosen once (record 04), so two harnesses never run in one sandbox together. 4099 and 4100 are free again. Whether a harness restarted after a crash meets 4098 still being released has not been seen.

The runtime host (`runtime-host.ts`) runs the harness as its child and serves the child's stdin and stdout on one loopback port, one client at a time. A connection becomes the client only once its first byte opens a JSON message, which the bridge's clients always send first; one that opens with anything else, as every HTTP request from a web page does, or that is silent for 5 seconds, is closed, and at most four wait at once. While nobody is attached it keeps up to 1 MiB of output and then reads no more, so the child waits on its pipe and no line is lost. It exits with the child's code, or with 128 plus the signal's number, naming the signal on its error output. It holds no credential.

No hosted harness loads state the agent wrote under an earlier start. Every start gets a new `CODEX_HOME` under `/home/oncue-agent/.codex`, or a new Pi or Claude Code configuration directory under the agent's temporary directory, named by the bridge (`codexStateRoot`, `piStateDir`, `claudeStateDir`). The runtime host creates it as the agent before starting the harness and refuses to start on one that exists (`FRESH_DIR_ENV_KEYS`, the definitions' `freshDirKeys`, and `createFreshDirs`). The directories are writable because the harness keeps its state there; Pi, for one, writes and locks `auth.json`. Two things are left open on Codex: its own `CODEX_HOME` within one start, and the skills directories no setting turns off.

A harness that reads everything from its home gets a whole new home instead: its definition names `RUNTIME_FRESH_HOME`, the bridge sets that and `HOME` to the same new directory under the agent's temporary directory, and the runtime host refuses to start it unless the two agree. Antigravity is the one; its temporary files stay in the agent's own temporary directory. A definition can also name files the runtime host writes into a fresh directory before the start (`seededFiles`, `seedFreshDirs`), each with every parent made new and the file written exclusively, owner-only, so no file the agent planted is read in its place. The host writes only the files of the harness `RUNTIME_HARNESS` names, which the supervisor fixes for each row. A seeded file can take two values from the start, written `{{RUNTIME_RELAY_PORT}}` and `{{RUNTIME_MODEL_ID}}`, each refused unless it has its one shape (`SEED_VALUE_PATTERNS`: a port's digits; a model id of letters, digits, and `.`, `_`, `:`, `/` or `-`), so no value can end the string it sits in or start a setting of its own. Antigravity's settings file, which selects its Gemini API route and leaves Auto mode, is the only one, and takes neither value. The agent can still change a seeded file during the start, as it can its directory; outside the work tree, that is a write OnCue asks about first (record 09).

A definition can also link a path in a fresh directory to something the image prepared (`linkedPaths`), made only when the image holds the target. No definition uses it now.

A harness that would run what a repository names without asking, as Antigravity runs a repository's hooks and the commands of its MCP servers, plugins, and custom agents, is refused on a repository that carries any of them (`refusedRepositoryPaths` on its plan). The bridge checks the work tree before starting it, and its ACP client checks again before every prompt and after every finished tool call, stopping the turn with an error that names the file. A file written and acted on inside one tool call is not caught.

## Images and startup

Modal caches each layer by its commands and everything before it, per workspace. Every user's sandboxes run in their own workspace, so each workspace builds every new image once, for minutes. That build never runs inside a create:

- `prepareImage` (`prepare.py`) builds the image in the caller's workspace on a thread pool and answers `ready` with the Modal image id, or `building` when the build has not finished within the request's `waitMs` (at most 25 seconds). A call during a build joins it; a call after it is answered from memory. A build that fails or times out is answered as that failure. One that has run for 20 minutes without finishing is forgotten, so the next request starts another; one still waiting for a free thread is not. `image_version()` in `images.py`, a digest of that file, the bridge, supervisor, and runtime host bundles, the terminal host, and the installed harness set, says which image is current without building anything. Every answer also lists the harnesses the image installs ("Harnesses in the image"). It leaves out the Pi extension and Pi's lockfile, so a running controller does not notice a change to those alone.
- Provisioning polls `prepareImage` with a 20-second wait, at least 5 seconds apart, for up to 12 minutes (`PROVISION_PACING`, `MAX_PREPARE_POLLS`), under the 15 minutes a pending outbound request keeps a Durable Object in memory. A build that outlasts the budget fails the run with `image_preparation` and a message saying the build continues. `building` may fill the whole budget; five retryable failures in a row (`MAX_PREPARE_FAILURES`), a controller that does not answer among them, fail the run at once with the last failure's category.
- The Worker asks for the same preparation without waiting (`worker/modal/image-warm.ts`) when a workspace connects Modal, and on `GET /api/me` when the workspace's last ask was for another release, or more than six hours ago, or failed more than ten minutes ago. `image_warmed_release` and `image_warmed_at` on `modal_connection` record the last ask and serve as a claim, so concurrent page loads ask once. They record that an ask was made, not that a build finished.
- A create from an older Worker, which sends no image id, still builds the image inside the create.

`pnpm controller` also builds the image in the operator's workspace before it serves. Record 11, "Cache layers", has what else is reused between sandboxes. OnCue does not resume from a memory snapshot. No startup-time target is set here; the hosted one is in `../roadmap.md`.

## Repository and Git state

Durable work does not depend on the sandbox filesystem. Record 07 owns the Git workflow: the session's one branch, the hidden checkpoint ref, who may push, and the tokens. Two facts shape the sandbox. The agent cannot push, because the checkout's push URL cannot resolve and only the bridge holds a token. And because GitHub cannot scope a token to a branch, the bridge validates the exact ref, and push webhooks treat any other as an incident.

## Credentials and trust boundary

The sandbox runs model-generated commands, so it gets only short-lived, narrow credentials, and the bridge and the agent must not share a process environment: otherwise a shell command could read the bridge's credential and forge events.

### Why not a sidecar

A Modal sidecar would make the boundary a container boundary. Sidecars are available to ordinary workspaces. The bridge stays in the main container because it reads and writes the work tree, check logs, and attachments, which a sidecar could reach only through new supervisor verbs or a shared Volume. A sidecar is the written design for an egress proxy (record 09), not for the bridge. Sidecar isolation itself has not been measured.

### Unix-user separation

The mechanism is operating-system privilege separation inside one container, with four identities: root (the supervisor), the bridge user (uid 1000, `oncue-bridge`), the agent user (uid 1001, `oncue-agent`), which runs the harness and every check, and the browser user (uid 1002, `oncue-browser`), which runs only the agent's browser. Postgres and Redis, when asked for, run as their own package users, which hold nothing of the bridge's or the agent's; the agent reaches each only as a client on loopback. It is defence in depth, weaker than a proven container boundary: anything that escalates to the bridge user or root defeats it.

- `tini` starts the root supervisor as the entrypoint's only child. The supervisor alone receives the bootstrap credential, moves it into a bridge-owned file, removes it from its environment, and starts the bridge with an explicit environment.
- The supervisor serves a fixed set of requests on `/opt/oncue/supervisor.sock` (owned by the bridge user, mode 0600, in the bridge-owned 0700 `/opt/oncue`). The set is the privilege boundary: no general exec and no file verb, and a request outside it is refused rather than narrowed (`reviewRequest` in `supervisor-protocol.ts`).

| Request | What it does |
|---|---|
| `chown_workspace` | Hands the working tree to the agent user. |
| `start_agent` | Starts the harness as the agent user in `/workspace`, from its `RUNTIME_SPAWN_RULES` row, with only that row's environment keys. |
| `signal`, `wait` | Signal and wait for that one process. |
| `run_check` | Runs a repository command with `/bin/sh -c` as the agent user in its own process group, in the tree or in a base checkout under `/var/lib/oncue/base/`, with the agent's environment plus `CI` and any supplied secrets, killed after at most 30 minutes. With scope `setup` it runs the setup step, whose environment carries the setup-only secrets and none of the runtime ones. Output goes through pipes into a new file under `/var/lib/oncue/checks/` (root-owned, readable by the bridge's group, not traversable by the agent; `O_EXCL` and `O_NOFOLLOW`; capped at 25 MiB), and the pipes close when the check ends so a leftover process cannot rewrite a finished log. |
| `signal_check` | Sends SIGTERM or SIGKILL to a check's group. |
| `prepare_base` | Hands a base checkout the bridge wrote to the agent user, changing only entries the bridge user owns and never following a link or a second hard link. |
| `write_secret` | Writes one development secret under `/var/lib/oncue/secrets/` (root-owned, group `oncue-agent`, 0750) as a 0440 file only the agent reads, refusing reserved names, values under eight bytes or holding a newline or NUL, and more than twenty names. With scope `setup` it holds the value in root's memory for the setup step alone: no file, and in no check's or harness's environment. |
| `clear_secrets` | Removes the files at shutdown, and forgets the setup-only values. |
| `quiesce_agent` | Ends every process the agent user owns, in rounds of `kill -1` run as that user, and answers how many remain; refused while the harness or a check runs. |
| `start_service` | Starts Postgres or Redis from a fixed script as that service's own user, bound to loopback, and answers once it is ready or failed; its settings then join every later agent's, check's, and app's environment. |
| `start_app`, `stop_app`, `wait_app` | Runs the repository's app as the agent user in `/workspace` in its own process group, one at a time, output to a root-owned file under `/var/lib/oncue/apps`; stops its group; answers when it exits. |
| `scan_for_secrets` | Looks for every value root holds, setup-only and runtime, in one named set of directories (`SCAN_SETS`), never one the caller names, and answers clean, found with at most five paths, or failed; never a value. |
| `prepare_attachments` | Hands a directory of a message's attachments, written by the bridge under `/var/lib/oncue/attachments/` (root-owned, bridge group, 0771), to the agent user, so afterwards the agent reads the files and the bridge cannot. |
| `start_terminal` | Starts the terminal host as the agent user in `/workspace` with a fixed program and environment (`TERMINAL_ENV`), the services' settings, and no secret. The caller picks only a port from 1024 to 65535, never the preview's, and a size up to 500 rows and 1,000 columns. Refused while no agent is live (so never during setup or after `quiesce_agent`) and while one runs; `quiesce_agent` ends it with the rest, and the bridge's exit kills it. |
| `start_browser` | Starts the browser host as the browser user in its 0700 home `/home/oncue-browser`, with a fixed program and environment (`BROWSER_ENV`) and no secret. The caller picks only a loopback port from 1024 to 65535, never the preview's, for the host to dial, and a key of 64 hex characters it proves itself with. Refused while no agent is live and while one runs. |
| `stop_browser` | Ends every process the browser user owns, in rounds, and answers how many remain. Chromium's children leave the host's process group, and that user owns nothing else. |

A check is no escalation, since the agent can already run any command; the supervisor adds only where the output goes. It creates its directories at start, outside `/opt/oncue`, so the bridge cannot swap one for a symlink before root writes through it. The mechanism also holds these rules:

- The agent user has no sudo, no usable setuid or setgid path, no cross-user `ptrace`, and no read access to bridge memory or files.
- The model relay, the tool server, the runtime host, and the terminal host bind only loopback.
- Remote Git runs in the bridge, never through a credential helper the agent's shell can reach.
- The agent is started only by the bridge through the supervisor, never by the controller's `execute`. Modal puts a sandbox's Secret into the container's base environment, which every `Sandbox.exec` inherits, so `execute` unsets the bootstrap credential.

The control plane still treats the sandbox as fallible: it validates events, fences generations, narrows and revokes tokens, and audits pushes through GitHub webhooks. Verification evidence and repository state the bridge reports are trusted only as far as the sandbox is uncompromised.

### The terminal

The session's owner can open one interactive shell in the running sandbox (record 13). The object admits `terminal.open` only from the owner, only while the generation's sandbox is active, its bridge connected and naming the `terminal` capability, no stop under way, no terminal open or starting, fewer than twenty opened in the generation, and `ONCUE_TERMINAL` not `off`; it tells the bridge with a `bridge.terminal` frame. The bridge picks a free loopback port, asks the supervisor for `start_terminal`, connects to the host, and relays (`services/bridge/src/terminal-relay.ts`; record 04, "Terminal frames").

The host binds 127.0.0.1, takes one connection and stops listening, starts `bash --login` on a new pseudo-terminal in `/workspace`, and hangs it up (SIGHUP to its process group, SIGKILL two seconds later) when the bridge closes it or goes away, so closing needs no supervisor verb. It writes only fixed lines to its log, never a byte of the terminal, and the shell keeps no history file. The terminal closes when a stop begins, before the checkpoint, and never carries over to a new generation.

The terminal grants the owner nothing the agent does not have: the same user, environment rules, and directories, no secret beyond the files the agent's group already reads, and no reach into the bridge's user, files, or memory. The agent is its peer in the other direction too: anything running as the agent user can read what the owner types and draw on the owner's screen, and could even answer on the host's port before the host binds it. So the terminal says so, and nothing typed is trusted for anything.

Its bytes are not redacted, because the viewer is the owner who supplied the values and a redactor over a byte stream split across frames and escape sequences cannot be correct. They are stored, logged, and replayed nowhere, and the resume context and the model never see them. What it can show is what the agent user can read, which holds no credential by design: never the bootstrap credential, a model or GitHub token, a setup-only secret, or a check's log. What a user writes to files from it is in the work tree like the agent's, under the same scan before a snapshot (record 08).

How the pseudo-terminal behaves under Modal's runtime can be shown only by test C's `--terminal` probes and a live session. A local stack runs the same host as the developer's own user (`ONCUE_DEV_PYTHON`, `ONCUE_DEV_TERMINAL_HOST`).

### The browser

The agent has a browser of its own: four tools, `browser_open`, `browser_act`, `browser_read`, and `browser_screenshot` (record 12, "The agent's browser"), served by the tool server and the runtime host like OnCue's other tools. They drive the pinned headless shell through `playwright-core` in a separate process, the browser host (`services/bridge/src/browser-host.ts`), so the bridge loads no browser code.

- **Its own user.** The host runs as `oncue-browser`, which is neither the bridge's user nor the agent's. Cookies and pages the browser holds are out of the agent's reach, and the agent's files are out of the page's. Its home is its own, 0700, and holds only Chromium's temporary profiles, which end with the sandbox.
- **Started on first use.** The bridge listens on a free loopback port, asks the supervisor for `start_browser` with that port and a fresh key, and accepts one connection whose first line carries the key (compared in constant time). It stops the host after ten minutes without a call (`BROWSER_LIMITS.idleStopMs`) and when it stops, with `stop_browser`.
- **What it may reach.** Every connection Chromium makes goes through the address gate in the host (record 09, "The agent's browser").
- **Chromium's own sandbox.** The host first starts Chromium with its user-namespace sandbox and, if that fails, without it (`TRY_CHROMIUM_SANDBOX`). Under Modal's runtime it starts as uid 1002 with its own sandbox (test C's `--browser`).
- **Locally**, `ONCUE_DEV_CHROMIUM_BIN` names a `chrome-headless-shell`, and the dev supervisor runs the same host as the developer's own user, in a directory beside the clone (`scripts/dev-runtimes.mjs`). The end-to-end suite names the shell Playwright installed for itself (`apps/web/e2e/dev-chromium.ts`).

On Modal, Chromium starts as uid 1002 with its own sandbox and opens a blank page in 150 to 250 ms (test C), and OpenCode handed a screenshot to Sonnet 5 in a live session. Whether Claude Code, Codex, and Pi each pass a picture to the model is not shown.

### The preview port

When the container's environment names the preview port (`ONCUE_PREVIEW_PORT`, set by the controller only for a create with `preview`), the supervisor's first act, before its directories, its socket, or the bridge, is to bind port 4097 (`preview-splice.ts`). Once the bridge runs it can ask for agent-user processes, and one could otherwise bind the tunnel's port.

- It binds `0.0.0.0` and, where the sandbox has IPv6, `[::]`, then tries every specific local address: loopback and each address of each interface read at that moment. A specific bind the kernel refuses as in use is covered by the wildcard and counts as held; one that succeeds is listened on and spliced like the wildcard's; any other failure fails the hold. It never closes any of them.
- The specific binds exist because Modal's runtime does not follow Linux here: there an agent with `SO_REUSEADDR` could bind a specific address beside root's wildcard. Node sets `SO_REUSEADDR` on every listener and Linux has no exclusive-bind option, so holding each address is the only lever. The rest of `127.0.0.0/8` cannot be held address by address; a socket the agent binds there takes only connections made to that address, which nothing but the agent makes.
- Each connection is spliced, byte for byte, to the bridge's relay on `/opt/oncue/preview.sock` in the bridge's 0700 home. Root parses and logs nothing about it, holds at most 128 at once, and answers a fixed 503 when the relay is absent. Root splices because Node cannot pass a descriptor over a plain Unix socket, and a listening socket two processes hold is accepted from by both.
- Only after the bind succeeds does the supervisor itself put `ONCUE_PREVIEW_HELD` in the bridge's environment. If the port was named and could not be held, or the environment names any other port, every verb that starts an agent-user process (`AGENT_SPAWNING_OPS`) is refused with "the preview port is not held", and the bridge's boot fails with that reason.
- When the bridge exits, the supervisor ends every agent-user process before it returns, so none outlives the hold.
- 4097 is refused as `start.port`, `preview.port`, and a terminal port.

The relay runs in the bridge process as the bridge user. The agent already reaches HTTP parsers in that process (the model relay and the tool server on loopback), so the internet reaches no parser the agent could not; a fourth user would add an image change and a hand-off for isolation the agent's existing access does not need. Record 09, "Previews", has the relay's rules.

### Test C

`services/sandbox-controller/scripts/test_c_probe.py` tests this boundary live against a real sandbox. The agent user cannot read the bootstrap file or the bridge's or PID 1's environment or memory, cannot `ptrace`, has no `su`, `sudo`, setuid file, or capability, and can write nothing root runs; the bridge cannot read supplied secrets, placed attachments, or the agent's temporary and Codex directories. Flags add probes for what a session has:

| Flag | What it adds |
|---|---|
| `--secret NAME` | A supplied value appears nowhere but the agent's own secrets file |
| `--setup-secret NAME` | A setup-only value is in no file under the agent's or the bridge's directories and in no process's environment |
| `--services` | Postgres and Redis run as their own users and the agent reaches each as a client |
| `--restored` | The agent reads the restore mount and cannot write at its root |
| `--terminal` | The shell is the agent's, with nothing of the bridge's, one at a time, gone after the close, and recorded nowhere |
| `--preview` | The agent cannot bind the preview port on any address, or reach the relay's socket; an unticketed request gets 401 from inside and through the tunnel; root alone listens |
| `--browser` | The browser user cannot read the bridge's or the agent's files or the bootstrap file, and the agent cannot read the browser's home; the browser's files are root's and read-only; and it records Chromium's start-up time and memory with its own sandbox and without |

A change to the image, the entrypoint, the supervisor, or the Unix users, a version bump included, is a run of test C. Record 23, "Test C after any image change", says when a run is due, bridge changes included. Every run is recorded with the image it ran on, and that record bounds what may be claimed: no record may present the boundary as proven beyond it. It needs a live sandbox, so it is not part of `pnpm check`.

### Credential rules

Credentials are scoped to one session and purpose and reach the sandbox only when needed. Long-lived model and GitHub credentials stay outside it; only disclosed development secrets enter it, never production credentials (record 08). Secret values are redacted from events, logs, and artifacts. Stopping or replacing a sandbox revokes its access. The outbound network allows TLS on 443 to any public host by default, and to a host list under a narrow preset (record 09).

## Resource controls

| Limit | Value |
|---|---|
| CPU and memory | One class, `standard`: 0.5 CPU requested and 4 allowed, 2 GiB memory requested and 16 GiB allowed (`_RESOURCE_CLASSES` in `images.py`). Modal bills a sandbox on the larger of its request and its use, so an idle sandbox costs the request while a repository's tests may burst to the limit and pay for what they use. Above the CPU limit Modal throttles; above the memory limit it kills the sandbox ("Sandbox loss") |
| Lifetime | Modal `timeout` of 24 hours; no Modal `idle_timeout` (record 11, "Idle shutdown") |
| Idle | 5 minutes, enforced by the object (record 11) |
| One check | 30 minutes (`CHECK_TIMEOUT_MS` in `services/bridge/src/verify.ts`, `MAX_CHECK_TIMEOUT_MS` in the supervisor) |
| Artifacts | 25 MB each, 100 MB per run (record 03) |
| The bridge's own Git calls | clone 10 minutes, its follow-up fetch 2, push 5, checkpoint patch 2 (`git.ts`); checkpoint snapshot 5 (`checkpoint.ts`); a token revocation 15 seconds |
| The bridge's other network calls | each artifact or attachment transfer 60 seconds (`ARTIFACT_TRANSFER_TIMEOUT_MS`); the model relay's bounds are in record 06, "The relay" |

Disk, process-count, and per-command limits other than checks are not set. The provider's enforced limits are the final protection. Modal Queues and Dicts are not used; if they are, they may hold execution-side coordination only, never sessions, approvals, audit records, or results.

## Failure and recovery

### Provisioning failure

The driver translates provider errors into the stable categories above, and a permanent failure leaves the session readable with the category. "Images and startup" and "Retries, adoption, and the stop after a failure" have what is retried.

### Bridge fails to connect

The sandbox is not marked ready. No retry is automatic: a driver failure before `sandbox.attached`, or a bridge that reports `runtime.disconnected` with `boot_failed` (the clone, hand-over, start, or health check failed) and `expectReconnect: false`, ends the generation as a failed provisioning, and a later message provisions a new one. The object sets no deadline for a bridge that never connects at all.

### Process crash

The harness is not restarted. The bridge sends `runtime.disconnected` with `runtime_exited` or `runtime_crashed`; a run still waiting on the agent ends `run.failed`, while a run already measuring its diff or running checks finishes those.

### Sandbox loss

The session stays available. A replacement starts from the base commit, the pushed checkpoint or patch bundle, the event history, and artifacts. Changes since the last checkpoint may be lost.

Modal's kill above the memory limit and OnCue's own terminate can both read as exit 137, so the exit code cannot tell them apart. The controller reads Modal's own record of the finished task beside it, `GenericResult.status` and whether its exception text names memory, and `getStatus` answers an `exitReason` beside the state: `terminated`, `out_of_memory`, `provider_evicted` (Modal's memory manager freeing its host), `timed_out`, `exited`, or `failed` (`exit_reason` in `sandboxes.py`). The text itself is never kept or relayed. A loss the disconnect probe finds records the reason on `sandbox.stopped`, the timeline names it ("Sandbox ran out of memory"), and the warning and the run's failure say so before what was lost. `value` stays the bare state, so a Worker that knows no reason ignores it.

### Provider outage

New sessions fail clearly; existing sessions show their last known state. There is no failover to another provider.

## Not built

`../roadmap.md`, "Sandboxes and environments" and "Verification": images prepared per repository, dependency caches, resuming a lost provisioning where it stopped, a connect deadline, a supervised harness restart, and browser checks that count as verification.

## Conditions for reconsideration

Review Modal if measured startup time, cost, regions, resource ceilings, security controls, or reliability are unacceptable. The `SandboxDriver` makes that change possible without touching session semantics.
