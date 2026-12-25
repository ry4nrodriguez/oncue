# Operating a deployment

## Updating

Pull the new revision and run `pnpm install`. Then, in this order:

1. **Migrations**, if `apps/web/migrations/` gained files:

   ```bash
   ONCUE_ENV=hosted pnpm wrangler:hosted d1 migrations apply DB --remote
   ```

2. **The controller**, if anything under `services/sandbox-controller` or
   `services/bridge` changed. From the repository root, `pnpm check` (or
   `pnpm --filter @oncue/bridge build`) rebuilds the bridge bundle the image
   copies; then, from `services/sandbox-controller`:

   ```bash
   uv run modal deploy app.py::controller_app
   ```

   Set `ONCUE_SANDBOX_HARNESSES` in that shell to the same value as the last
   deploy every time. A deploy without it installs only OpenCode, Codex, and
   Pi, and sessions on any other agent are then refused.

3. **The Worker**:

   ```bash
   ONCUE_ENV=hosted pnpm deploy:hosted
   ```

The controller goes before the Worker because a newer controller serves an
older Worker, and not the other way round: a controller refuses a field it does
not know. An update that also changes the bridge can break sessions that start
between the two steps, so do them back to back, when nobody is working. `curl <worker-origin>/api/health`
reports the release that is live.

After deploying a controller whose sandbox image changed, run the bridge
isolation test on a sandbox built from the new image. Start
a session, take its sandbox id from the session's Modal panel, and from
`services/sandbox-controller` run
`uv run python scripts/test_c_probe.py <sandbox-id> > results.json`. It exits
with an error if any check fails.

### Keeping an older controller for a while

Live previews are on by default, and a Worker from this
revision asks the controller for a preview address with every new sandbox. A
controller deployed from a revision older than 2026-11-21, the October one
included, does not know that field and refuses it, so **every new session
fails to start**. Either:

- deploy the new controller before the new Worker, as the order above says; or
- if you have to keep the old controller for a while, set `ONCUE_PREVIEWS` to
  `off` before you deploy the Worker, which then leaves the field out. Set
  `ONCUE_ENVIRONMENT_SNAPSHOTS` to `off` too, because an old controller has no
  snapshot routes, and leave every repository on the default network preset.
  This combination follows from the code and has not been run.

```bash
ONCUE_ENV=hosted pnpm wrangler:hosted secret put ONCUE_PREVIEWS
```

Once the new controller is up, delete the secrets
(`ONCUE_ENV=hosted pnpm wrangler:hosted secret delete ONCUE_PREVIEWS`).

### Updating a deployment made from the October 2026 revision

The first published revision is from 14 October 2026. Everything below has
been added since, and the order above still holds: migrations, then the
controller, then the Worker, back to back.

1. **Pull and install.** `git pull`, then `pnpm install`, then `pnpm check`,
   which also rebuilds the bridge bundle the controller's image copies.
2. **Twelve migrations, `0023` to `0034`.** Apply them with the command in
   step 1 of "Updating". Each is additive except `0032`, which rebuilds the
   model-connection table to accept more providers and copies every row and
   its sealed key unchanged. None needs anything from you.

   | Migration | What it adds |
   |---|---|
   | `0023_environment_snapshots` | Saved repository environments (record 08) |
   | `0024_notifications` | Where a workspace's notifications go (record 17) |
   | `0025_commit_author_and_checkpoint_ref` | The commit author and the hidden checkpoint ref (record 07) |
   | `0026_repository_egress` | A repository's network preset (record 09) |
   | `0027_feedback_watch` | When GitHub's CI and review comments are next read (records 07, 14, and 16) |
   | `0028_sidebar_preferences` | How each person arranged the sidebar |
   | `0029_previous_task_branch` | A session branch's name before a rename (record 07) |
   | `0030_session_list_facts` | What a session-list row says beside its status |
   | `0031_usage` | What each workspace spent, per run and per sandbox (record 03) |
   | `0032_model_connection_providers` | Google, xAI, and Meta keys beside Anthropic and OpenAI (record 06) |
   | `0033_tool_connections` | Outside tool connections, Notion first (record 06) |
   | `0034_workspace_limits` | Each workspace's model-spending limits (records 06 and 09) |

3. **The controller.** Deploy it as above. Its sandbox image has changed
   (new coding agents, the terminal's programs, the agent's browser), and each
   user's Modal workspace builds the new image once, at its next session.
   The October image installed OpenCode and Codex. The new image installs
   those two and Pi, and nothing else unless you name it: Claude Code and
   Antigravity are each installed only when
   `ONCUE_SANDBOX_HARNESSES` names them in the shell you deploy from (see the
   [reference](reference.md#coding-agents)). An October deployment offered
   neither, so you need the setting only if you now add one of them
   to `ONCUE_RUNTIME_ALLOWLIST`; a session on an agent that is allowed and
   not installed is refused with a message that says so.
   If you have to keep the October controller for a while, see "Keeping an
   older controller for a while" below.
4. **The Worker.** Deploy it as above. It adds a second Durable Object class,
   `WorkspaceObject`, through the class migration `v2` in
   `apps/web/wrangler.jsonc`; the deploy applies it. A class migration is
   one-way: Cloudflare will not roll the Worker back to a version from before
   it, so roll forward instead.
5. **The GitHub App.** Add the permissions and events in step 6 of the
   [guide](README.md#6-create-the-github-app) if yours lacks them (Checks and
   Issues read-only; the Check run, Check suite, Pull request review, review
   comment, review thread, and Issue comment events). Each installation has to
   accept a new permission before CI results and review comments appear.
6. **What is on after the update without a setting.** Live previews
   (`ONCUE_PREVIEWS`), the terminal (`ONCUE_TERMINAL`), and saved repository
   environments (`ONCUE_ENVIRONMENT_SNAPSHOTS`); each takes `off`. Every
   session also gets a spending limit: it warns at $1 of estimated model
   spend and pauses at $2 until the person allows more, and each workspace
   can change both under Settings. Tell the people who use your deployment,
   because a long run that never paused in October now does.
7. **New optional settings.** Browser notifications (step 10 of the guide),
   outside tool connections (`ONCUE_CONNECTIONS`), and more coding agents
   (see the [reference](reference.md#coding-agents)). Each is off until you
   set it.

Stop any running sandbox from its session before you start, so no sandbox
from the old image talks to the new Worker; each session then resumes on a
sandbox from the new image at its next message. People keep their model keys,
their Modal connection, and their sessions. This path follows from the code
and the migrations' own tests; it has not been run against a real October
deployment.

## Stopping the controller's bill

The controller keeps one small container warm, which bills all the time. If
nobody is using the deployment, stop it from `services/sandbox-controller`:

```bash
uv run modal app stop oncue-sandbox-controller --yes
```

The app still loads and signs in, and every new or resumed session fails until
you deploy the controller again. Stop running sandboxes from their sessions
first; stopping the controller does not stop them.
[Record 20](../architecture/20-minimal-mvp-deployment.md#the-sandbox-controller)
has the steps to bring it back and to check that it is up.

## Who can sign in

Change `ONCUE_USER_ALLOWLIST` with `secret put`. Adding someone takes effect
within a minute.

Anyone can create an account in your Clerk application; the allowlist is what
lets them in. You can also restrict sign-ups in the Clerk dashboard.

To remove someone, change the secret the same way. Every Worker instance
reads the list again within a minute, and from then on the removal blocks
their next request. It does not close a session they already
have open in a browser, stop a sandbox that is running, or delete what they
stored. Their sandboxes run in their own Modal account, where they stop at
the idle limit.

## Stopping all new runs

There is no admin console. To stop new runs across the deployment:

```bash
ONCUE_ENV=hosted pnpm wrangler:hosted d1 execute DB --remote --command "UPDATE platform_control SET run_admission = 'stopped' WHERE id = 1"
```

Set it back to `'open'` to resume. This does not stop sandboxes that are
already running; each user stops their own from the session.

## Rotating secrets

- **Broker keyring.** Put a new entry with a new version number in front and
  keep the old entries: `2:<new key>,1:<old key>`. New values are sealed with
  the first entry, and existing ones still open with theirs. Removing an old
  entry makes everything sealed with it unreadable.
- **Controller token.** Update the Modal Secret, redeploy the controller so
  its container starts with the new value
  (`uv run modal deploy app.py::controller_app`), then set the Worker's
  `ONCUE_SANDBOX_CONTROLLER_TOKEN`. Between the last two steps new sandboxes
  fail to start.
- **GitHub App private key or client secret.** Generate a new one on the App's
  page, convert a new private key to PKCS#8, and set the secret again.
- **Clerk's signing key.** If Clerk rotates it, run
  `pnpm clerk:jwt-key --write` and deploy the Worker.

## When something does not work

| What you see | Likely cause |
|---|---|
| "Your account is not enabled on this OnCue." | Your Clerk user id is not in `ONCUE_USER_ALLOWLIST`, or the migrations have not been applied. Without the `platform_control` row nobody is let in. |
| Every request is treated as signed out | `clerkJwtKey` does not belong to the Clerk application whose publishable key was built in. Both come from `deployment.json`; run `pnpm clerk:jwt-key --write` and deploy. |
| Connecting GitHub fails immediately | One of the six GitHub values or the keyring is missing, or the private key was not converted to PKCS#8. |
| GitHub sends you back with "wasn't completed" | The App is missing "Request user authorization (OAuth) during installation", or its callback URL is not `<worker-origin>/api/github/callback`. |
| Pushes and pull requests never show up in a session | The webhook URL or secret is wrong, or the App is not subscribed to Push and Pull request. |
| "OnCue cannot read CI yet: the GitHub App has not been granted the Checks permission." | The App lacks Checks: read, or the installation has not accepted it. |
| Every new session fails to start after an update | The controller is older than the Worker. Deploy the controller, or set `ONCUE_PREVIEWS` to `off` (see "Updating"). |
| A coding agent reads "Not available yet" in Settings | `ONCUE_RUNTIME_ALLOWLIST` does not name it. |
| A session fails with "is allowed on this OnCue but is not installed in its sandbox image" | The controller was deployed without that agent in `ONCUE_SANDBOX_HARNESSES`. Set it in your shell and deploy the controller again. |
| Connecting Modal says the controller is unavailable | `ONCUE_SANDBOX_CONTROLLER_ORIGIN` or `_TOKEN` is missing on the Worker, or the keyring is. |
| Home says "This deployment has no working sandbox controller" | `ONCUE_SANDBOX_CONTROLLER_ORIGIN` or `_TOKEN` is missing on the Worker, or the origin is not `https`. |
| Home says "Add a model key in Settings before starting a session." | The workspace has no active model key. A hosted Worker never runs the scripted model; add a key under Model providers. |
| A sandbox never gets past "Starting" | The Modal Secret's `ONCUE_CONTROL_PLANE_ORIGIN` is not the Worker's `https` address (fix the Secret, then redeploy the controller), the bridge bundle was not built before the controller was deployed, or the image is still building in that user's Modal workspace. |
| Uploads and artifacts fail | The R2 bucket named in `deployment.json` does not exist. |

Worker logs are in the Cloudflare dashboard under the Worker's
**Observability** tab. Every line carries the environment and the release.

## Running it locally against real services

The [development guide](../development.md) describes the local modes.
`pnpm dev` needs no accounts. `pnpm dev:real` runs the local server against
your own Clerk application, GitHub App, and controller. It needs
`VITE_CLERK_PUBLISHABLE_KEY=<your key>` in `apps/web/.env.local`, and a file
you write yourself, `apps/web/.dev.vars.real`, holding the same names as the
Worker secrets in the [reference](reference.md) plus `CLERK_JWT_KEY` (which
`pnpm clerk:jwt-key` prints), one `NAME=value` per line. A value with many
lines, such as either PEM key, goes on one line in double quotes with `\n`
in place of each line break. Both files are gitignored.
