# Comprehensive Automated Testing

**Status:** Approved foundation

## Purpose

OnCue coordinates identity, private source code, credentials, distributed session state, remote code execution, and external services, so manual checking alone cannot give enough confidence. This record defines what must be tested, at which layer, what runs today, and the verification rules every change follows. `.github/workflows/check.yml` runs `pnpm check` and the end-to-end suite; live tests run by hand. The commands, their options, and the local stacks are in [the development guide](../development.md).

"Full coverage" means every supported behavior and safety requirement has an automated test that proves it. It does not mean assertions written only to raise a percentage.

## Decisions

- Every supported requirement, as the record that owns it states it, has one or more automated tests.
- Every component boundary has contract coverage.
- Every supported browser workflow has an end-to-end test.
- Failure, retry, reconnect, cancellation, and recovery paths are automated.
- Authorization, isolation, credential, network, and deletion logic get complete branch coverage.
- Required live-provider tests are never replaced with mocks.
- A failing or flaky required test blocks a merge and a deploy.

## Coverage model

**Requirement coverage** is the authoritative measure: a requirement is covered only when a test proves the visible or security-relevant behavior, not an internal detail. No index maps requirements to tests, and none is planned; a change's own tests and its review are what show this.

**Branch coverage** must be complete for authentication and workspace authorization, permission and approval policy, session and run state transitions, model and GitHub credential brokerage, sandbox authorization, network policy, emergency controls, retention and deletion decisions, and secret redaction. Unreachable defensive branches are justified, not silently excluded.

**Source coverage** percentages reveal untested code; they support the two measures above and never replace them. Each package's own config holds its gates and says why a path is gated:

| Package | Floor | Paths held at 100 percent of lines, functions, branches, and statements |
|---|---|---|
| `apps/web` (`vitest.config.ts`; `worker/**` and `src/**`) | 80 percent | Under `worker/`: `auth`, `policy`, `session`, `broker`, `sandbox`, `modal`, `secrets`, `approvals`, `deletion`, `github`, `artifacts`, `attachments`, `notifications`, `sidebar`, `usage`; and the protocol's `src/redact*` |
| `packages/protocol` (`vitest.config.ts`) | 80 percent | `src/redact*`, `src/egress.ts` |
| `packages/client` (`vitest.config.ts`; `src/**` less `src/testing`) | 80 percent | none |
| `services/bridge` (`vitest.config.ts`) | 80 percent | `redaction.ts`, `secrets.ts`, `secret-names.ts`, `supervisor-protocol.ts`, `checkpoint.ts`, `commit-identity.ts`, `subagents.ts`, `permissions.ts`, `ask-category.ts`, `questions.ts`, `preview-access.ts`, `preview-gate.ts`, `preview-inject.ts`. `preview-splice.ts` and `preview-relay.ts` have every branch and line, and `annotate/core.ts` every line, with lower floors for the rest |
| `services/sandbox-controller` (`pyproject.toml`, branch coverage) | 95 percent | none; the uncovered remainder is Modal-only wiring the fakes replace |
| `apps/mobile` (`jest.config.js`) | none | none |

The first four packages' `test` scripts run `vitest run --coverage`, and the controller's pytest always measures coverage, so the gates apply on every `pnpm check`.

## Test layers

### Unit and integration

Unit tests are deterministic: no real network, clock, randomness, or credential unless replaced by a controlled abstraction.

The Worker suite runs in the Workers runtime through `@cloudflare/vitest-pool-workers`, with real D1 migrations and Durable Objects: routing with Clerk identity claims, session objects and their SQLite transactions, projections to D1, R2 artifact authorization, the Model Broker, the sandbox driver and bridge protocol, and GitHub webhook verification and deduplication. `apps/web/vitest.config.ts` generates a fresh broker keyring and push key per run and blanks the GitHub, sandbox controller, approval time limit, harness and model allowlist, and tool-connection bindings, and turns notification queuing off (`worker/test/session-world.ts` blanks the idle and ceiling timers), so a developer's `.dev.vars` cannot make a test pass with a real credential or drive real Modal. A new setting of that kind is blanked there too.

### Shared client package

`packages/client` (`@oncue/client`, record 24) holds the client logic a browser and a phone client share, and runs no DOM, Node, or React Native code. Its suite has:

- **Each module's unit tests,** and parser tests for the control plane's answers (`src/api/*.test.ts`). `test/utf8.test.ts` checks the package's UTF-8 against the platform's own over generated inputs biased to surrogates and malformed sequences, so the diff parser's quoted paths and the terminal's paste limit read as a browser's would. `src/brand-marks.test.ts` checks every mark's paint. `src/sequence.test.ts` holds the no-gap, no-duplicate rule the phone's socket and cache share.
- **A contract test for each platform port** a module consumes (`src/ports.ts`), driven by fakes: the session hook (`test/react/use-session.test.ts`), its phone options (`test/react/use-session-phone.test.ts`: the foreground signal, the keepalive, credentials read before every connect and never put in the URL, and a kept history that refuses a hole), the command hooks, the push offer's storage, and the terminal client.
- **Command builders:** every one's output parsed by the protocol's payload schema and checked against the states it may be issued in.
- **A source guard** (`test/no-platform-globals.test.ts`) that fails when a file under `src` reaches a browser or Node global or imports React Native, a Node built-in, the DOM renderer, or the web app, and when React is imported outside `src/react`. The package's `tsconfig.json` has no DOM lib, so the typechecker refuses the DOM's names as well.

The reconnect and command-outcome behavior is also covered where it runs: the web app's `features/session/use-session.test.tsx` and `use-commands.test.tsx` drive the hooks through the browser's implementations (`src/lib/platform.ts`), `features/session/terminal/terminal-pane.test.tsx` does the same for the terminal client, and the end-to-end suites drive them in Chromium. `components/brand/marks-markup.test.tsx` holds every mark's markup in the browser to a fixed length and fingerprint. Fixtures both packages use are exported from `@oncue/client/testing`.

### Contract

Each external adapter and internal boundary has a contract suite: Clerk tokens, GitHub App APIs and webhooks, model provider streaming and errors, bridge events and commands, and the sandbox controller's HTTPS interface. `pnpm check-fixtures` parses every protocol fixture through the real schemas and admission function. Fixtures contain no credentials or private content.

Two places read token counts out of a model answer as it passes: the Model Broker, for its log line and the session's usage ledger, and the bridge's relay, for a Claude Code subagent's answers (records 06 and 04). Both suites read one stream (`packages/protocol/src/testing/model-stream.ts`, with look-alike counters and a look-alike id in the model's own text and tool input) and must arrive at the same counts, in pieces of several sizes, so the two readers cannot drift apart.

The sandbox controller's pytest suite covers authentication, the sandbox specification (network policy and user separation), idempotent creation, provider-error translation, and that no credential reaches a response or log line. Its Modal fakes are bound to the installed SDK's signatures and the SDK is pinned exactly in `pyproject.toml`, so an upgrade is a re-test. Signature conformance is not behavior: what the network policy actually blocks only a live test can settle.

### Browser end-to-end

`pnpm test:e2e` covers allowlisted admission and blocked identities, workspace authorization, GitHub, model, and Modal setup, session creation, streaming and reconnect, follow-ups, approvals, stop, idle shutdown and resume, diff and verification review, chat-controlled commit, push, and draft pull request, and accessibility (an axe scan). "What runs today" lists its projects.

### Live infrastructure

Doubles make broad coverage fast, but cannot prove that real providers still behave. Live tests exercise real Modal, the real GitHub App, and a real model: sandbox creation, commands, checkpoint, stop and replacement, and the draft pull-request workflow. They run by hand on a live local stack (the development guide, "Local stacks") or against the hosted one. Every live test that touches Modal or a model spends real money and needs the operator's authorization and spending cap. Live tests use one inexpensive model unless the operator chooses others; `pnpm dev:live` pins it through `ONCUE_MODEL_ALLOWLIST`.

## Verification rules

These hold for every change. GitHub Actions runs `pnpm check` and the end-to-end suite on Linux for every pull request and every push to `main` (record 20, "GitHub Actions"). The performance suite, test C, and live tests run only locally, so a pull request's description still records what ran.

### Before a merge

Run, locally, and record the results in the pull request:

1. `pnpm check` (`scripts/check.mjs`), which stops at the first failure (`--keep-going` runs every step and names each failure at the end, as CI does): Biome, the typechecker, every package's tests with their coverage gates (Vitest, and the phone app's Jest suite), the phone app's bundle check, the bridge bundle build, the sandbox controller's pytest suite (needs `uv`; fails rather than skips without it), the actor-boundary checker, `check-records`, and `check-fixtures`.
2. `pnpm test:e2e`.
3. `pnpm test:perf`.

Check as a clean machine would: move `apps/web/.dev.vars` aside, rerun `wrangler types`, delete `apps/web/*.tsbuildinfo`, run `pnpm check`, then restore `.dev.vars` for the end-to-end suites. Miniflare and `wrangler types` both read `.dev.vars`, so a developer copy can hide a type error or a missing test setting.

If a required check cannot run, say why and do not call the result verified.

A pre-commit hook runs Biome on staged files and a staged-secret scan (`.husky/pre-commit`, `apps/web/scripts/check-staged-secrets.mjs`).

### Doubles never cover for our own code

A double replaces an external service and never performs a step OnCue's own code is supposed to perform. The sandbox controller double (`apps/web/e2e/sandbox-controller-double.ts`) spawns the real bridge bundle from `services/bridge/dist/bridge.mjs`, which runs a real OpenCode, so the walkthrough exercises the same bridge a Modal sandbox runs. A double that sends an event on the real component's behalf stops finding bugs and starts hiding them.

Clerk's browser SDK is stood in for on the same terms. No Clerk key is tracked, and with none configured the dev server resolves `@clerk/react` to `apps/web/src/dev/clerk-stand-in.tsx` (`apps/web/vite-plugins/clerk-stand-in.ts`). The gate, the screens, `/dev/sign-in`'s signed session cookie, and the Worker's verification of it are OnCue's own and run unchanged. Two browser tests need Clerk's own script (the loading screen in both themes, held by delaying it) and report themselves skipped unless a developer has put their own publishable key in `apps/web/.env.local`. The sign-in screen's test runs either way, against the stand-in's screen without a key and with the checks of Clerk's theming only with one. So a fresh clone needs no Clerk application, and those checks are not covered there.

### Test C after any image change

Test C, the bridge-isolation test, runs on a live sandbox from the changed image in two cases:

- Before a change merges, when it touches the sandbox image, its entrypoint, the supervisor, the Unix users inside it, or bridge code that handles secrets, file permissions, sockets, or starting the agent. A version bump of anything the image carries counts.
- Once on each image deployed to hosted. The run covers every bridge change since the last one.

Another bridge change, or a rebase, needs no run of its own before it merges, and the pull request says that it had none. No image is trusted until a run on it has passed.

Run `services/sandbox-controller/scripts/test_c_probe.py <sandbox-id>` under the Modal profile that owns the sandbox. Add `--secret NAME` when the session was supplied a development secret, `--terminal` for the owner's terminal, and `--preview` for a sandbox created with the preview tunnel. The script exits 1 when any probe differs from what isolation requires.

### Throughput floors

- `pnpm bench` (`packages/protocol/scripts/bench.ts`) fails if `parseEvent` validates fewer than 50,000 event envelopes per second.
- `pnpm --filter @oncue/bridge bench` (`services/bridge/scripts/bench-normalize.ts`) replays an OpenCode session through the bridge's wire parser and normalizer and fails below 10,000 events per second.

Neither runs inside `pnpm check`; run them when changing the protocol schemas or the normalizer.

## What runs today

**`pnpm test:e2e`** (`apps/web/e2e/playwright.config.ts`, through `apps/web/scripts/playwright.mjs`) runs against the web package's dev server (`vite`), which it starts or reuses; the tests start the doubles they need, or attach to ones already running. How to set one up and run it is in the development guide, "Checks and tests".

- The dev server and every double use one port slot (`scripts/dev-ports.mjs`), so suites from different checkouts can run at once. A global setup refuses to run when the server on the slot's app port belongs to another checkout (`e2e/same-checkout.ts`).
- Lanes reach the local D1 through the dev server's own binding (`e2e/local-d1.ts`).
- `chromium` runs first, on parallel workers. Every other project then runs alone, in the order below, because each reseeds or switches a double the others share. A new spec of that kind gets its own project at the end of the chain and a line in `chromium`'s ignore list.

| Project | What it proves |
|---|---|
| `chromium` | Every spec no other project names, except the perf test |
| `walkthrough` | The whole user path against the doubles and a real OpenCode: setup, a task, "Run checks", review, push and draft pull request, idle stop, resume |
| `forged` | The session object refuses a forged `run.verified` |
| `attachments` | Files attached to a message |
| `status-dots` | The sidebar's marks, over four real sessions |
| `resume-review` | A resume after the base branch moved, and the review panel's tree and file view |
| `resilience` | The browser under failure: a failed `/api/me`, a dropped socket, a message sent while down, a double click, a paused run, a rejected key |
| `codex` | The walkthrough on Codex; skips itself without `ONCUE_DEV_CODEX_BIN` |
| `questions` | The agent's questions, answered every way a person can |
| `approvals` | The agent's permission asks under each approval mode (record 09) |
| `bridge-drops` | The bridge link cut ten times and left half-open once, with the sandbox and every timeline row kept |
| `context-meter` | The context gauge's numbers against the provider double's own report |
| `subagents` | A real OpenCode starting subagents, and the Agents view |
| `branch-choice` | Starting from a chosen branch, and working directly on an existing one (record 07) |
| `controller-timing` | An image still building, and a create answered late |
| `model-switch` | A model change between two runs, in the same sandbox and after an idle stop (record 15) |
| `delete-archive` | Deleting and archiving a session, with nothing left in D1 or R2 (records 10 and 19) |
| `model-key-checks` | Home refuses a session on a rejected key before anything is created and keeps the draft; Settings' Re-check restores it; a replaced key is the one Home sends |
| `rejected-key` | A key rejected mid-run: checkpoint and stop at once, Continue refused until it is replaced, then the same run resumes on a new sandbox (records 11 and 15) |
| `environment` | A repository's `setup` step and its secret scan (record 08) |
| `notifications` | Web Push, the webhook, and the tab badge (record 17) |
| `agent-checks` | A declared test whose output overflows the cap and fails: the tool row holds the harness's exit code and the kept start of the output, and Run checks holds OnCue's own result (record 14) |
| `egress` | A network preset from Settings to the sandbox's create (record 09); the double applies none |
| `terminal` | The owner's terminal against a real login shell: resize, hostile escapes acting on nothing outside the screen, nothing kept in browser storage, reattach after a reload, axe in both themes, and an end with the sandbox |
| `preview` | The live preview through the real relay, on two different sites (record 09) |
| `live-list` | One browser's new session, its generated name, "Needs you", the run's end, archive, restore, and delete, each shown in a second browser within two seconds with no reload or focus there (record 01) |
| `connections` | Settings' Connections against the Notion double's consent page: connect, test, reconnect in place, decline, disconnect with revocation, a made-up finish value, and axe in both states (record 06) |
| `live-push` | Opt-in only, below |

**`pnpm test:perf`** runs `e2e/perf.spec.ts` alone on one worker: first timeline paint with 500 events within 400 ms, at most five percent dropped frames while streaming 200 deltas, the review panel on a 3,000-line diff within 500 ms, and Model Broker overhead within 40 ms per request.

**Live tests** run by hand with authorization. `live-push` sends a real push through Google's service to the installed Chrome, only with `ONCUE_LIVE_PUSH=1` and the approval of whoever pays for the sitting.

## Required end-to-end scenarios

The complete suite proves at minimum:

1. An allowlisted user reaches a private workspace, a non-allowlisted identity is rejected before workspace creation, and neither reaches another user's resources.
2. Connecting GitHub, a model, and Modal exposes no permanent credential to the sandbox.
3. A task provisions an isolated sandbox and streams durable progress.
4. Reconnect replays committed events without duplication.
5. The agent changes code, runs checks, and produces reviewable evidence.
6. The user's Git instructions control commit, push, and draft pull-request timing.
7. Sandbox shutdown and replacement preserve the session and checkpointed work.
8. Model and infrastructure failures produce the right retry, blocked, or failed behavior.
9. Approval-protected actions cannot run before approval.
10. Admission stop, targeted termination, and credential revocation are enforced.
11. Session deletion removes OnCue-owned content without touching GitHub.
12. A complete hosted workflow produces a verified result and a draft pull request.

Scenario 10 is covered only for what record 22 has built. Scenario 11 is covered locally, by `worker/deletion/job.test.ts` and the `delete-archive` project, not yet on hosted; scenario 12 waits on a hosted suite. The rejected-key part of scenario 8 is covered by `model-key-checks` and `rejected-key`, with `worker/session/session-lifecycle.test.ts` and `session-resume.test.ts`.

Notifications (record 17) are covered at every level:

- **Unit,** under `worker/notifications/`. `web-push.test.ts` reproduces RFC 8291's worked example byte for byte and verifies the VAPID signature; `webhook.test.ts` checks the signature against a vector computed with Node's crypto; `url-policy.test.ts` holds the webhook and push-endpoint rules; `payload.test.ts` proves a push carries exactly a title, a state, and a link.
- **Integration.** `store.test.ts`, `deliver.test.ts`, and `worker/session/session-notifications.test.ts` run on the real object and D1, with every send to an intercepted fetch. A "rows read for notifications" case is in the read-cost test.
- **End to end.** In the `notifications` project the push double checks the VAPID signature and decrypts with Node's own crypto, a loopback listener verifies the webhook's signature, the DevTools protocol delivers the decrypted push to the real service worker, and the tab badge appears and clears.

## Security and isolation suite

The suite must include adversarial tests that try to read another user's resources, reuse a short-lived token across sessions or generations, extract long-lived credentials from the sandbox, reach metadata or private addresses, bypass approval through chat, tool output, or repository content, leak secrets into logs or events, traverse artifact keys, replay webhooks or commands, delete more than authorized, and keep using a revoked connection. A manual checklist does not substitute.

Some properties depend on the provider and can only be proven live:

- **The Modal network policy** against the full matrix (HTTPS, TLS on other ports, HTTP, raw TCP, UDP, DNS, RFC 1918 and link-local ranges, `169.254.169.254`, public Modal tunnels, public OnCue endpoints), telling a network block apart from an authentication refusal. This is test A (record 09).
- **Bridge isolation** (test C): the agent user cannot read the bridge's files, environment, or memory, cannot escalate, cannot attach to the bridge, cannot find the credential sentinel in `/proc`, logs, or crash output, and cannot write anything root runs; with `--secret`, a supplied development secret is readable by the agent alone and appears nowhere else.
- **The preview's port and tunnel** under Modal's own runtime (test C with `--preview`, record 09). The relay's access rules are unit tested in the bridge (`preview-access.test.ts`, `preview-gate.test.ts`, `preview-relay.test.ts`, `preview-splice.test.ts`), and the `preview` project drives them in a browser.
- **GitHub authority:** a spoofed installation id cannot be linked to a workspace; removing a GitHub authorization, installation, or repository disables later work; a bridge Git token is narrowed to one repository and permission and revoked afterwards.

Outside tool connections are held to the same standard against the local Notion double (record 06): the grant's refresh lease, a revoked grant refused before the vendor is asked, a tool not on OnCue's list refused in the Worker, a frame from another generation dropped, and the session's limits, with complete branch coverage of `worker/connections/`.

The on-change suite covers these at the decision level (for example that the driver always sets the intended network policy), which does not by itself prove isolation.

## Phone client

The phone app (record 25) is a second client of the same control plane.

**Its sign-in on the Worker** (record 05, "Native clients") is security logic with complete branch coverage:

- `worker/auth/client-shape.test.ts` holds the native-request predicate to two tables, one for a plain request and one for a WebSocket upgrade, over every `Origin`, `Sec-Fetch-Site`, session-cookie, and `Upgrade` case record 05 names.
- `worker/auth/clerk-bearer.test.ts` covers the bearer path: what verifies, and that a browser-shaped bearer, a bearer beside a session cookie, a malformed header, and every kind of bad token (expired, not yet valid, foreign-key, tampered, unsigned, wrong algorithm or type, no subject, no expiry, a foreign or empty `azp`) are refused. The cookie path still requires `azp`; the allowlist applies to both; and a bearer and a cookie for one subject resolve to the same user and workspace.
- `worker/routes/ws-bearer.test.ts` runs the same cases through the client upgrade, with its close codes, and checks that the request forwarded to the session object carries no `Authorization` or `Origin` header.
- `worker/native-client-entry.test.ts` goes through the real Worker entry: plain requests, the socket, and the same-origin guard.
- `vite-plugins/dev-harness-bearer.test.ts` covers `/dev/bearer-token`: absent unless `ONCUE_ENV` is `local`, and its token verifies on the Worker's bearer path and not as a cookie. The build guard's needle list names the path.

**The keepalive** is held in `worker/session/session-read-cost.test.ts`, "rows read for the keepalive": on a real client socket it reads no row and never calls the object's `webSocketMessage`, and a near miss of the text reaches the object once and gets no reply.

**The app's own suite** is Jest under the Expo preset (`jest-expo/ios`) with React Native Testing Library, run by `pnpm test` and `pnpm check` with no simulator, Xcode, or Expo Go. The rules it must keep proving:

- **Configuration** (`config/app-config.test.ts`, `src/config.test.ts`): the local stack and the stand-in without a deployment file; a deployment's https origin and no stand-in with one; an origin override only for a local origin and never beside a deployment file; an incomplete or non-https file refused.
- **Sign-in and the token** (`src/auth/*.test.ts*`, `src/api/request.test.ts`, `src/screens/SignInScreen.test.tsx`): the token goes in a header with `credentials: "omit"` and never in a URL; one refresh and one retry on a 401, shared by refusals that arrive together; signed out when no fresh token can be had; sign-out forgets the cache, the drafts, and Clerk's stored tokens.
- **Launch** (`src/navigation/launch.test.tsx`, `src/auth/remember.test.ts`): the saved list before sign-in is confirmed only on a phone last signed in; nothing of it on screen or in the file after a confirmed sign-out, whatever caused it; the data kept when Clerk was only not heard from; the screens mounted once.
- **Streaming** (`src/timeline/reveal.test.ts`, `turn-units.test.ts`, `src/markdown/parse.test.ts`): paced text that always finishes and never cuts a character; units equal to a fresh fold after every event of the fixtures; a growing answer read as the whole text at every length.
- **The cache** (`src/cache/cache.test.ts`), against Node's built-in SQLite behind the same calls `expo-sqlite` answers, because the native module cannot load under Jest: each event written once and in order, no append that would leave a hole, no table that could hold a token, and sign-out clearing everything.
- **Commands** (`src/actions/*.test.ts`): nothing is written twice on its own, nothing is held through a disconnect, a resend reuses its id, and only the replay decides what became of a command lost in a drop.
- **The session screen** (`src/screens/SessionScreen.test.tsx`, `src/screens/session/*.test.tsx`): the saved log drawn first and the socket resumed after its last sequence; a repeated or reversed batch saved once; a frame that would leave a hole saved nowhere and the socket replaced; one decision card at a time; the composer, its sheets, and its drafts.
- **Dictation** (`src/dictation/*.test.ts*`, and the composer's, `/new`'s, and Home's suites), over a fake native module and a fake recognizer, with complete branch coverage of the permission and of what ends listening: nothing listens before the permission is granted or after the screen was left; the mode chosen at the tap is kept, so nothing moves to the network by itself; every ending keeps the words, and later results are ignored; a native start nobody waits for is aborted; Send writes one command with the words shown; only Home's own tap opens `/new` listening; only types are imported from the package; both permission sentences are OnCue's own.
- **The list, the timeline, and the rest:** the list's groups, words, and pace (`src/sessions/`), the timeline over the protocol's fixtures (`src/timeline/`), the Markdown reader (`src/markdown/parse.test.ts`), a refused token or a failed read leaving a session screen where it is (`src/navigation/Routes.test.tsx`), connection states worded apart from the session's own (`src/components/marks.test.tsx`), and the details, terminal, new-session, home, settings, and UI suites beside their screens.

`pnpm check` also exports the iOS and Android bundles and fails when either holds more than one copy of React or React Native (`apps/mobile/scripts/check-one-react.mjs`).

By hand, outside `pnpm check`: the app in the iOS Simulator or on a phone; `apps/mobile/scripts/live-smoke.ts`, which drives a whole session through the app's own request layer and command ledger against a local stack's doubles; and `apps/mobile/scripts/net-proxy.mjs`, which takes the app's network away. Sign-in with a real Clerk token has been seen from the simulator and from a phone. Not verified: whether that token carries `azp`, which decoding one would settle; a session started or streamed from the phone against the hosted deployment; dictation in an installed build on a phone (record 25, "Dictation", lists what to try); and the app on Android at run time.

## Failure injection

Deterministic fault injection must cover restarts, WebSocket loss, duplicate, delayed, and out-of-order events, sandbox failure and termination, model timeouts, rate limits, and bad credentials, projection delay, interrupted uploads, and GitHub webhook duplication and access removal. Tests assert both the recovery and what the user sees.

## Test data and credentials

Test resources are isolated from real ones, live credentials belong to dedicated test accounts with the narrowest access, and cleanup targets exact identifiers and never broadens after a failure. Test-double overrides are honored only when `ONCUE_ENV` is `local`, and the dev sign-in, the stand-in bearer token, and the harnesses live in dev-server plugins that the build guards refuse to ship (record 20).

## Flaky tests

A flaky required test is a failing test. Retries may gather diagnostics but never turn an unstable test into a pass.

## Testability rules

Time, randomness, identifiers, and retries are injectable; providers sit behind narrow adapters; state machines and policy decisions are testable without a sandbox; event builders and validators are shared by tests and runtime (`packages/protocol/src/testing`).

A test that starts a real process gives it an environment the test names in full, never the runner's own, and reports how the process ended as a code or a signal. What the shell that started the check exports (a Node option, a harness's state directory) otherwise reaches the process and decides the result (`spawnHost` in `services/bridge/src/runtime-host.test.ts`).

A test that measures one alarm wake of the session object lets the runtime deliver the wake and measures each delivery on its own. A wake that leaves work owed rearms for a moment already past, so the runtime's next wake follows within a millisecond, and a test that calls `alarm()` itself and then counts what happened is counting that next wake too whenever the machine is slow (`drain` in `apps/web/worker/session/session-read-cost.test.ts`).

## Not built yet

A hosted smoke and end-to-end suite with a deploy gate, a scheduled live suite, and runs in browsers other than Chromium are in `../roadmap.md`, "Deploying and proving a hosted environment".

## Deferred

Large model benchmarks, a dedicated agent-evaluation platform, paid continuous load testing, high-traffic performance testing, and customer-authored test policies.

## Conditions for reconsideration

Expand this when new work profiles, source-control providers, shared workspaces, browsers, or environments are supported. Requirements may become stricter; a change may not silently remove automated proof of an existing behavior.
