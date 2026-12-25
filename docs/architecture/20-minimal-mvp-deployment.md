# Minimal MVP Deployment

**Status:** Approved foundation

## Purpose

This record covers where OnCue runs, how a deployment is configured, and how a change reaches it. There are two environments, local development and a deployment's one hosted environment, and no release-management system beyond a guarded manual deploy.

## Decisions

- Developers work locally against test doubles or dedicated test resources. A deployment's users all reach its one hosted environment. There is no staging environment.
- The browser application and the control plane run on Cloudflare (Workers, Durable Objects, D1, R2). The browser application is built from `apps/web` with Vite and the Cloudflare Vite plugin (record 24).
- Sandboxes run on Modal, in each user's own Modal workspace (record 02). The sandbox controller is the only Modal application OnCue itself deploys.
- Production customer data, production application credentials, and production infrastructure access are not available in any environment.
- A deploy is a deliberate, manual act. Nothing deploys on a merge.

Why: a small group of users does not justify staging, promotion, or canary infrastructure, and a manual deploy behind automated guards is the smallest path that keeps a broken or mis-configured build off the internet. Revisit this when more than a small group depends on OnCue, when changes need testing against representative hosted data, or when deploy frequency makes staging or rollback worth building.

## Environments

### Local

The tracked `apps/web/wrangler.jsonc` is the local configuration and nothing else: `ONCUE_ENV` is the literal `local`, D1 has a placeholder id, R2 a local bucket, and `CLERK_JWT_KEY` is blank because `.dev.vars` supplies it. Test-double origins (`ONCUE_PROVIDER_DOUBLE_ORIGIN`, `ONCUE_GITHUB_API_ORIGIN`), the idle, ceiling, approval, and notification timers, and the live-test model guard (`ONCUE_MODEL_ALLOWLIST`) are honored only when `ONCUE_ENV` is `local`. [The development guide](../development.md) lists the local stacks and what each spends.

Every root script targets local resources unless its name ends in `:hosted`, and a `:hosted` script exits 1 with `refusing: ONCUE_ENV is not hosted` unless `ONCUE_ENV=hosted` is set. Hosted data is otherwise reached only by an explicit `ONCUE_ENV=hosted pnpm wrangler:hosted … --remote` command.

### Hosted

No tracked file names a deployment. Whoever deploys describes their own in the gitignored `apps/web/deployment.json` (copied from the tracked `apps/web/deployment.example.json`): the D1 database's name and id, the R2 bucket's name, and the Clerk application's publishable key and JWKS public key. Every value in it is public by construction, an unknown field is refused, and secrets never go there. `apps/web/scripts/hosted-config.mjs` joins that file with the tracked config into the gitignored `apps/web/wrangler.hosted.json`, which is the tracked config plus an `env.hosted` block. A deployment therefore never edits a tracked file, and pulling a new revision never conflicts with it.

The hosted environment is that generated `env.hosted` block, deployed as the Worker `oncue-web-hosted`: the static client (single-page-application fallback, with `/api/*` and `/ws/*` routed to the Worker first), the Worker and its Model Broker and GitHub routes, the `SessionObject` and `WorkspaceObject` Durable Object namespaces (class migrations `v1` and `v2`), the hosted D1 database and R2 bucket, a five-minute cron for the scheduled sweeps (`scheduled` in `apps/web/worker/index.ts`), and Workers Logs (record 18). Wrangler does not inherit `vars` or bindings into a named environment, so the generator restates them, copying the Durable Object bindings, their migrations, and the cron trigger from the tracked config so the two cannot drift (`apps/web/scripts/wrangler-config.test.mjs`).

Outside Cloudflare it depends on a Clerk application, a GitHub App whose callback and webhook URLs point at the hosted Worker (`/api/github/callback` and `/api/github/webhook`), and the sandbox controller in the operator's Modal workspace.

Every Worker log line carries `environment` and `release`; `GET /api/health` returns both.

## Configuration and secrets

| Value | Where it is set |
|---|---|
| `ONCUE_ENV`, `ONCUE_RELEASE` placeholder | written by `apps/web/scripts/hosted-config.mjs` |
| D1 database name and id, R2 bucket name, `CLERK_JWT_KEY` (a public key) | `apps/web/deployment.json` |
| `ONCUE_USER_ALLOWLIST`, `ONCUE_BROKER_KEYRING` (record 06), the six `ONCUE_GITHUB_*` App values, `ONCUE_SANDBOX_CONTROLLER_ORIGIN` and `_TOKEN`, `ONCUE_RUNTIME_ALLOWLIST` (unset allows OpenCode alone), `ONCUE_VAPID_PRIVATE_KEY` (Web Push; unset turns browser notifications off, record 17), `ONCUE_VAPID_SUBJECT` (optional) | `ONCUE_ENV=hosted pnpm wrangler:hosted secret put <NAME>` |
| `ONCUE_PREVIEWS` (live previews, record 09), `ONCUE_TERMINAL` (the sandbox terminal, record 02), `ONCUE_ENVIRONMENT_SNAPSHOTS` (repository snapshots, record 08): optional, each on unless it is exactly `off` | `ONCUE_ENV=hosted pnpm wrangler:hosted secret put <NAME>` |
| `ONCUE_CONNECTIONS` (outside tool connections, record 06): a comma-separated list of provider ids, today only `notion`; unset turns connections off. It holds no secret: Notion's grant is per person and sealed in D1, and OnCue has no client secret | `ONCUE_ENV=hosted pnpm wrangler:hosted secret put <NAME>` |
| `VITE_CLERK_PUBLISHABLE_KEY` (public; inlined at build time) | `clerkPublishableKey` in `apps/web/deployment.json`, which the deploy script passes to the build |
| `ONCUE_CONTROLLER_TOKEN`, equal to the Worker's `ONCUE_SANDBOX_CONTROLLER_TOKEN`, and `ONCUE_CONTROL_PLANE_ORIGIN`, the hosted Worker's https origin, which each sandbox's bridge dials | the Modal Secret `oncue-controller-token` in the operator's Modal workspace |
| `ONCUE_SANDBOX_HARNESSES` (optional): the proprietary harnesses the sandbox image installs, `claude`, `antigravity`, comma-separated, or `all`; unset installs OpenCode, Codex, and Pi alone (record 02, "Harnesses in the image"). The operator who names one answers for its terms (record 02, "Licences") | the shell that runs `modal deploy` and the image build, which bakes it into the deployed controller; not the Modal Secret |

`ONCUE_USER_ALLOWLIST` is deliberately absent from `vars`: a var of the same name would overwrite the secret on every deploy. `pnpm clerk:jwt-key --write` fetches `CLERK_JWT_KEY` from the Clerk application the publishable key names and saves it in the deployment file; it is run once at setup and again only if Clerk rotates its key. The client's publishable key and the Worker's verification key come from the same file, so they cannot name different Clerk applications. `pnpm --silent vapid:key` makes a VAPID key to pipe into `secret put`. The run-admission switch and sandbox caps live in the D1 `platform_control` row, not in configuration (record 22). User model keys, Modal token pairs, tool-connection grants, and development secrets are sealed in D1 under the broker keyring (records 06 and 08). No model key, Modal token, or secret from this table reaches a sandbox; a development secret does when its session is given it (record 08).

## Deploying

Three parts deploy separately: the D1 migrations, the sandbox controller, and the Worker. Run every step from one clean checkout of the commit being deployed.

### The order

1. **Migrations first**, before a Worker that needs them.
2. **The controller before the Worker** when the Worker asks the controller for something new. The controller refuses an unknown route or field (`Strict` in `services/sandbox-controller/models.py`), so against an older one a create fails. The Worker sends `notAfter` with every create and calls `/v1/prepareImage`, sends `preview` with every create unless `ONCUE_PREVIEWS` is `off`, and sends `networkPolicy` for a narrow network preset (record 09). All three fields are optional in the controller, so a newer controller still serves an older Worker.
3. **The Worker before the controller** when the bridge sends the session object something new. The bridge ships in the sandbox image the controller builds, and the object refuses an event type or a field its protocol does not know (`parseEvent` in `packages/protocol/src/events.ts`).

When a change does both, neither order is clean: deploy the two back to back and expect sessions started in between to fail.

### D1 migrations

Migrations live in `apps/web/migrations/` and are numbered in order. An applied one is never edited. Read what the hosted database holds, then apply what is missing:

```bash
ONCUE_ENV=hosted pnpm wrangler:hosted d1 execute DB --remote --command "SELECT name FROM d1_migrations ORDER BY name"
```

```bash
ONCUE_ENV=hosted pnpm wrangler:hosted d1 migrations apply DB --remote
```

Trust that table over any document about what is applied.

`pnpm wrangler:hosted` (`scripts/wrangler-hosted.mjs`) regenerates the hosted config and runs the given Wrangler command with `--env hosted --config apps/web/wrangler.hosted.json`; it refuses `deploy`, and refuses a caller's own `--env` or `--config`. A bare `wrangler --env hosted` finds no such environment, because it exists only in the generated config.

### The sandbox controller

Run from `services/sandbox-controller`, under the Modal profile that owns the controller (`uv run modal profile current`). The steps are the same for a running controller and for one that was stopped. Modal bills from the moment the warm container starts.

1. Build the bridge bundle: `pnpm check` does it, or `pnpm --filter @oncue/bridge build` when the check has already passed on this commit. The controller's image copies `services/bridge/dist/bridge.mjs`; a controller deployed without it starts cleanly and can create no sandbox.
2. Confirm that `uv run modal secret list` shows `oncue-controller-token`.
3. Choose the harnesses the image installs. Every harness the Worker's `ONCUE_RUNTIME_ALLOWLIST` names beyond OpenCode, Codex, and Pi must be named here, or its sessions fail at start with a message naming this setting. Export it in the shell that runs the next two steps; leave it unset for the open-source three alone:

   ```bash
   export ONCUE_SANDBOX_HARNESSES=claude
   ```

4. Deploy. The `::controller_app` suffix is required. The deploy reads `ONCUE_SANDBOX_HARNESSES` from this shell and sets it in the controller's environment, and fails on a name it does not know.

   ```bash
   uv run modal deploy app.py::controller_app
   ```

5. Build the sandbox image in the operator's own workspace, so the operator's first session does not wait for it. It reads the same variable; with another value it builds an image the controller will not use.

   ```bash
   uv run --frozen python scripts/build_sandbox_image.py
   ```

6. Check that it is up. There is no health route; an unauthenticated create is the probe. `401` means it is up, `404` means it is stopped.

   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" -X POST <controller-origin>/v1/create
   ```

The app keeps its name, so it answers at the same address and the Worker's `ONCUE_SANDBOX_CONTROLLER_ORIGIN` needs no change. A deploy has once printed a different address while the old one still answered: probe the old address, and set the Worker's secret to the new one only if the old one answers `404`.

The deploy publishes the controller's ASGI app with one warm container (`min_containers=1` in `app.py`). The controller holds no Modal credential of its own: each request carries the calling workspace's Modal token pair, which the Worker opens from its sealed copy, and the sandbox is created in that workspace. Users' workspaces need no pre-build: the Worker asks the controller to prepare each one, and provisioning waits for it (record 02, "Images and startup").

A deploy whose sandbox image differs from the last one test C ran on requires a run on a sandbox from the new image (record 23), which also covers every bridge change since. When it fails, go back to the last image that passed. Start one hosted session to confirm the whole path, and run the probe on its sandbox.

### The hosted Worker

`ONCUE_ENV=hosted pnpm deploy:hosted` runs `scripts/deploy-hosted.mjs`. Cloudflare access comes from `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` or from `wrangler login`. The script:

1. Refuses unless `ONCUE_ENV=hosted` is set and `apps/web/deployment.json` is complete, naming every problem with the file at once, and writes `apps/web/wrangler.hosted.json`.
2. Runs `pnpm check` (record 23).
3. Builds with `CLOUDFLARE_ENV=hosted` and `ONCUE_WRANGLER_CONFIG` naming the generated config, which `apps/web/vite.config.ts` hands to the Cloudflare Vite plugin; the plugin selects the environment at build time and emits a config flattened to it.
4. Refuses if the built `apps/web/dist/oncue_web/wrangler.json` does not say `ONCUE_ENV=hosted` or binds any database other than the deployment file's. A hosted Worker that believed it was local would honor the test-double overrides, and a stale build from another deployment file would bind someone else's data.
5. Runs the three bundle guards `pnpm build` ends in: no dev inspector route, no dev harness, no secret or `.dev.vars` in the served files.
6. Runs `wrangler deploy` with `ONCUE_RELEASE` set to the short commit hash.

It does not run `pnpm test:e2e` or `pnpm test:perf`, apply migrations, or deploy the controller. Afterwards `/api/health` must report `env` as `hosted` and the new release.

A Durable Object class migration in `wrangler.jsonc` (`v2` made `WorkspaceObject`) is applied by that deploy, and it is one-way: Cloudflare refuses to roll back to a version from before a class change ([rollbacks](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/), read 2026-12-03). Undo such a release by deploying a new commit that keeps the migrations and the class. Not tried on the hosted Worker.

### Stopping the controller

Stop running session sandboxes from the app first; stopping the controller does not stop them.

```bash
uv run modal app stop oncue-sandbox-controller --yes
```

`uv run modal container list` should then show no controller container, and the probe above should answer `404`. While it is stopped the hosted app still loads and signs in, but it cannot start or resume a session: every create fails at the controller. The controller's container stops billing. Stopping changes nothing else: the Modal Secret, the Worker and its secrets, the D1 database, and the R2 bucket stay as they are.

## GitHub Actions

`.github/workflows/check.yml` defines two jobs that run side by side on a push to `main` and on a pull request: `check` runs `pnpm check --keep-going`, and `e2e` builds the bridge bundle and runs `pnpm test:e2e --keep-going`, so one run shows every failure. Both run in the Playwright image with `--init`, so orphaned processes are reaped as under a real init; `check` is bounded at 60 minutes and `e2e` at 75. It has no deploy job and reads no secret, so it never deploys.

## Request path

```text
Browser or phone
  -> Cloudflare Worker (static assets, API, WebSockets)
       -> Session Durable Object
       -> D1 and R2
       -> GitHub App
       -> Model Broker -> the user's model provider
       -> Sandbox controller on Modal -> sandbox in the user's Modal workspace
```

The client signs in with Clerk directly; the Worker verifies Clerk session tokens locally against `CLERK_JWT_KEY` without calling Clerk. The sandbox's bridge dials back to the Worker over a WebSocket (record 04). The one sandbox port reachable from outside is the live preview's tunnel, whose relay authenticates every request (record 09).

## Failure behavior

- **A mis-configured build:** `deploy:hosted` refuses before `wrangler deploy`.
- **A missing binding or secret:** the affected operation fails rather than falling back. With no allowlist nobody signs in; with no controller configured, starting a session answers `503 controller_unconfigured`; with no R2 binding the artifact routes answer `503 artifact_storage_unavailable`; a controller with no token refuses every request (`check_controller_token` in `services/sandbox-controller/app.py`).
- **A controller image without the bridge bundle:** every create fails with `image_preparation`. `pnpm check` builds the bundle so a deploy that follows it has one.

Not built: one command for all three parts, and a hosted smoke suite (`../roadmap.md`, "Deploying and proving a hosted environment").
