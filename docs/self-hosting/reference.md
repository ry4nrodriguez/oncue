# Settings reference

Every value a deployment has, and where it lives. The
[deployment guide](README.md) sets each of them in order.

## `apps/web/deployment.json`

Gitignored, public values only. An unknown field is refused, so a secret
cannot be left here by mistake. Copy it from `apps/web/deployment.example.json`.

| Field | Meaning |
|---|---|
| `d1DatabaseName` | The D1 database's name. |
| `d1DatabaseId` | The id `wrangler d1 create` printed. |
| `r2BucketName` | The R2 bucket for artifacts and attachments. |
| `clerkPublishableKey` | Your Clerk application's publishable key. It is built into the browser bundle. |
| `clerkJwtKey` | The public key the Worker verifies Clerk sessions with. `pnpm clerk:jwt-key --write` fills it in. |

`pnpm deploy:hosted` and `pnpm wrangler:hosted` join this file with the
tracked `apps/web/wrangler.jsonc` into the gitignored
`apps/web/wrangler.hosted.json`. The Worker is always named
`oncue-web-hosted`.

## Worker secrets

Set with `ONCUE_ENV=hosted pnpm wrangler:hosted secret put <NAME>`.

| Name | Required | What it is | If it is missing |
|---|---|---|---|
| `ONCUE_USER_ALLOWLIST` | yes | The Clerk user ids allowed in, separated by commas or new lines. | Nobody can sign in. |
| `ONCUE_BROKER_KEYRING` | yes | `<version>:<32 random bytes, base64url>`, newest first, comma-separated. Seals stored credentials and signs broker tokens. | Model keys, GitHub, and Modal are unavailable. |
| `ONCUE_SANDBOX_CONTROLLER_ORIGIN` | yes | The controller's `https://….modal.run` address, no path. | Every new session is refused with `controller_unconfigured`, and Home says the deployment has no working sandbox controller. A non-`https` origin counts as missing. |
| `ONCUE_SANDBOX_CONTROLLER_TOKEN` | yes | The token shared with the controller. It grants no Modal authority. | The same. |
| `ONCUE_GITHUB_APP_ID` | yes | The GitHub App's id. | GitHub cannot be connected. |
| `ONCUE_GITHUB_APP_SLUG` | yes | The App's slug, from its public address. | The same. |
| `ONCUE_GITHUB_APP_PRIVATE_KEY` | yes | The App's private key as PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`). | The same. An unconverted key is reported as malformed. |
| `ONCUE_GITHUB_CLIENT_ID` | yes | The App's OAuth client id. | The same. |
| `ONCUE_GITHUB_CLIENT_SECRET` | yes | The App's OAuth client secret. | The same. |
| `ONCUE_GITHUB_WEBHOOK_SECRET` | yes | Verifies each webhook's signature. | Webhooks are refused. |
| `ONCUE_RUNTIME_ALLOWLIST` | no | The coding agents users may choose, comma-separated, from `opencode`, `codex`, `pi`, `claude`, and `antigravity`. An agent the sandbox image does not install is refused when a session starts; see [Coding agents](#coding-agents). | OpenCode alone. |
| `ONCUE_VAPID_PRIVATE_KEY` | no | The Web Push signing key, from `pnpm --silent vapid:key`. | Browser push is off; the tab badge and the webhook still work. |
| `ONCUE_VAPID_SUBJECT` | no | A contact, `mailto:` or `https:`, that push services see. | The subscribing browser's own https origin is used. |
| `ONCUE_PREVIEWS` | no | `off` turns live previews off. Needed while the controller is from before 2026-11-21. | Previews are on. |
| `ONCUE_TERMINAL` | no | `off` refuses every terminal. | Terminals are on. |
| `ONCUE_ENVIRONMENT_SNAPSHOTS` | no | `off` stops saving and restoring repository environments. | Snapshots are on. |
| `ONCUE_CONNECTIONS` | no | The outside tool providers people may connect, comma-separated. Only `notion` exists. It holds no secret. | Connections are off: Settings lists none. |

The Worker also gets three plain values the deploy writes for you: `ONCUE_ENV`
(`hosted`), `ONCUE_RELEASE` (the commit), and `CLERK_JWT_KEY` (from the
deployment file).

Settings named `ONCUE_PROVIDER_DOUBLE_ORIGIN`, `ONCUE_GITHUB_API_ORIGIN`,
`ONCUE_MODEL_ALLOWLIST`, `ONCUE_IDLE_ALARM_SECONDS`, `ONCUE_CEILING_SECONDS`,
`ONCUE_APPROVAL_HOLD_SECONDS`, `ONCUE_NOTION_DOUBLE_ORIGIN`, and
`ONCUE_NOTIFY_SETTLE_SECONDS` exist for local development. A hosted Worker
ignores them.

## `apps/mobile/deployment.json`

Only for the phone app. Gitignored, public values only. Copy it from
`apps/mobile/deployment.example.json`.

| Field | Meaning |
|---|---|
| `controlPlaneOrigin` | The Worker's `https` address, with no path. |
| `clerkPublishableKey` | The same key as the web application's. |
| `bundleIdentifier` | Your own identifier for an installed build. |
| `appleTeamId` | The Apple team that signs an installed build. |

All four must be present; Expo Go does not use the last two.

## The controller's Modal Secret

One Modal Secret, named `oncue-controller-token`, in the Modal workspace that
runs the controller.

| Key | Value |
|---|---|
| `ONCUE_CONTROLLER_TOKEN` | The same token as the Worker's `ONCUE_SANDBOX_CONTROLLER_TOKEN`. Without it the controller refuses every request. |
| `ONCUE_CONTROL_PLANE_ORIGIN` | The Worker's `https` address. Each sandbox's bridge dials it. |

The controller also reads `ONCUE_SANDBOX_HARNESSES` from the shell that runs
`modal deploy`, not from this Secret; see [Coding agents](#coding-agents).

## The GitHub App

| Setting | Value |
|---|---|
| Callback URL | `<worker-origin>/api/github/callback` |
| Webhook URL | `<worker-origin>/api/github/webhook` |
| Request user authorization (OAuth) during installation | On |
| Expire user authorization tokens | On |
| Repository permissions | Contents: read and write. Pull requests: read and write. Checks, Issues, and Metadata: read-only. Actions: read-only is optional. |
| Events | Push, Pull request, Check run, Check suite, Pull request review, Pull request review comment, Pull request review thread, Issue comment |

## Coding agents

Two settings decide which agents a deployment offers. The controller's
`ONCUE_SANDBOX_HARNESSES`, read from the shell you run `modal deploy` in, says
which proprietary agents the sandbox image installs: `claude` and
`antigravity`, comma-separated, or `all`. Unset, the image installs OpenCode,
Codex, and Pi only. The Worker's `ONCUE_RUNTIME_ALLOWLIST` says which installed
agents people may choose; unset, OpenCode alone. A session that asks for an
agent the allowlist names but the image lacks is refused with a message that
names the setting to change.

OnCue installs each agent from its vendor's published release, checked by
checksum, and never modifies it. The agent stays under its vendor's licence or
terms, and whoever installs and offers it is responsible for meeting them.

| Agent | Id | Licence or terms | Works with | Installed | Tried live |
|---|---|---|---|---|---|
| [OpenCode](https://opencode.ai) | `opencode` | MIT | Anthropic, OpenAI, Google, xAI, Meta | Always | Yes, with Anthropic and OpenAI |
| [Codex CLI](https://github.com/openai/codex) | `codex` | Apache-2.0 | OpenAI | Always | Yes |
| [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) | `pi` | MIT | Anthropic, OpenAI, Google, xAI, Meta | Always | Yes, with Anthropic and OpenAI |
| Claude Code | `claude` | Proprietary; Anthropic's Commercial Terms of Service | Anthropic | When named | Yes |
| Antigravity | `antigravity` | Proprietary; the Google Terms of Service and the Google Antigravity Additional Terms of Service | Google | When named | Starts in a sandbox; has not run a task with a real model |

**Claude Code.** OnCue supports Claude Code only with API keys: each person's
own Anthropic key, used through the Model Broker. It does not support signing
in with a Claude subscription or any other login. Before you install it, read
Anthropic's [legal and compliance page for Claude
Code](https://code.claude.com/docs/en/legal-and-compliance), which sets the
conditions for running it in a product's sandboxes. Two of them have not been
confirmed for OnCue's design: that reaching the model through OnCue's broker
counts as each person's own API-key access, and that the settings OnCue pins
when it starts Claude Code are ones a product may pin. Whether a given
deployment meets the conditions is for its operator to decide.

**Antigravity.** Read [Antigravity's terms](https://antigravity.google/terms)
before you install it. As read on 2026-12-15, the Additional Terms allow
running the unmodified program through its supported interfaces, and forbid
modifying or bypassing its runtime, using its entitlements or sign-in tokens
outside it, turning it into a plain model proxy, and sharing, pooling, or
reselling entitlements. OnCue starts the unmodified program over its agent
protocol with each person's own Google API key, through the broker. Whether
that meets the terms has not been confirmed and is the operator's to judge.

The vendors' programs are downloaded as published and never modified.

Google, xAI, and Meta keys have not yet been tried against the real providers
with any agent.

## Models

The models users can choose are a fixed list, one file per provider in
`packages/models/src/data/`, which the Worker reads through
`apps/web/worker/broker/providers/catalog.ts`. A session starts on
the model chosen on Home, and a later message can name another.
