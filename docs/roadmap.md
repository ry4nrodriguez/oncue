# Roadmap

Work that is not built. This is one list, grouped by area, and the order means nothing: the maintainer sets priorities, and an item here is not a commitment to build it. Each item was checked against the code on 2026-12-02, and the harness items again on 2026-12-15. Remove an item when it is built.

## Operator controls

Record 22 holds the design. Built today: the one fail-closed admission decision on both paths, the owner's own stop, revoking a model key or the Modal connection, the GitHub webhook arms, and the automatic lockdown on a foreign push.

- **Operator routes** to stop admission, terminate one session by id, and revoke one credential. They sit on a distinct route behind Cloudflare Access and need an operator allowlist and a fresh Clerk session together; each takes a reason and an idempotency key and writes an `audit_entry` row. Nothing writes `platform_control.run_admission` today, and every route authorizes only the session's owner. Termination can reuse the object's one stop path (`beginStop` in `apps/web/worker/session/lifecycle.ts`).
- **Counting active sandboxes** per workspace and platform-wide, so the concurrent-sandbox caps can fire, with an indexed query and not a scan.
- **An audit trail for emergency actions.** A repository's network preset change is the only thing that writes `audit_entry`, and nothing reads the table.
- **Revoking the GitHub App installation from OnCue.** An installation deleted or suspended on GitHub is honored through the webhook; OnCue cannot revoke it itself.
- **When a stop fails:** asking the provider again with an alert, and terminating a sandbox directly when its Durable Object cannot be reached.

Done means: stopping admission refuses new sessions while running ones continue; terminating one session stops its sandbox and revokes its credentials; a revoked model key makes the broker refuse the next request; a valid Clerk session outside Cloudflare Access, or a non-operator identity inside it, gets 403; and each action leaves its audit row once, however often it is repeated.

## Accounts and stored data

- **Account deletion** (record 19 has the design). Session deletion is built.
- **Showing a deletion that cannot finish**.
- **Expiry of temporary artifacts.** `artifact_index.expires_at` is written at 90 days and nothing reads it.
- **Disabling an account.** `user.status` is only ever written `active`. There is no Clerk webhook route.
- **Rebuilding and reconciling D1 projections** from the session objects (record 03).
- **A scheduled check of stored model keys**, and a check on resume.
- **Subscription connections to a model provider.** Model access is by API key only (record 06).

## Observability

Record 18 holds the design. Today the Worker writes allowlisted structured log lines to Workers Logs (`apps/web/worker/log.ts`), and the controller logs its failures.

- Request and trace ids. `traceId` and `requestId` are on the log allowlist and nothing sets them.
- Metrics with bounded labels, never a user id, repository name, or path.
- An error reporter that carries the release and environment and no request body, cookie, or model content.
- Dashboards and alerts, structured bridge logs, and a short diagnostic id in the session screen.

## Deploying and proving a hosted environment

- **One ordered deploy path.** `pnpm deploy:hosted` runs `pnpm check`, builds, guards, and deploys the Worker alone. The controller and the D1 migrations are separate steps by hand (record 20).
- **A hosted smoke and end-to-end suite**, and a gate that marks a deploy usable only when it passes. The suite walks the whole product as an allowlisted user: sign in to a private workspace; connect a repository; connect a model key and a Modal account; start a session; watch it stream and talk to the agent; stop it and resume it on a new sandbox with nothing lost; review the change and its checks; tell the agent when to commit, push, or open a draft pull request; and get that draft pull request with its verification section. The local `walkthrough` lane (`apps/web/e2e/walkthrough.spec.ts`) already does this against the doubles and a real OpenCode, and is the place to start. It also covers what only a hosted run can show: an identity off the allowlist creates nothing, and a deletion leaves R2 and D1 clean while the GitHub branch stays.
- **Performance targets for a hosted deployment**, set in the original plan and never measured there: a median cold start of at most 120 s, a p95 API latency of at most 300 ms, and at most 10 ms added to p95 on `/api/sessions/:id` by telemetry.
- **A scheduled live suite**, and end-to-end runs in browsers other than Chromium.

## Sessions and runs

- A pause button. `run.pause` exists as a command and nothing in the browser sends it.
- Cancelling a message queued for the next run, and changing the model on one.
- Retrying a run that paused on a model failure, and an OnCue-owned retry loop with bounded backoff (record 15).
- Renaming a session by hand. Its name is written by its own model.
- Starting from a commit other than a branch's tip, and switching branch during a session.
- Switching harness during a session.
- Changing the model in a live sandbox on Codex, Pi, and Claude Code, which move to a new sandbox instead.
- Progress tracking that pauses a run going in circles. The `no_progress` pause reason is in the protocol and nothing emits it.
- Plan approval. The policy fields `planApproval` and `fileEdits` are frozen at their defaults.
- The agent's push at the moment it asks, rather than when its reply ends.
- Waking a stopped sandbox from the Preview tab.
- Delivering `context.add` to the harness, and negotiating the protocol version between a bridge and the object.
- A File, Browser evidence, or Artifacts tab; an in-app notification center; the permission policy in the rail.
- Session instructions as a configuration layer, and an early stop for a run paused on a usage limit.
- Choosing the region a session's object and data live in.

## Sandboxes and environments

- **Agent speed (parked work).** A measurement put a new session at about 20 s and ranked eleven fixes. Built since: a short bound on OpenCode's health probe, one controller call in place of three at start, the repository's `setup` step, and environment snapshots. Not built: a shallow clone, running independent checks side by side, and not waiting on each check's log upload. Warming the harness's first turn is unmeasured.
- Keeping a harness's own conversation across an idle stop, or a snapshot of a session's own tree.
- Dependency caches outside the work tree, and images prepared per repository.
- Detecting more than `package.json` and lockfiles, a setup proposal the person can correct, and `runtimes` in `.oncue/project.yaml` (record 08). OnCue proposing a `.oncue/project.yaml` through a session branch, and lockfile checksums recorded with the session.
- Applying a network preset to a running sandbox, widening one for a single session, and a full record of blocked connections.
- A brokered tier of secrets, where an egress proxy in a Modal sidecar adds the value outside the sandbox. A spike showed sidecars work in an ordinary workspace; it stays a spike for now.
- Resuming a lost provisioning where it stopped, a deadline for the bridge's first connection, and a supervised restart of a harness that exits (record 02).

## Verification

- Browser checks of a frontend change that count as verification. The agent has its own browser and its pictures show on the timeline (record 12, "The agent's browser"), but no check reads them. A live view of that browser for the person, taking control of it, and the phone's screen for it are the browser design's later stages. A picture of what a preview annotation points at is not built either.
- Checks chosen by what changed, and a person adding or skipping one named check.
- A repository-wide default for "Require passing checks before a push"; the setting is the session's alone.

## GitHub

- Fix CI and Address feedback without a click. Held until unattended runs are decided.
- Replies to reviewers, resolving threads, and reviews from bots.
- CI that reports only commit statuses, a notification when CI fails, and CI state in the session list.
- Renaming a branch whose pull request is open.
- Re-verifying the installation while a session runs.
- Ordering the branch list by recent activity.

## Outside tool connections

Settings connects a Notion workspace on the web and the phone, holds its grant sealed in the Worker, refreshes it, tests it, and revokes it, and a session reads from the connections its owner picks, with a repository's default preselecting them (record 06, "Tool connections"). Not built: the write tools and their approvals, a view of a session's calls, and any provider but Notion. A real sign-in to Notion, and a real read, have not been tried.

## Harnesses

Five harnesses are defined. The image installs OpenCode, Codex, and Pi by default, and Claude Code and Antigravity only when the controller's `ONCUE_SANDBOX_HARNESSES` names them (record 02, "Harnesses in the image"). OpenCode, Codex, Pi, and Claude Code have run with real models in real sandboxes. A deployment offers OpenCode alone unless `ONCUE_RUNTIME_ALLOWLIST` names others, and refuses a session whose allowed harness its image does not install. Codex's and Claude Code's subagents are built, shown and bounded as OpenCode's are (record 12).

- Subagents on Pi. Pi has none of its own.
- **Harnesses on the ACP adapter.** The adapter is built and tested against a scripted ACP agent. Antigravity (Google's) is defined on it, pinned by checksum, installed when the operator names it, and starts as the agent user in a real sandbox; it has not run a model turn, which needs a Google key. A deployment offers it only when its `ONCUE_RUNTIME_ALLOWLIST` names it. Subagents through ACP, where a harness holds each start for the user, are not built.
- Showing in Settings and the composer that an allowed harness is not installed. Today the session is refused when it starts.
- A measurement of cold against warm turns, and of whether the replay a resumed agent gets stops it repeating work.

## Previews

Built, and proven on real Modal in installed Chrome with a Vite app (record 09). Still to show: Safari, Firefox, mobile browsers, and other frameworks. Not built: annotations that outlive the open tab, and one preview origin that OnCue runs itself.

## Phone client

Record 25 describes what is built. Not built: native push and the `oncue://` deep link beyond the one route that finishes a connection's sign-in (`connections/finished`), upload progress, a bound on the event cache's size, and a simulator run inside `pnpm check`. Sign-in against a hosted deployment has been seen from a physical iPhone; starting and streaming a session from one there is unverified. The rules the phone copies from the web's composer should move to `packages/client`.

## Not planned

Systems the design has always left out, still unbuilt and with no plan for them. Adding one is its own decision, never part of another change: billing, paid plans, and quotas; shared workspaces, invitations, and roles; public self-service registration; a source-control provider other than GitHub; a general admin console and abuse management; a vector database; production data or production infrastructure access; work other than coding; several independent agents in one session beyond a harness's bounded subagents; automatic model fallback; merging a pull request automatically; more than one hosted environment, staging, per-change preview environments, promotion, canary or blue-green releases, automated rollback, and multi-region deployment; customer production environments; a formal schema-migration and rollback program; and a formal repository compatibility matrix.

## Risks still live

- **Durable Object read cost.** An unbounded replay exchange once multiplied a full event-log scan and blocked the account's daily limit. It is fixed and held by `apps/web/worker/session/session-read-cost.test.ts`, but no record shows anyone reading a hosted session's rows-read count since. Every per-frame or per-rearm read needs an index, and every loop with the bridge is bounded on the object's side. Recovery from a gap larger than the bridge's resend ring is not built. On Workers Free, any daily limit blocks the whole account, so put it on Workers Paid with a budget alert before anyone but the operator uses a hosted deployment.
- **Harness wire formats.** Each harness is pinned by version and its parser is built against a recorded session. A version bump means re-recording and re-running the parser tests.
- **Workers tracing cost.** Workers' native tracing was expected to become billed in October 2026, which is unverified here. Read Cloudflare's current pricing before building the telemetry above.
- **Some checks are local.** GitHub Actions runs `pnpm check` and the end-to-end suite on Linux for every pull request. The performance suite, test C, and live tests run only on a developer's machine, so a merge still rests partly on evidence someone ran and recorded.
- **Live runs spend money.** Every Modal, GitHub, and model run needs the operator's authorization for that sitting, with its caps.
- **Vendored timeline components.** AI Elements components are OnCue source, and re-running their installer overwrites local edits. Update one component at a time and review the diff.
