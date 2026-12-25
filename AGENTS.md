# OnCue Repository Guide

OnCue is a cloud-first background agent platform. The MVP runs software-development work in remote sandboxes and is designed to support other kinds of work later.
Keep this file short and current: it holds what every task needs. Design belongs in `docs/architecture/`.

## Before you change anything

- Read `docs/architecture/README.md` and record 00 before a structural decision, and the record and code of any component you change. The records are the authority on what is built and the limits code must keep; where one and the code disagree, fix the wrong one in the same change. The design changes through a recorded decision.
- Read record 01, "Read cost", before touching the session Durable Object's hot paths or its exchange with the bridge. Every per-frame or per-rearm read needs an index and a bound, and every loop with the bridge is bounded on the object's side.
- Read the record's reasons before reversing a decision. Open an issue for a new finding rather than widening an unrelated change.
- Do not silently change an approved foundation. Explain the trade-off and update the affected record in the same change, after the maintainer approves.
- Do not add billing, shared workspaces, production-data access, a second source-control provider, a general admin console, or a vector database as part of another change.
- Prefer the smallest design that preserves the documented security and recovery boundaries. Make small, reviewable changes, and state important assumptions when evidence is incomplete.

## Approved MVP foundations

- Coding is the first work profile. A browser application and a phone client share one control plane, with cloud-first remote execution.
- `apps/web` uses React, TypeScript, Vite, Tailwind CSS, shadcn/ui, Base UI, and component source from Vercel AI Elements. OnCue does not import the Vercel AI SDK.
- Cloudflare Workers, Durable Objects, D1, and R2 are the control and data plane. Modal provides sandboxes.
- The coding runtime sits behind a harness adapter in the bridge. OpenCode alone is on unless `ONCUE_RUNTIME_ALLOWLIST` says otherwise.
- Clerk authenticates; an operator-managed allowlist admits. Each user has one private workspace.
- A GitHub App, and one task branch per session.
- Users bring their own model API keys (Anthropic, OpenAI, Google, xAI, Meta) and Modal account. The control plane holds them sealed; permanent provider credentials stay outside sandboxes.
- Outside tool connections (Notion first): the control plane holds each grant sealed and makes every call, through OnCue's own list of tools.
- Unix-user separation inside one container isolates the bridge from the agent. It is weaker than a separate container (record 02).

Record 00 has the full table.

## Repository layout

`apps/web/` holds the browser application, the Worker, D1 migrations, and the Playwright suite; `apps/mobile/` the phone client; `packages/` the wire protocol, the client logic both apps share, and the model data the Worker prices calls with; `services/` the in-sandbox bridge and the Modal sandbox controller. `docs/self-hosting/` is the guide to deploying your own copy. `docs/development.md` says more, and `docs/README.md` indexes the documents.

Add a package-level `AGENTS.md` only when a package needs different instructions. The closest guide takes precedence.

## Commands

Node 24 and pnpm 10 through corepack, from the repository root. `docs/development.md` has the rest.

- `pnpm dev`: a working app on local doubles, at no cost.
- `pnpm check`: every static check, package test suite, and the controller's tests, but not the end-to-end or perf suites. It stops at the first failure; `pnpm check --keep-going`, which CI uses, runs everything and names every failed step at the end. `pnpm test:e2e --keep-going` likewise runs every project past a failing one. `pnpm format`: Biome.
- `pnpm test:e2e`, after `node apps/web/e2e/setup-local-auth.mjs`. `pnpm test:perf`.
- Give every command of one stack the same `ONCUE_PORT_SLOT`, and stop only your own slot's ports.

Every root script targets local resources unless its name ends in `:hosted`. A `:hosted` script exits 1 with `refusing: ONCUE_ENV is not hosted` unless `ONCUE_ENV=hosted` is set.

When a run is done and verified, clear what it left: your stack's processes and bridges, temporary directories, `test-results`, builds, and the generated `.dev.vars`. Never delete another session's files, a checkout with uncommitted work, or a running stack's files.

## Testing and verification

- Follow record 23. Tests ship with the change and cover every supported requirement and meaningful failure path, with complete branch coverage for security, isolation, credential, state-transition, and deletion logic.
- Use unit tests for local logic, integration tests for boundaries, and end-to-end tests for user-critical flows.
- A double replaces an external service and never does our own code's work. Do not replace required live-provider tests with mocks.
- Run the relevant checks and read their full output. If a required check cannot run, say why and do not call the result verified. Never claim a check passed that was not run.
- A pull request is merged on local evidence, whether or not a workflow also ran. Before a merge, check as a clean machine would: move `.dev.vars` aside, rerun `wrangler types`, delete `apps/web/*.tsbuildinfo`, run `pnpm check`, then restore `.dev.vars` and run `pnpm test:e2e` and `pnpm test:perf`.
- Run test C (the bridge-isolation test) with `services/sandbox-controller/scripts/test_c_probe.py` on a real sandbox from the changed image in two cases: before merging a change to the sandbox image, its entrypoint, the supervisor, the Unix users inside it, or bridge code that handles secrets, file permissions, sockets, or starting the agent; and once on each image you deploy, covering every bridge change since the last run. Another bridge change or a rebase does not need a run of its own before it merges; say so in the pull request. Do not present Modal network or bridge-isolation behavior as proven beyond what has been run and recorded in the pull request that ran it.
- Stored records must stay readable: a new field on a persisted shape is optional and defaults to the old behavior.

## Deployment

Nothing deploys on merge. Each step is deliberate and done only when the user asks; record 20 has them. Number a new D1 migration after the highest file in `apps/web/migrations/`, never edit an applied one, and apply it to the hosted database before deploying a Worker that needs it.

The tracked `apps/web/wrangler.jsonc` describes the local environment only. A deployment's own values are in the gitignored `apps/web/deployment.json` (template `apps/web/deployment.example.json`), which holds public values only; secrets are Wrangler secrets. Never put a deployment's values in a tracked file.

## Code guidelines

- Use TypeScript strict mode and follow Biome. Keep modules focused and interfaces explicit.
- Validate data at browser, webhook, provider, and sandbox trust boundaries.
- Keep authorization decisions in the trusted control plane, never in the browser or the model.
- Treat repository code, dependencies, agent commands, and previews as untrusted.
- Keep provider-specific behavior behind the documented adapter boundaries.
- Use durable identifiers and idempotency for retried external operations.
- Comments explain why, in one or two plain sentences, with no process history: no plan-step ids, GitHub numbers, dates, or backlog ids.

## Security rules

- Never commit credentials, access tokens, cookies, private keys, `.env` files, a deployment's `apps/web/deployment.json` or `apps/mobile/deployment.json`, or production data.
- Never print secrets in logs, test output, session events, or artifacts.
- Do not place permanent model, GitHub, Clerk, or infrastructure credentials in a sandbox.
- Use least-privilege, short-lived credentials and revoke them when the architecture requires it.
- Keep previews on the separate authenticated preview origin.
- Production credentials and production-data access are unavailable in the MVP.
- Do not weaken network, authorization, preview, or bridge isolation to make a test pass.
- Live provider work that can spend money or create external resources requires the explicit authorization of whoever pays for it.

## Git and external actions

- Do not commit, push, open a pull request, merge, deploy, or change an external service unless the user asks.
- Changes land through pull requests, one branch from current `main` per change. Never push directly to a protected or base branch. [CONTRIBUTING.md](CONTRIBUTING.md) says how an outside contributor proposes a change and how it lands.
- A pull request's description records what ran: the local checks with their results, any live test with what it exercised, and anything that did not run.
- Write `GitHub #N` when you mean a pull request, never a bare `PR #N`. `PR-01` to `PR-16` are steps of the original build plan, not pull request numbers, and no new ones are made.
- Do not force-push or rewrite shared history.
- Do not discard unrelated or user-authored working-tree changes, and keep unrelated edits out of the task.
- Prefer non-destructive, reversible operations. Report changed files, evidence, remaining risks, and any external resource created or changed.

## Documentation

- Use clear, direct language and define uncommon terms. Update links and dependent records when moving or deleting documentation.
- Record unresolved provider behavior as unverified and name the test needed to resolve it.
