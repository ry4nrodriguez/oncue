# Development guide

Commands, local stacks, and local configuration. The rules for changing this repository are in [AGENTS.md](../AGENTS.md), the testing rules in [record 23](architecture/23-comprehensive-automated-testing.md), and the hosted deployment in [record 20](architecture/20-minimal-mvp-deployment.md).

## What you need

- Node 24 (`.node-version`) and pnpm 10 through corepack (`packageManager` in `package.json`).
- [uv](https://docs.astral.sh/uv/) on PATH, for the sandbox controller and its tests. `pnpm check` fails without it.
- OpenCode at `~/.opencode/bin/opencode`, or wherever `ONCUE_OPENCODE_BIN` points. A stack with the controller double runs it; `pnpm dev` prints the install command, with the version the repository pins, when it finds none.
- Playwright's browser, once: `pnpm --filter @oncue/web exec playwright install chromium`.
- `cloudflared` on PATH for `pnpm controller`, unless you give it an origin (below).
- For the phone app, a Mac with Xcode and an iOS Simulator, or an iPhone with Expo Go.

Run every command from the repository root. `pnpm install` installs the whole workspace.

## Repository layout

- `apps/web/`: browser application, Worker control plane, D1 migrations (`migrations/`), and the Playwright suite (`e2e/`).
- `apps/mobile/`: the phone client ([record 25](architecture/25-phone-client.md)), an Expo app that runs in Expo Go.
- `packages/protocol/`: the wire protocol shared by the bridge, the session object, the browser, and the phone client, with its generated fixtures.
- `packages/client/`: the client logic the browser and the phone client share (event store, frame parser, response parsers, timeline fold, and the session and command hooks under `/react`). It names no browser, Node, or React Native global; each app passes in what its platform provides (`src/ports.ts`).
- `packages/models/`: every model OnCue offers, with its limits, counting rule, and dated, tiered prices, and the functions that count and price one call (record 06, "Cost"). The Worker imports it, and the bridge's relay imports its reader of a provider's usage counters; the apps read prices from the API.
- `services/bridge/`: the in-sandbox bridge, root supervisor, harness adapters, and Model Broker relay, bundled into the sandbox image.
- `services/sandbox-controller/`: the Python Modal application that manages sandbox lifecycle and builds the sandbox image. `scripts/test_c_probe.py` runs the bridge-isolation test against a live sandbox. `scripts/build_sandbox_image.py` builds the image in the workspace of the Modal profile it runs under; each user's workspace is prepared by the controller's `prepareImage` ([record 02](architecture/02-remote-execution.md)).
- `scripts/`: the root command scripts.

## Port slots

Several checkouts can run a local stack side by side, each on its own slot: `ONCUE_PORT_SLOT=N`, a whole number from 0 to 19. The default is 0, and any other value stops the command with a plain error. `scripts/dev-ports.mjs` holds the formula.

| What | Port | Slot 0 |
|---|---|---|
| App (Vite and the Worker) | `5173 + 100·N` | 5173 |
| Notion double (outside tool connections) | `5196 + 100·N` | 5196 |
| Sandbox controller (the double or `pnpm controller`) | `5197 + 100·N` | 5197 |
| GitHub double | `5198 + 100·N` | 5198 |
| Model provider double | `5199 + 100·N` | 5199 |
| Worker inspector | `9229 + N` | 9229 |

Give every command for one stack the same slot:

```bash
ONCUE_PORT_SLOT=3 pnpm dev
```

```bash
ONCUE_PORT_SLOT=3 node apps/web/e2e/setup-local-auth.mjs
```

```bash
ONCUE_PORT_SLOT=3 pnpm test:e2e
```

Stop only your own slot's ports. Do not use slot 15: its controller port, 6697, is one Node's `fetch` refuses.

## Local stacks

Every `pnpm dev*` command composes `apps/web/.dev.vars`, applies the local D1 migrations, and starts the dev server. Every one but `dev:real` also builds the bridge bundle. The server prints the address to open; `/dev/sign-in` signs in with no password, and exists only under the dev server.

No stack but `dev:real` needs a Clerk application. No Clerk key is tracked, and with none configured the dev server stands in for Clerk's browser SDK (`apps/web/vite-plugins/clerk-stand-in.ts`, `apps/web/src/dev/clerk-stand-in.tsx`): `/dev/sign-in` mints the session cookie, the Worker verifies it as it verifies Clerk's, and "Sign out" goes to `/dev/sign-out`. Put your own `VITE_CLERK_PUBLISHABLE_KEY` in the gitignored `apps/web/.env.local` and the real SDK is used instead.

| Command | GitHub | Model provider | Sandboxes | Cost |
|---|---|---|---|---|
| `pnpm dev` | double | double | controller double, in a local process | none |
| `pnpm dev:fresh` | double | double | controller double | none |
| `pnpm dev:github` | the real App, one repository | double | controller double | none, but every clone, push, and pull request is real |
| `pnpm dev:modal` | double | double | real Modal, with `pnpm controller` | Modal |
| `pnpm dev:real` | real | real | the controller `.dev.vars.real` names | Modal and model |
| `pnpm dev:live` | real | real | real Modal, with `pnpm controller` | Modal and model |

- **`pnpm dev`** seeds a workspace with everything connected. The doubles stand in for GitHub, the model provider, the sandbox controller, and Notion (record 06, "Tool connections": Settings, Connections signs in through its consent page); sessions run the real bridge bundle and a real OpenCode in a local process, as your own user. An idle sandbox checkpoints and stops after 45 seconds, here and on `dev:fresh`, `dev:github`, and `dev:modal`, and the next message resumes it.
- **`pnpm dev:fresh`** signs in as a new subject that has no rows, for walking the three setup steps. The GitHub double serves the App's install page.
- **`pnpm dev:github`** needs `ONCUE_GITHUB_REPO=<owner>/<name>` and the six `ONCUE_GITHUB_*` App values in `.dev.vars.real`. It seeds the real App's installation and that one repository beside the double's rows. Name a test repository only.
- **`pnpm dev:modal`** seeds your real Modal token pair from `~/.modal.toml`. Run `pnpm controller` beside it. The model is the double.
- **`pnpm dev:real`** starts only the dev server: real Clerk sign-in, real GitHub, and whatever controller `.dev.vars.real` names. It refuses to start without a publishable key in `apps/web/.env.local`. `pnpm dev:real --local-controller` points it at the controller on this slot's port instead. You sign in and complete setup yourself.
- **`pnpm dev:live`** uses `.dev.vars.real` with the local controller and no doubles, and signs in through `/dev/sign-in` instead of Clerk. It seeds your Modal pair from `~/.modal.toml` and an Anthropic key from a macOS keychain item, `ONCUE_LIVE_MODEL_KEY_SERVICE` (default `oncue-recording-anthropic-key`). Start it before `pnpm controller`, which reads the controller token from the `.dev.vars` it writes. An idle sandbox stops after the object's default 5 minutes.

`ONCUE_IDLE_ALARM_SECONDS` in the environment replaces the idle stop on every stack but `dev:real`. The Worker honors it, `ONCUE_CEILING_SECONDS`, and `ONCUE_APPROVAL_HOLD_SECONDS` (how long a run waiting on an approval card keeps its sandbox before it parks) only when `ONCUE_ENV` is `local`.

`pnpm dev:live` limits which models a session may start on (`ONCUE_MODEL_ALLOWLIST`, from `liveModels` in `scripts/dev-runtimes.mjs`). Unset, that is `claude-sonnet-5` alone, a guard on cost. `ONCUE_LIVE_MODELS`, set to `all` or to a comma-separated list of catalog ids, widens it for one run. `ONCUE_LIVE_OPENAI_KEY_SERVICE=<keychain item>` seeds an OpenAI key as a second connection and adds `gpt-6-luna` for that run only, for a sitting whose use of an OpenAI model was authorized. The list names models and cannot hold a run to low effort, so whoever starts the session chooses the effort.

### Harnesses

Which harnesses a local stack offers is decided in `scripts/dev-runtimes.mjs`:

- `pnpm dev`, `dev:fresh`, and `dev:github` run each harness from this machine, so they offer OpenCode and each other harness whose binary is named: `ONCUE_DEV_CODEX_BIN`, `ONCUE_DEV_PI_BIN`, `ONCUE_DEV_CLAUDE_BIN`, or `ONCUE_DEV_ANTIGRAVITY_BIN`, at the version `RUNTIME_CATALOG` in `packages/protocol/src/runtimes.ts` pins.
- `pnpm dev:modal`, `dev:live`, and `dev:real --local-controller` run sessions in sandboxes from the image, so they offer the harnesses it installs: OpenCode, Codex, and Pi, and each proprietary one `ONCUE_SANDBOX_HARNESSES` names (`claude`, `antigravity`, comma-separated, or `all` for all five). `pnpm controller` builds the image from the same variable, so give both commands the same value; an unknown name stops either one. A session whose harness the image lacks fails at start with a message that names the variable (record 02, "Harnesses in the image"). `dev:real` alone offers what `.dev.vars.real` says.

`ONCUE_RUNTIME_ALLOWLIST` in the environment replaces either list for that run, and one written in `.dev.vars.real` replaces it for `dev:live` and `dev:real --local-controller`. None of this reaches a deployment, whose allowlist is its operator's.

`dev:live` and `dev:real --local-controller` also offer Notion (`ONCUE_CONNECTIONS=notion`) unless the environment or `.dev.vars.real` names another list; a blank value turns connections off. Notion accepts a plain-http callback only on `localhost` or `127.0.0.1`, so connect it from `http://localhost:<app port>` or from the controller's https tunnel, not from an `oncueN.localhost` name. A deployment's setting is in record 20.

The agent's browser is offered the same way: on the stacks that run harnesses from this machine when `ONCUE_DEV_CHROMIUM_BIN` names a `chrome-headless-shell`, which then runs as your own user. `pnpm test:e2e` names the one Playwright installed for its own runs (`apps/web/e2e/dev-chromium.ts`). In a sandbox the image's pinned shell decides (record 02, "The browser").

### The sandbox controller

`pnpm controller` serves the real Python controller with uvicorn on the slot's controller port, with the controller token from `apps/web/.dev.vars`. It builds the sandbox image before it serves. It spends real Modal credit, which needs the authorization of whoever pays for it.

A sandbox's bridge dials `ONCUE_CONTROL_PLANE_ORIGIN`, an https origin the sandbox can reach. If it is unset, the script opens a `cloudflared` quick tunnel to the slot's dev server. `pnpm controller --dry-run` prints the port and the tunnel target and exits.

After a bridge change, run `pnpm --filter @oncue/bridge build` and restart the controller. The image is what sandboxes run, and the script copies the bundle without building it.

### Real GitHub on a local stack

The real App's install flow returns to the callback URL registered in the App's settings. It finishes only when that URL reaches this stack: slot 0's `localhost:5173`, or the tunnel `pnpm controller` opened. To leave the App alone, write the rows instead, after the stack is up:

```bash
ONCUE_PORT_SLOT=N pnpm --filter @oncue/web exec tsx scripts/seed-local.ts --real-github-repo <owner>/<name>
```

`--real-github-account <owner>` writes a row for every repository the App's installation on that account can reach; which those are is chosen in the installation's settings on GitHub. The rows work for about eight hours; run the command again after that (`apps/web/scripts/real-github-seed.ts`). Pass `--subject <clerk subject>` on a `dev:real` stack.

### The phone app

Start the stack, then Metro, and press `i` for the iOS Simulator in Expo Go. The app signs in through the stand-in.

```bash
ONCUE_PORT_SLOT=N pnpm --filter @oncue/mobile start --port <metro port>
```

- To cut its network for real, run `ONCUE_PORT_SLOT=N pnpm --filter @oncue/mobile proxy serve`, which forwards the app port + 1 to the app port, and start Metro with `ONCUE_MOBILE_ORIGIN=http://localhost:<app port + 1>` as well. Then `proxy pause`, `proxy pause --silent`, and `proxy resume` with the same slot.
- `ONCUE_DEV_LAN=1` makes the dev server listen on every interface, so a real phone on the same Wi-Fi can reach it. Anyone on that network can then reach `/dev/sign-in` too.
- Expo's telemetry is off in every script, and no Expo account is used.

A deployment's values go in the gitignored `apps/mobile/deployment.json` (template `apps/mobile/deployment.example.json`); tracked files target the local stack.

## Checks and tests

- `pnpm check` runs Biome, the typechecker, every package's tests, the phone app's bundle check (an iOS and Android export with exactly one React, no simulator needed), the bridge bundle build, the controller's pytest suite, the actor-boundary checker, the record checker, and the fixture checker, in that order, stopping at the first failure (`scripts/check.mjs`). `pnpm check --keep-going` runs every step and every package's tests past a failure and names each failed step at the end; CI runs it that way. The bridge build comes before the controller because the controller's image copies `services/bridge/dist/bridge.mjs`.
- `pnpm test` runs every package's suite, one package at a time: the bridge's tests against real Git time out when the Worker's suite runs beside them.
- `pnpm test:e2e` runs the Playwright suite at two workers by default (`--workers=N` changes it). Run `node apps/web/e2e/setup-local-auth.mjs` first, with the same slot, so `.dev.vars` is the test composition. With no Clerk key configured the suite runs against the stand-in, the two tests that hold Clerk's own script are skipped, and Clerk's form is not checked; with your own key in `apps/web/.env.local` all of it runs. Every project but `chromium` shares the doubles, so after `chromium` they run one at a time, in a chain. The first, `walkthrough`, walks setup, a task, checks, review, a push, a draft pull request, an idle stop, and a resume against the doubles and a real OpenCode. `pnpm test:e2e --project=<name> --no-deps` runs one project; name one at a time. `pnpm test:e2e --keep-going` runs `chromium` and then every other project at one worker without the chain, so a failure skips nothing; CI runs it that way. `pnpm test:e2e` uses the `services/bridge/dist/bridge.mjs` already there and builds one only when there is none, so after a bridge change run `pnpm --filter @oncue/bridge build` first.
- Some bridge tests run a real harness and are skipped unless its binary is named: `ONCUE_TEST_OPENCODE_BIN`, `ONCUE_TEST_CODEX_BIN`, `ONCUE_TEST_CLAUDE_BIN`, and `ONCUE_TEST_PI_BIN` (Pi's also needs `pnpm --filter @oncue/bridge build` first, for its extension). Use the versions `RUNTIME_CATALOG` pins. Start them with a clean environment (`env -i PATH=... HOME=...`): a harness that finds a credential in the environment it inherits may use it.
- `pnpm test:perf` runs the perf test alone on one worker. It measures paint time and cannot share workers.
- `pnpm build` builds the client and Worker bundles, then fails if the bundle holds the dev inspector, a dev harness, or anything shaped like a secret.
- `pnpm format` formats with Biome, `pnpm lint` lints, and `pnpm typecheck` typechecks every package.
- `pnpm check-records` fails when the state machines or event list in `packages/protocol` disagree with records 01, 04, 11, and 12. `pnpm check-fixtures` parses every protocol fixture through the real schemas.
- `pnpm bench` measures protocol parse throughput, and `pnpm --filter @oncue/bridge bench` the bridge's normalizer, each against its floor in record 23.
- `pnpm db:migrate:local` applies D1 migrations to the local database.

## Commands for a deployment

Every root script targets local resources unless its name ends in `:hosted`.

- `ONCUE_ENV=hosted pnpm deploy:hosted` deploys the hosted Worker (record 20).
- `pnpm wrangler:hosted <command>` runs a Wrangler command against the hosted deployment, for migrations, secrets, and reads (record 20).
- `pnpm clerk:jwt-key` prints the PEM for `CLERK_JWT_KEY` from Clerk's public JWKS, for `.dev.vars.real`; `pnpm clerk:jwt-key --write` saves it into `apps/web/deployment.json`. Run it when a deployment is first set up and again only if Clerk rotates that key.
- `pnpm --silent vapid:key` writes a new Web Push (VAPID) private key to standard output, for `ONCUE_ENV=hosted pnpm wrangler:hosted secret put ONCUE_VAPID_PRIVATE_KEY` ([record 17](architecture/17-notifications.md)). It refuses to print to a terminal. Local stacks and the tests make their own throwaway key.

## Local configuration

Three gitignored files under `apps/web/`, plus `.env.local` if you use your own Clerk application ("Local stacks"):

- `.dev.vars.real` holds your real values: Clerk public key, allowlist, GitHub App, controller. No script writes to it.
- `.dev.vars.lane` holds the test fixtures that `apps/web/e2e/setup-local-auth.mjs` generates. It reuses the secrets it finds, so saved rows stay readable.
- `.dev.vars` is generated from one of those two by `scripts/dev-vars.mjs`, on every `pnpm dev*` run and by the setup script. Never edit it by hand; the next run overwrites it.

## Traps

- **`.dev.vars` reaches tests and types.** Miniflare and `wrangler types` both read it. A test that forgets a setting can pick up a real credential, so `apps/web/vitest.config.ts` blanks every `ONCUE_GITHUB_*` and `ONCUE_SANDBOX_CONTROLLER_*` binding. The generated `Env` type on a developer machine can also hide a type error a clean machine would report.
- **A running dev server belongs to one checkout.** An end-to-end run reuses the server on its slot's app port, and refuses to start when that server was started from another checkout (`apps/web/e2e/same-checkout.ts`). The dev server refuses a `.dev.vars` composed for another slot.
- **The doubles are reused too.** Tests attach to the doubles a running stack started, so a change to a double takes effect only after the stack restarts.
- **Tests reach the local D1 through the dev server's binding** (`apps/web/e2e/local-d1.ts`), not through `wrangler`, which can reset a live request.
- **Node 24.7.0 on macOS can crash at exit** when `NODE_USE_SYSTEM_CA` is set. Run checks with `env -u NODE_USE_SYSTEM_CA`.
- **Timing tests fail on a busy machine** and pass alone.
