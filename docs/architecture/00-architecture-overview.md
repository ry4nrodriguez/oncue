# Architecture overview

**Status:** Approved foundation

## Purpose

OnCue is a cloud-first platform for background agents. A person gives it a task; it starts an isolated remote sandbox, and an agent does the work there with real tools. The person can leave, come back, watch progress, steer, approve sensitive actions, and collect the result, from a browser or a phone.

The first work profile is software development: investigating a codebase, changing it, running checks, and preparing a branch or draft pull request. Coding comes first because it has clear inputs, strong verification tools, and a reviewable output. Other profiles should fit later without replacing the core.

This page says how the parts fit together and which record describes each one. Start here, then read the numbered record for anything you change.

## Principles

- **The session is the unit of isolation.** Each has its own durable state and, while active, its own sandbox. One session cannot block, corrupt, or read another.
- **Durable records outlive compute.** A sandbox may stop, fail, or be replaced; history, approvals, checkpoints, and artifacts live outside it.
- **One owner per fact.** Two stores never compete as the source of truth ("Ownership").
- **The control plane decides.** The browser, the phone, the agent, and the model are never trusted with an authorization or policy decision. Repository code, dependencies, agent commands, and previews are untrusted.
- **Evidence, not claims.** A run is called verified only on checks with recorded evidence.
- **Human control.** People can steer, stop, and approve or refuse actions that cross a policy boundary.
- **Replaceable implementations.** Provider-specific behavior stays behind the sandbox driver and the harness adapters.

## System shape

```mermaid
flowchart LR
    U[Browser app] --> W
    PH[Phone client] --> W
    CL[Clerk] -. session tokens .-> U & PH
    W["Cloudflare Worker<br/>API, Model Broker, webhooks"] --> S["Session Durable Object<br/>SQLite"]
    U & PH <-->|session socket| S
    W & S --> D[(D1)]
    W --> R[(R2)]
    W & S --> SC["Sandbox controller<br/>on Modal"]
    SC --> M
    subgraph M["Modal Sandbox, in the user's Modal account"]
      SV[Root supervisor] --> B[Bridge]
      B --> A[Coding harness]
    end
    B <-->|bridge socket| S
    A -->|through the bridge's relay| W
    B -->|artifacts| W
    W --> P[Model providers]
    W & S <--> G[GitHub App]
    B -->|short-lived token| G
    U -->|preview, own tunnel host| B
```

Sockets reach the object through the Worker, which authorizes a person's connection before passing it on; the object checks a bridge's credential itself.

## Which record to read

| Part of the system | Record | Code |
|---|---|---|
| Session object, commands, sockets, run admission, read cost | [01](./01-control-plane.md) | `apps/web/worker/session/` |
| Sandbox, its image, the controller, the supervisor, checkpoints | [02](./02-remote-execution.md) | `services/sandbox-controller/`, `services/bridge/src/supervisor.ts`, `apps/web/worker/sandbox/` |
| Databases, the outbox, artifacts, attachments | [03](./03-data-and-artifact-architecture.md) | `apps/web/worker/session/schema.sql`, `apps/web/migrations/`, `apps/web/worker/artifacts/`, `apps/web/worker/attachments/` |
| Bridge, harness adapters, events and commands on the wire | [04](./04-agent-runtime-and-event-protocol.md) | `services/bridge/`, `packages/protocol/` |
| Sign-in, allowlist, workspaces, authorizing a request | [05](./05-identity-and-private-workspaces.md) | `apps/web/worker/auth/` |
| Model keys, the Model Broker, usage, outside tool connections | [06](./06-model-access-and-credential-broker.md) | `apps/web/worker/broker/`, `services/bridge/src/relay.ts`, `apps/web/worker/connections/` |
| GitHub App, branches, commits, pushes, pull requests, webhooks | [07](./07-github-and-git-workflow.md) | `apps/web/worker/github/`, `services/bridge/src/git.ts` |
| Repository setup, services, environment snapshots, development secrets | [08](./08-repository-environments-and-development-secrets.md) | `apps/web/worker/secrets/`, `services/bridge/src/repo-config.ts` |
| Agent permissions, the network policy, previews | [09](./09-permissions-networking-and-previews.md) | `apps/web/worker/policy/`, `services/bridge/src/preview-relay.ts` |
| What a session and a run are, and their lifecycle | [10](./10-session-and-run-lifecycle.md) | `packages/protocol/src/states.ts`, `apps/web/worker/session/commands.ts` |
| Sandbox start, idle stop, resume, lifetime ceiling | [11](./11-sandbox-lifecycle-and-caching.md) | `apps/web/worker/session/lifecycle.ts` |
| Primary agent, subagents, plans, questions, standing instructions | [12](./12-primary-agent-and-planning.md) | `services/bridge/src/standing-instructions.ts`, `services/bridge/src/subagents.ts` |
| Browser screens | [13](./13-web-interface-and-session-experience.md) | `apps/web/src/features/` |
| Checks, outcomes, the completion gate, GitHub's CI | [14](./14-verification-and-completion.md) | `services/bridge/src/verify.ts`, `apps/web/worker/session/completion.ts` |
| Choosing and changing the model, model failures | [15](./15-model-selection-and-failure-recovery.md) | `apps/web/worker/session/model-change.ts` |
| Pull-request review comments | [16](./16-pull-request-review-feedback.md) | `apps/web/worker/session/object/review-feedback.ts` |
| Tab badge, Web Push, webhook | [17](./17-notifications.md) | `apps/web/worker/notifications/` |
| Logs and debugging | [18](./18-observability-and-operational-debugging.md) | `apps/web/worker/log.ts` |
| Deletion, archive, retention, scheduled work | [19](./19-data-retention-and-deletion.md) | `apps/web/worker/deletion/` |
| Environments, configuration, deploying | [20](./20-minimal-mvp-deployment.md) | `apps/web/wrangler.jsonc`, `scripts/deploy-hosted.mjs` |
| Stopping unsafe activity | [22](./22-minimum-emergency-controls.md) | `apps/web/worker/admission.ts` |
| Tests and the gates on them | [23](./23-comprehensive-automated-testing.md) | `apps/web/e2e/`, `scripts/check.mjs` |
| Frontend libraries, shared client package | [24](./24-frontend-technology-stack.md) | `apps/web/src/components/`, `packages/client/` |
| Phone client | [25](./25-phone-client.md) | `apps/mobile/` |

What is not built: [`../roadmap.md`](../roadmap.md).

## Main data flow

1. A client posts the first message to `POST /api/sessions`. The Worker authorizes it, checks run admission, the repository, the model key, and the Modal connection, and inserts a `session_index` row in state `creating`.
2. It forwards the create command to the session's Durable Object, which commits the session and its first run and is authoritative from then on.
3. The object asks the sandbox controller, through the `SandboxDriver`, for a sandbox in the user's Modal account.
4. The root supervisor starts the bridge, which dials the object. The object sends it short-lived grants; the bridge clones the repository, runs its setup, and starts the harness.
5. The harness calls models through the bridge's relay and the Model Broker, which alone opens the user's key.
6. The bridge turns the harness's output into events. The object commits each one before broadcasting it, and a client that reconnects replays from the last event it applied.
7. Large outputs go through a Worker endpoint into R2 and appear as artifact references. Selected facts are projected to D1 through the outbox.
8. The run ends. OnCue's checks run when the person asks for them, or before a push when they turned that on. The user pushes and opens a draft pull request, or lets the agent.
9. After five idle minutes the object checkpoints the work and stops the sandbox. The next message starts a new generation from durable state.

## Ownership

| Component | Owns | Does not own |
|---|---|---|
| Cloudflare Worker | Public API, authentication, validation, routing, webhooks, the Model Broker, calls to outside tool connections | Long-running agent state |
| Session Durable Object | Ordered session history, session state, client coordination, the sandbox's lifecycle | Cross-session reporting, large files |
| Modal Sandbox | Temporary files and processes | Permanent history, permanent credentials |
| Sandbox controller | Lifecycle calls, made with the workspace's Modal credential sent on each request | Stored credentials, history, policy |
| Harness | The agent loop and tool execution | Identity, policy, durable storage |
| Clerk | Authentication and the account session | OnCue ownership or authorization |
| GitHub | Branches, pull requests, CI results | Session history |
| D1 | Global records and projections | Token streams, large artifacts |
| R2 | Artifact and attachment bytes | Authorization, session state |
| Browser and phone | Display, and the phone's cache of events | Any credential but the person's sign-in |

## Current foundations

New work builds on these. Replacing one is a decision in its own right.

| Foundation | Why |
|---|---|
| Coding first, executed in remote sandboxes | Sessions run in parallel in a consistent environment and continue when every client is closed |
| A browser application, and a phone client of the same control plane | The phone adds no authority and no second backend |
| Workers, one SQLite-backed Durable Object per session (Cloudflare Agents SDK, hibernating WebSockets), one per workspace for the session list's sockets, D1, R2 | Ordered, transactional session state with cheap global queries and object storage, and lists told of changes without waking a session |
| Durable Object alarms carry orchestration; there is no workflow engine, other database, or vector database | Nothing yet needs them |
| Modal for sandboxes, reached through a controller that runs on Modal | The Modal SDK cannot run inside Workers |
| Each user connects their own Modal account, model keys, and GitHub App installation | The operator funds neither compute nor models |
| Clerk sign-in, an operator-managed allowlist, one private workspace per user | Access stays with people the operator chose |
| The bridge and the agent are separate Unix users in one container | Defence in depth, weaker than a separate container. Modal sidecars would be the stronger form and remain a spike |
| Sandbox network: public HTTPS by default, narrowed per repository | Agents need package registries and documentation; everything but DNS and HTTPS is blocked (record 09) |
| One harness per session behind a runtime adapter | OpenCode is the default. Codex and Pi are in the image too; Claude Code and Antigravity, which are proprietary, only when the operator names them in the controller's `ONCUE_SANDBOX_HARNESSES` (record 02, "Licences"). A deployment offers each one its `ONCUE_RUNTIME_ALLOWLIST` names |
| The Model Broker holds provider keys; a sandbox holds only short-lived tokens | A compromised sandbox cannot leak a permanent credential |
| The control plane holds outside tool connections' grants and makes every call to the vendor, through OnCue's own list of tools | No vendor token enters a sandbox, and a vendor's description never reaches the model (record 06, "Tool connections") |
| GitHub through a GitHub App, at most one branch per session, draft pull requests, the user decides when to push | Least privilege, and nothing leaves OnCue unasked |
| Previews from the sandbox's own tunnel host, behind the bridge's authenticating relay | Repository code never runs on OnCue's origin, and access ends with the sandbox (record 09) |
| One primary agent per run, with the harness's bounded subagents | Independent agents in one session are not planned |
| No automatic model fallback | Switching changes cost, privacy terms, and quality, so it is the user's choice |
| React, Vite, Tailwind, shadcn/ui on Base UI, AI Elements source; no Vercel AI SDK | Record 24 |
| Local development plus one shared hosted environment, deployed by hand | No staging |

Systems left out with no plan for them are in [`../roadmap.md`](../roadmap.md), "Not planned".

Reconsider the shape if sessions need transactions across session databases, D1's limits constrain global queries or writes, work routinely spans days with complex timers, Modal cannot give the isolation, regions, performance, or cost control needed, or regulation demands different data placement.
