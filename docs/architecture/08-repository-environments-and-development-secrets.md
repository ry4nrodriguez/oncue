# Repository environments and development secrets

**Status:** Approved foundation

## Purpose

A remote agent is useful only if it can prepare, run, and check the repository. OnCue combines automatic detection with an optional, version-controlled `.oncue/project.yaml`, and supplies narrowly limited development secrets when a project cannot run without them.

## Decisions

- OnCue detects conventional project commands automatically.
- A repository may add `.oncue/project.yaml` for predictable setup and checks. It holds configuration and secret names, never values.
- Users save secret values in OnCue settings, per repository. Pasting one into chat does not save it.
- The secrets a session will receive are disclosed before launch.
- Only development and test credentials are supported. Production credentials, live payment keys, production databases, deployment keys, and cloud administrator credentials are excluded.
- A secret placed in the sandbox is treated as readable by the agent and by repository code.
- Anything reusable (images, caches, snapshots) is prepared before secrets arrive, and no secret-bearing sandbox is ever snapshotted.
- A repository's tree may be saved after a setup that succeeded and scanned clean, and restored for a later session on the same image. The Git commit the session is granted is always the tree; a snapshot only brings back what the clone ignores, so it can make a start faster and never different.
- A repository's `setup` runs as the agent user after the clone and before the harness starts. With none declared, the lockfile's install is the setup when the image has its package manager.
- A secret may be setup-only: given to the setup step and to nothing else, and gone before the agent starts. Setup-only secrets are kept from the agent and from snapshots, but not from repository code that runs during setup, which can read one and send it anywhere public HTTPS reaches, as any other process it starts could.

## Configuration layers

The bridge resolves commands right after it clones the base commit (`services/bridge/src/repo-config.ts`), in this order, later layers winning:

1. **Platform defaults.**
2. **Detection.** `package.json` scripts named `test`, `lint`, `typecheck`, `build`, and `dev`, run with pnpm, yarn, or npm according to the lockfile present (npm when there is none). The lockfile also gives the install command (`pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`, or `npm ci`); with no lockfile there is no install. Detection is best-effort: it makes conventional projects work with no setup and is not expected to understand every repository.
3. **`.oncue/project.yaml`.** A small reader accepts only `version`, `setup` (one shell command on one line, at most 4,096 bytes), `services` (a list drawn from `postgres` and `redis`), `start` (`command`, `port`, `ready_path`, `ready_timeout_seconds`), `commands` (the same five names), `preview` (`port` and `health_path`), and `secrets` (`required`, `optional`, and `setup` lists of names). A name may be in `setup` and in `required` or `optional`; it is then delivered once in each scope, and counts once toward the cap of twenty. Any other key, a list outside `secrets`, an anchor or alias, or deeper nesting is rejected with its line number and reason. A command the file names wins over detection.

No layer can enable production access or override a platform security boundary. Each resolved command carries its source (`platform default`, `detected`, or `.oncue/project.yaml`), and the bridge writes the resolved definition into the session's output as one `environment definition:` line, each command cut at 200 characters.

The setup resolves the same way: the file's `setup`, else the lockfile's install when the image has its package manager (npm or pnpm; yarn is not installed, so a yarn lockfile gives no setup), else none (`resolveSetup` in `repo-config.ts`). It is named on the `environment definition:` line with its source.

When at least one check command resolved, a checks run runs `test` and `typecheck` as required checks and `lint` and `build` as recommended ones; `dev` is never a check, and no check installs anything, since the setup already did (record 14). A command in the file is any shell command, so `commands` describes a repository in any language; only detection is limited to `package.json`. When nothing resolved and the clone has no `package.json`, a marker file (`pyproject.toml`, `go.mod`, `Cargo.toml`, and the others in `STACK_MARKERS` in `repo-config.ts`) names the stack in the warning, so it says which language OnCue saw and that commands must be declared; markers never run anything. The lockfile's install also prepares the base checkout for a base comparison; a setup the file declares is not run there.

An invalid file is ignored for commands, and the bridge resolves from detection alone. For secrets it matters earlier: see "Per-session disclosure".

## Setup

The bridge runs setup between the hand-over of the work tree and the harness's start (`beginSetup` in `services/bridge/src/agent.ts`):

1. When the git grant carries setup-only secrets, the bridge hands them to the supervisor with scope `setup` while the clone runs, and setup waits until the supervisor holds them.
2. Setup runs through `run_check` with scope `setup`: `/bin/sh -c` as the agent user in `/workspace`, with the agent's check environment and the setup-only values, and none of the runtime ones, killed at 30 minutes. Its output goes to a root-owned log like a check's. The timeline shows `environment.setup` started, and finished with the outcome and, for a failure, the redacted tail of the output.
3. `quiesce_agent` ends every process the agent user owns, so nothing setup started outlives it into the agent's time with a setup-only value in its environment.
4. `scan_for_secrets` with the set `post_setup` looks for every value the supervisor holds, setup-only and runtime, in every place the agent user can write that outlives a process: `/workspace`, the agent's home, `/tmp`, `/var/tmp`, and `/dev/shm`. It matches file names and contents exactly, follows no link, reads each file once, and stops at 4 GiB, two million entries, or two minutes (`secret-scan.ts`).
5. The harness starts.

A setup that fails, runs out of time, or cannot run does not stop the session: the agent starts anyway, and the timeline says so with the output's tail. Three things do stop it, on that sandbox, with a boot failure that says why: a setup-only value found in a file (`secret_left`, naming at most five files and telling the person to reference the variable from the file instead of writing its value), a process the supervisor could not end (`processes_left`), and a scan that could not run or ran out of budget (`unchecked`). Setup runs again on every sandbox the session gets, so it must be safe to repeat.

The setup step runs repository code with setup-only values in reach. Everything here keeps those values from the agent and from what a later sandbox could restore; nothing keeps them from that code. The scan is exact-match like the redactors: an encoded or split copy passes.

## Services

A repository may ask for Postgres and Redis under `services`. The image installs both, and nothing starts either until a sandbox's bridge asks, before setup, through the supervisor's `start_service`. Each starts from a fixed script as its own package user (`postgres`, `redis`), bound to 127.0.0.1, with its data in its own 0700 directory under `/var/lib/oncue/services`; nothing in the file can change how. Postgres trusts one role from loopback, `oncue`, which owns the database `oncue` and is not a superuser; its superuser is reachable only on a socket in a directory only the `postgres` user can open, and every other loopback login is rejected. Redis runs with no persistence. Once a service runs, the supervisor adds its settings (`DATABASE_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `REDIS_URL`) under the environment of every later agent, check, setup, and app; a runtime secret with one of those names wins in a check's environment. A service that does not become ready is reported (`environment.services`) and setup runs anyway. Services are not kept across sandboxes: a new sandbox starts them empty, and setup recreates what the repository needs.

## The app

`start` names the repository's app: the command, the app's own `port` on 127.0.0.1 (1024 to 65535, and never a port OnCue's own processes use there: OpenCode's 4096, the preview relay's 4097, the port every other harness shares, 4098, Postgres's 5432, Redis's 6379), a `ready_path`, and how long to wait for it (`ready_timeout_seconds`, at most 600, 120 by default). Nothing is detected for it. The app must listen on loopback; how a person reaches it is the preview's concern, and nothing here opens, reserves, or names a public port.

The app starts in one of two ways, once the sandbox's runtime is ready. The person's is `app.start` (record 04); opening the Preview tab sends it (record 13). The agent's is the `preview_start` tool, which names a command, a port, and optionally a ready path for this sandbox alone, held to the project file's rules and written nowhere (`services/bridge/src/preview-tool.ts`; record 09, "Previews").

Each `app.start` first reads `.oncue/project.yaml` again from the work tree, so a `start` the agent wrote during the session counts without a new sandbox. The bridge never reads that file as itself after the hand-over, because the agent owns the tree then and could make the path a link to a bridge file: it runs a fixed command through `run_check` as the agent (`PROJECT_REREAD_COMMAND` in `agent-io.ts`), reads at most 64 KiB of its output, and parses it with the same reader. No file means no app, unless the agent named one. A file that does not parse, a read that could not run (a check was running), or an oversized one keeps what the bridge knew, and the log says so without quoting the file. `preview.port`, when the file names one, is the port the preview shows instead of `start.port` (same range, same reserved ports); `preview.health_path` is not used, since readiness is `start.ready_path`.

The supervisor's `start_app` runs the command with `/bin/sh -c` as the agent user in `/workspace`, in its own process group, with the checks' environment, the runtime secrets, and the services' settings, its output in a root-owned file under `/var/lib/oncue/apps` the agent cannot read. One app runs at a time. The bridge asks `http://127.0.0.1:<port><ready_path>` every half second, counting 200 to 399 as ready (any answer at all when no path is named), and reports `environment.app` as starting, ready, or failed (`timed_out`, `could_not_start`, `exited_early`, with the redacted end of its output); an app that never answers in time is stopped. `app.stop` ends its process group; an app that ends on its own after it was ready is reported `exited`. Ending the agent's processes, after setup and before a snapshot, ends the app too.

## Environment snapshots

For repository sessions only (`apps/web/worker/session/object/environment-snapshots.ts`). A snapshot is a provider image of `/workspace` alone (`SNAPSHOT_DIRECTORY` in `services/sandbox-controller/images.py`), in the workspace's own Modal account; the controller's three routes (`snapshotWorkspace`, `restoreWorkspace`, `deleteSnapshots`) take no path. The provider's whole-filesystem snapshot is never taken: `scripts/check-actor-boundary.mjs` fails `pnpm check` if `snapshot_filesystem` or `createCheckpoint` appears in the controller or the Worker, if `SNAPSHOT_DIRECTORY` or `RESTORE_DIRECTORY` reaches `/var/lib/oncue`, `/opt/oncue`, `/home`, `/root`, or `/`, and if `snapshotWorkspace` is called outside `environment-snapshots.ts`.

**Saving.** A session's first generation on a repository and image with no recent snapshot asks the bridge, in its git grant, to save its tree. After setup succeeds, its processes are ended, and its scan is clean (above), the bridge reports `environment.snapshot_ready` and holds the agent. The object snapshots the tree for seven days, records an `environment_snapshot` row in D1 through the outbox (migration 0023), marks every other ready row for that repository and image `delete_owed`, and sends `bridge.environment`, on which the bridge starts the agent; it starts it anyway after three minutes. The wait shows as its own step on the sandbox row ("Saving the repository environment for the next session"). A failed save is reported and the agent starts. Runtime secrets are delivered only after the runtime is ready, later than the save, and setup-only values are gone and scanned for before it, so no value the sandbox was given is in the tree saved.

**Restoring.** After the image is prepared, one indexed D1 read picks the newest ready snapshot of the repository on that image. One made in the last 24 hours, and not within an hour of its expiry, is mounted after create at `/mnt/oncue-restore`, beside the work tree (`RESTORE_DIRECTORY`, the bridge's `RESTORE_DIR`), and the git grant is held until the mount answers. The bridge clones the granted commit fresh, as always, then as the agent copies from the mount only the files the clone lacks, never `.git`, and runs `git clean` so only files the commit ignores remain (`restoreCopyCommand` in `services/bridge/src/agent-io.ts`). The tracked tree is exactly the granted commit whatever the snapshot holds; setup then runs as always and finds its dependencies in place. A snapshot over a day old is not restored: that session clones fresh and saves a new one, so no snapshot is ever made from a restored tree and none depends on another's expiry. A mount the provider answers `not_found` marks the row `missing`; any failed mount leaves a plain clone that saves anew, and a failed copy leaves the clone as it was. A grant carrying a recovery patch bundle never restores. The key the restore and the save use is the commit the control plane names in the git grant (`headSha`), never the head of a branch, so where that commit comes from can change without changing this.

**Expiry.** A row's `expires_at` is the snapshot's own seven days, and a row is never trusted past it. Whether a snapshot of a mounted directory inherits its parent's expiry does not matter, since none is made from a restored tree.

`ONCUE_ENVIRONMENT_SNAPSHOTS=off` turns saving and restoring off for a deployment.

**Deletion.** The five-minute scheduled run deletes a superseded snapshot's image with the workspace's own credential and then its row, and drops rows past their expiry without a call; deleting a session owes its snapshots the same delete, and disconnecting Modal deletes every image before the credential goes (record 19, "Scheduled work" and "Limits").

## Validation and trust

The repository file is code-controlled input, not platform policy. Setup commands run inside the sandbox as the agent user. The file cannot ask for production credentials, another user's resources, OnCue credentials, base-branch writes, weaker isolation, or unauthenticated public ports; the reader has no key that could express any of these.

## Development secret storage

A saved secret belongs to one workspace and one repository connection (`development_secret`, migration `0008_development_secrets.sql`; `apps/web/worker/secrets/store.ts`). The value is sealed with the credential envelope (record 06) and never returned to the browser. The routes are in `apps/web/worker/routes/secrets.ts`: list names, save or replace a value, delete, and read what the project file asks for.

- **Names** match `^[A-Z][A-Z0-9_]{0,63}$`; reserved names and platform-credential names are refused; a file may declare at most 20, and a name in both `required` and `optional` is rejected (`services/bridge/src/secret-names.ts`).
- **Values** shorter than eight characters are refused because the redactor cannot protect them; values over 32 KiB are refused so they fit the supervisor's cap on one environment value; values containing a newline, carriage return, or NUL are refused because they could smuggle a second value.
- **Status** is `active`, or `unreadable` when the value cannot be decrypted, which asks the user to save it again.
- **A replaced value's old row is kept**, superseded (`0011_superseded_secrets.sql`), because a sandbox that was sent it still holds it. The object records which rows each generation was sent, by id, before the frame leaves, and rebuilds its redactor from those rows after a wake. Deleting a secret destroys the live row and its superseded copies.

The file can say `DATABASE_URL` is required but cannot choose which stored value is used; the name is resolved only after workspace and repository ownership are confirmed.

## Per-session disclosure

Before a session is created, the Worker reads `.oncue/project.yaml` at the base commit, on the branch the session starts from (record 07), under a `contents: read` token it revokes at once (`apps/web/worker/secrets/disclosure.ts`), so the disclosure comes from the control plane's own read, never from a sandbox. The composer's early read (`GET /api/repositories/:id/secret-requests`) verifies the GitHub installation first and answers `github_reverification_required` when it needs reconnecting, so the composer says so rather than that the file could not be read.

The disclosure card sits above the composer and blocks the first send. It groups names as **Required**, **Optional** (the user chooses whether to include each), **Setup only** (given to the setup step alone, supplied whenever a value is saved), and **Missing** (declared, nothing saved). A setup-only name with nothing saved is a warning, never a reason to refuse or degrade the session: setup runs without it. An invalid file is shown with its line and reason, and the user may start without secrets. The user's answer travels with session creation and is judged again against the Worker's own read. A card drawn before the branch moved is refused with `base_moved` (409) naming the new tip, and the composer reads the card again there and shows it. What the launch disclosed is stored as names in the session object, remembered per repository (`0009_secret_disclosures.sql`), and recorded once as `secrets.disclosed`, whose `setupSupplied` and `setupMissing` name the setup-only ones. Only names are ever recorded. The saved setup-only names are kept in `session_setup_secret`.

A session is degraded, and none of its runs can end `verified`, when a required name has nothing saved, when a required value has not yet been acknowledged by the current generation's bridge, or when it started from an invalid file (which may have named a required secret). The warning appears on the timeline and on every outcome.

"Supplied" and "approved" are different facts: the object records `secrets.supplied` only when the bridge acknowledges that the supervisor wrote the file.

### Asking during a run

The agent can ask for an optional name the user left unticked through the `secret_request` tool. The harness's permission mechanism holds the call (record 04 says how for each harness); the bridge asks the session object, which judges the request against its own rows (declared optional, saved, not already supplied to this generation, not denied in this run, at most five per run) and writes the approval card itself. The card has no deadline, and silence denies nothing: a run that waits long is parked with its sandbox stopped, and the answer resumes it (record 04, "Cards that wait"). An approved name is supplied to every later sandbox of the session too. The gate is cooperative, since the agent user can reach the harness's loopback API, but answering it releases nothing: a value exists in the sandbox only when the object sends it after the user's click. Record 04 has the approval frames and record 09 the tier table.

## Where a value goes

The value is opened by the session object only when it sends it, in a `secret` grant over the bridge's socket: after `runtime.ready` for the launch's selection, and after the click for an approval. The object keeps names, never values, across hibernation. A grant the bridge never answers is settled as not delivered after two minutes.

A setup-only value takes another route. The object opens it each time it sends a generation's git grant and puts it in the grant, recording it as sent to that generation first, so its redactor knows it after a wake. The bridge adds it to its redactor and hands it to the supervisor with scope `setup`. The supervisor holds it in memory alone, never in a file, gives it only to the setup step's environment, includes it in every scan, and forgets it at `clear_secrets`. The git grant's acknowledgement is its receipt; it has no `secrets.supplied` of its own.

The bridge passes a runtime value to the root supervisor, which writes `/var/lib/oncue/secrets/<NAME>` in a directory it creates at start (owner root, group the agent's, mode 0750). Each file is created fresh with `O_EXCL | O_NOFOLLOW`, owner root, group the agent's, mode 0440, so only the agent user (and root) can read it. There is no combined env file. The supervisor adds the values to the environment of the checks and the app it starts, and to nothing else; the harness's own environment is untouched, and the tool's answer tells the agent the file's path. The launch's first prompt waits until the files are in place. The supervisor removes the files at `runtime.shutdown` and again whenever the bridge ends; a new generation starts with none and a resumed session is sent the launch's selection again.

On its way the value passes through the memory of the session object, the bridge, and the supervisor, which test C shows the agent cannot read. It never enters the bridge's environment, a file the bridge owns, an event, a log line, or an artifact. One exception: a check that prints its environment writes the value into its output file under `/var/lib/oncue/checks/`, which root writes and the bridge's group reads so the bridge can redact it before upload; that file lives for the sandbox's life.

## The unavoidable sandbox boundary

When an application reads a secret from a file or environment variable, other code in the same sandbox can usually read it too. Encryption protects a value stored and in transit, not in use. So every credential must be safe to expose in a temporary development machine: a payment provider's test key, a temporary test-database password, a narrow development token, a credential minted for the session. Never production payment keys, production database credentials, deployment or cloud administrator credentials, or permanent GitHub App or model-provider credentials.

## Redaction and publishing

The bridge knows the exact values it received and redacts them from every event payload, log line, streamed chunk (each stream holds back a tail that could be the start of a value, so a value split across chunks is still caught), and the bytes of every artifact it uploads (`services/bridge/src/redaction.ts`). The session object keeps its own redactor as a second layer. Both match exact values only: an encoded, transformed, or split value passes, as does one inside a binary file's patch. Redaction reduces accidental exposure; it is not a boundary.

While a session holds secrets, every checkpoint is scanned before anything is published. On a match, or when the patch cannot be read, the bridge pushes nothing, makes no patch bundle, revokes the unused push token, and reports `git.push.failed` with category `secret_in_changes`, naming at most five files and counting the rest. The object stores at most three such reports per generation. The work stays in the sandbox until the user removes the value from the files.

When a session ends, secret files are removed, session-issued credentials are revoked or expire, and anything else disappears with the sandbox.

## Failure behavior

- **Configuration is invalid:** The disclosure card names the line and reason; the user may start without secrets, and the session is degraded. The bridge resolves commands from detection.
- **Required secret is missing:** The session starts degraded and cannot end a run `verified`.
- **Secret cannot be decrypted:** The row becomes `unreadable`, nothing is sent, the card or launch row says "not delivered", and the user is asked to save it again. A required one keeps the session degraded.
- **Setup or check command fails:** Its log is kept, redacted, and names the command (record 14).

## Not built yet

`../roadmap.md`, "Sandboxes and environments": more detection than `package.json` and lockfiles, a setup proposal the person can correct, `runtimes` in the project file, dependency caches outside the work tree, and a snapshot of a session's own tree at an idle stop. Also not built: session instructions as a configuration layer, cache-invalidation files and approved network needs in the project file, lockfile checksums recorded with the session, and OnCue proposing a `.oncue/project.yaml` through a session branch.

## Conditions for reconsideration

Revisit before production access is introduced, when repositories need complex private-network dependencies, or when a proxy can keep secret values away from repository code while staying usable. A brokered tier of secrets behind an egress proxy in a Modal sidecar is a written design and is not built (`../roadmap.md`).
