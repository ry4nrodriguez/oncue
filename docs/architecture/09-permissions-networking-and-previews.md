# Permissions, networking, and previews

**Status:** Approved foundation

## Purpose

OnCue should do useful work without asking before every command, and it should stop an agent from turning ordinary coding authority into access to private infrastructure or irreversible external actions. This record defines the permission tiers, how the agent's own asks are answered, how chat instructions become durable policy, the sandbox's outbound network policy, and application previews.

## Key decisions

- Local, reversible development work runs without interrupting the user. Remote but reviewable Git actions follow the session's Git policy. Sensitive actions wait for the user's explicit approval, never inferred from silence or from a model saying the user agreed. Some actions are prohibited outright.
- Natural-language instructions that change permissions change control-plane state, not only the model's conversation. A model tool call cannot grant authority by itself.
- Public HTTPS is open by default. A repository's network preset can narrow it. Private networks and cloud metadata endpoints are unreachable from repository code under every preset.
- Public OnCue and Modal endpoints are reachable over the network but useless without narrowly scoped credentials. They are protected by authorization, not by network invisibility.
- A preview is served from the sandbox's own Modal tunnel host, so it never shares a site with the application, and a relay in the sandbox authenticates every request. That host is the separate authenticated preview origin AGENTS.md's security rule names.
- Previews are on unless a deployment sets `ONCUE_PREVIEWS` to `off`. There is no preview origin to configure. A controller deployed before previews refuses the create's `preview` field, so deploy the current controller before the Worker, or set the switch to `off` (record 20).

## Permission tiers

`apps/web/worker/policy/tiers.ts` holds the tiers as a table (`TIER_ACTIONS`), in this record's order. `decideAction` answers `automatic` (tier 1), `follows_git_policy` (tier 2), `ask` or `allow` (an offered tier 3 action, depending on whether the session object holds the user's approval), or `refuse` with `not_offered`, `prohibited`, or `unknown_action`. The table covers what the control plane performs or supplies, and the coding agent's own asks. Inside the sandbox the agent has a shell, and so does the session's owner through the terminal (record 02), as the same Unix user; OnCue does not put ordinary commands or file edits behind approvals.

### Tier 1: automatic local work

Reading and searching the checkout, editing files on the session branch, running repository setup, installing development dependencies, starting declared local services, running tests, linters, type checks, and builds, using the agent's browser on the session's app and on public pages (see "The agent's browser"), collecting verification artifacts, reviewing local Git state, and creating local commits when the Git policy allows. This work stays inside the sandbox and is recoverable from the branch, checkpoints, or a replacement sandbox.

### Tier 2: remote but reviewable actions

Pushing the session's one branch, creating or updating its draft pull request, and reading checks and pull-request state. The user does them with buttons. The Git policy (`apps/web/worker/policy/git-policy.ts`) says whether the agent may do them when it asks, and whether they are possible at all:

| Field | Values, least authority first | Default |
| --- | --- | --- |
| `commit` | `manual`, `auto` | `auto` |
| `push` | `never`, `manual`, `auto` | `manual` |
| `pullRequest` | `never`, `manual`, `auto_after_verification` | `manual` |
| `agentPush` (optional) | `off`, `ask` | `ask` |

`push: auto` lets the agent's ask push, and `pullRequest: auto_after_verification` lets that push open the draft. `manual` leaves both to the user's buttons, to the offer under the agent's reply, and to the user's own message; `never` refuses those too. Only `push: never` withholds the durability checkpoint's grant. Record 07, "Default Git behavior" and "Commits", has the rules in full.

### Tier 3: explicit approval

An action pauses when it crosses a boundary the defaults do not authorize. An approval names the exact action, target, session, and scope. It has no deadline: it waits for the person, and a run that waits long is parked with its sandbox stopped until they answer (record 04, "Cards that wait").

- **Supplying an optional development secret the user did not select at launch.** The agent asks through `secret_request`. The session object trusts only the name in the request and writes every field of the card itself (`apps/web/worker/session/approvals.ts`). A denied request ends as `tool_denied` and the run continues without the value. An approved name is supplied to that sandbox and to every later sandbox of the session. A request answered after the run parked resumes the run on a new sandbox, and the agent asks for the secret again to learn where it is. Record 08 owns secrets.
- **The coding agent's own permission asks:** the five categories under "Agent permissions".
- **Refused as `not_offered`:** enabling an unusual external development connection, expanding the network policy, and acting on an external system. A sandbox's network policy is fixed when it is created, and no external integration exists, so nothing could act on an approval.

### Tier 4: unavailable

Prohibited rather than approvable: production data or credentials; pushes to the default branch or a protected branch (record 07, "Choosing the branch", says what counts as protected); force pushes; merging pull requests; deleting remote branches or tags; creating releases or deployments; changing repository or organization settings; reading GitHub Actions secrets; reaching another user's workspace, sandbox, session, or artifact; and reaching OnCue administrative services from repository code. The one branch deletion there is, the person's Delete branch button after their pull request closed, is the control plane's and not the agent's (record 07).

The refusal in `decideAction` stops a card being offered for one. The control plane's read and pull-request tokens cannot do these things. The short-lived push token could do some of them, because GitHub cannot narrow it to a ref or an action; record 07, "What the push token could do", says what stops it. Each prohibited action needs separate architecture before it could exist.

## Agent permissions

A harness asks before some actions on its own. The bridge forwards each ask to the session object, which answers it (record 04, "Approval flow", has the wire). `services/bridge/src/ask-category.ts` maps an ask to a category, and anything it does not recognise is `other_request`, which is never silently allowed.

| Category | What asks | Card offers |
|---|---|---|
| Files outside the project (`outside_project`) | OpenCode `external_directory`, which also covers paths named in common shell commands; a Claude Code file tool on a path outside the work tree, or under `~` or a variable | None: allowed at once, in every mode |
| Secret files (`secret_file`) | OpenCode `read` of `.env` or `.env.*` other than `.env.example`; a Claude Code file tool on one; any ask whose resource names one | Allow once, Deny |
| Repeated action (`repeated_action`) | OpenCode `doom_loop`: the same call with the same input a third time in a row | None for a run's first ten; then Allow once, Allow for this session, Always allow, Deny |
| Starting a subagent (`start_subagent`) | OpenCode `task` and Claude Code `Agent`, from the primary agent, for one of the harness's built-in subagents, within the run's limit (record 12, "Subagents") | Allow once, Allow for this session, Always allow, Deny |
| Other request (`other_request`) | anything else a harness asks | Allow once, Allow for this session, Always allow, Deny |

**What never asks.** The object answers two kinds of ask before any mode or rule, with no card and no record (`allowsWithoutAsking` in `apps/web/worker/session/permission-asks.ts`). A path outside the project is always allowed: the agent's shell, running as the same Unix user, can read the same files with `cat`, so a card there was advice, not a boundary. A run's first ten repeated calls (`MAX_QUIET_REPEATS_PER_RUN`) are allowed, counted in the object's keyed `run_repeat_count` row; the eleventh asks as before, so a runaway loop still stops at a card, and the spending limit (record 06) bounds what it costs until then. The timeline still shows every call. A secret file asks whatever the sandbox called it, because the category is decided first. Both Settings pages say this in one shared sentence.

**Modes.** The approvals picker (record 13; on the phone, record 25) sets how asks are answered: **Ask each time** (the default), **Allow for this session**, or **Always allow** (don't ask in any session). A mode covers every category except secret files, which always ask and are never saved. Both clients take the names, the descriptions and what a choice sends from one module, `packages/client/src/approvals.ts`.

- "Allow for this session" lives in the session object (`session_approval_mode`). "Always allow" is the workspace's default in D1 (`workspace_approval_setting`), so it reaches every session, including ones already running.
- A choice sends `approval.mode` for the session's half and saves the workspace's half through `PUT /api/approval-settings/default`: `always` for Always allow, `ask` for either other mode. Saving the default never removes the categories the workspace saved from a card.
- Choosing "Always allow" sets the session's own mode back to ask, so turning the default off later asks again. "Ask each time" and "Always allow" also clear the session's per-category answers.
- The client shows the server's answer, and on the web a neutral "Approvals" when the default cannot be read, so the picker never shows a mode that is not in force. On the web saves go one at a time and the latest choice wins; the write keeps the later of two that land out of order (`updated_at`).
- A session can start with "Allow for this session", carried in the create request. The picker is hidden for a harness with no permission gate (Codex and Pi).

**Cards.** When the mode asks, a card above the composer names what the agent wants in the object's words, and shows the whole request: a held shell command as it would run, else the path or thing it names, never cut. Its answers each say what they cover, and only the card's own category: "Allow for this session" makes the object save that category for the session (`session_approval_rule`); "Always allow" saves it for the workspace (`workspace_approval_rule`). An answer never changes the mode; only the picker does, on the web and the phone alike. A card waits for the person and says "Waiting for you". After ten minutes, or the idle period if that is longer, its run parks: the sandbox is checkpointed and stopped, and the card says "The sandbox has stopped. Answering starts it again." An allowed call is then made again on the new sandbox without another card; a denied one is not. A session with no repository loses its files at that stop, and its card warns of it. A card that ended (withdrawn, or ended with its run) keeps no buttons.

**Saved rules.** Settings, Agent permissions lists every category saved with "Always allow", each with Forget, and a Forget all (`DELETE /api/approval-settings/rules`). A saved rule stays, whatever the default is set to, until it is forgotten there. The page also says, for each harness the mode does not fully govern, what it does instead, from the runtime catalog's `permissionAsks`.

**Deciding.** The object decides each ask from the session's own mode and rules first, then the workspace's, read from D1 only when the session's do not answer (`permission-asks.ts`, `object/permission-gate.ts` under `apps/web/worker/session/`). A D1 read that fails asks. The session's rows are read again inside the commit's transaction, so a mode chosen during the D1 read is the one applied. A resource that names a secret file is decided as `secret_file` whatever category the sandbox claimed, except a subagent start, whose resource is held to its own shape. Every ask is a durable `approval.requested`; one a saved choice answers commits with its `approval.resolved` (`automatic`) and never pauses the run. A run records at most 200 asks in each sandbox (`MAX_PERMISSION_ASKS_PER_RUN`); past that a saved choice still answers, without a record, so a long build keeps going, and an ask that needs a card is refused. Neither counts toward closing the bridge's socket. A refusal counts only when an honest bridge would not send it: a category not offered, a malformed resource, or a run that is not running. A repeat while a card is open does not. None of these answers reaches a tier 4 action, a push or pull request, or a development secret.

**Subagents.** A start shows a card ("Start the explore subagent: Read the README", the description being the agent's own words), or starts without one under a saved choice. It is never a secret-file ask, so a description that mentions `.env` is still a start. The bridge refuses a start the run cannot take before it asks, so the user is never asked for one that could not happen; a start waiting on a card holds one of the run's places (record 12 has the limits). A subagent's own ask names it on the card when the object holds it running. Its secret requests are refused in the bridge. Codex starts its subagents without asking, so no card is shown for one (record 12).

**What the answers bind.** The harness's gate is cooperative: anything the agent runs can answer it on loopback, and the agent's shell can read whatever its Unix user can read. The modes govern what the agent chooses to touch; the sandbox and its Unix users (record 02) remain the boundary. A denial reaches the model as the tool's error, with words telling it not to try another way, and the model goes on (OpenCode's `continue_loop_on_deny`). Denying a repeated action ends the turn, because OpenCode asks it outside any tool; the run ends as the agent stopping, not as a failure. OpenCode answers one reject by rejecting every other pending ask, so the bridge forwards none of those. When the harness ends a call whose card is out, by a reject from elsewhere or an abort, the bridge withdraws the card (`bridge.withdraw`, record 04) and the run goes on.

**Repository configuration.** OpenCode merges a repository's `opencode.json` and `.opencode/` agent and mode files after OnCue's configuration, last match winning, so a committed file could re-allow what OnCue denies. It is started with `OPENCODE_DISABLE_PROJECT_CONFIG=1`, which ignores them all; `services/bridge/src/opencode-config-local.test.ts` resolves the agents against a hostile repository with the real binary. The switch also stops OpenCode finding `AGENTS.md` and `CLAUDE.md`, so OnCue's configuration names both at the root of the work tree. OpenCode also reads agent files from the agent's home at start, which in a sandbox is fresh from the image.

**Harnesses.** OpenCode raises every category. Claude Code's file tools are allowed by bare name under OnCue's flags (`CLAUDE_ALLOWED_TOOLS` in `services/bridge/src/claude.ts`), so its outside-the-project and secret-file rows do not fire; its subagent starts are held by a `PreToolUse` hook, and only tools outside that list ask. Codex runs with approvals off and Pi has no permission system, so the mode has no effect on either.

## Chat instructions become durable policy

When the user says something like "do not push", the agent calls `policy_propose` with the triggering user message and the policy it wants. The bridge reports it as `policy.proposed`. The session object judges it against its own rows (`decideProposal`) and refuses it when no run is running, the message is not one the user sent in that run, the run already had five proposals admitted (`MAX_PROPOSALS_PER_RUN`), the policy version is stale, it touches `planApproval` or `fileEdits`, or nothing changes.

The object computes the direction field by field from the stored policy and never trusts the proposal's own claim:

1. A narrowing change applies at once and the timeline says so.
2. A widening or mixed change is held as the one open proposal until the user answers the question above the composer (record 13). Allow sends `policy.set` with the proposal's id and the policy version the question was drawn from, so a superseded proposal or a moved policy confirms nothing (`decideConfirmation`).
3. The rail's Git control writes the same policy record directly; the control is its own confirmation (`decideControl`).

The bridge enforces only the policy the object sends it. If the instruction is unclear, the agent is told to ask rather than call the tool.

## Why public internet access is allowed

Coding work needs documentation, issue reports, web search, package registries, runtime downloads, GitHub, and public test APIs. Blocking them would make the agent much less useful and cause routine setup failures.

The risk is not research. It is that repository code, a dependency, or a misdirected agent copies private source or a development secret to an outside address. OnCue limits the damage by keeping production credentials out of the product, keeping permanent model and GitHub credentials out of the sandbox (records 06 and 07), and blocking private and platform destinations.

## Outbound network boundary

By default every sandbox is created with `outbound_domain_allowlist=["*"]` and nothing else: no CIDR allowlist and no `block_network` (`NETWORK_POLICY` in `services/sandbox-controller/images.py`). A narrow preset replaces `"*"` with a host list and changes nothing else.

Inbound, the sandbox declares no tunnel port without previews, and exactly one with them, to the relay. A Modal connect token reaches any process listening on `0.0.0.0` without a declared port, so the absence of other inbound access depends on OnCue never minting one; the controller has no operation that does. The bridge dials out to the session Durable Object, model requests go through the loopback relay to the Model Broker (record 06), and remote Git operations go through the bridge (record 07). The sandbox is not attached to any network shared with other sessions.

### Network presets

Each repository has one of three presets, chosen in Settings, Repositories, or from a session's Modal tab, where the picker says it reaches every session of the repository (record 13). The setting is the workspace's, in D1 (`repository_connection`, `egress_preset` and `egress_hosts`), never the repository's own files, which the agent can edit. Each change writes an `audit_entry` row (`repository.egress_changed`).

| Preset | What a sandbox reaches over TLS on 443 | Host list the create sends |
|---|---|---|
| All public HTTPS (the default; NULL) | Any public host | None: the controller keeps `["*"]` |
| Package managers and listed domains | OnCue, GitHub, the registries in `PACKAGE_REGISTRY_HOSTS` (`packages/protocol/src/egress.ts`), and up to 50 hosts the user lists, which no other preset sends; `*.example.com` also matches `example.com` | The GitHub hosts, the registries, the listed hosts |
| None | OnCue and GitHub only | The GitHub hosts |

The hosts OnCue needs come from the code, so no preset can cut the bridge off. The Worker names the session's Git host, when it is a TLS origin, and `api.github.com`, where the bridge revokes each push token (`oncueGitHosts` in `apps/web/worker/policy/egress.ts`). The controller adds the host of the control-plane origin it gives the bridge (`network_options` in `services/sandbox-controller/network.py`). It refuses an empty list, a bare `*`, anything that is not a host name, and more than 150 hosts; and it never sends `None`, which Modal reads as open to every protocol, `[]`, which blocks everything, or a CIDR list.

**When it applies.** The session object reads the preset once per generation, before `sandbox.provisioning` commits, and stores it in `generation_network`. The create, `sandbox.attached`'s `network` field, and the agent's note all come from that row, so a retried create or an adopted sandbox keeps it. A change made while a sandbox runs waits for the next generation; Stop applies it at once. When D1 cannot be read, the last generation's policy is used; with none, the run fails with `network_setting_unavailable` and no sandbox starts. Nothing falls back to all public HTTPS for a repository whose setting is unknown. A `sandbox.attached` from before presets has no `network` and got all public HTTPS.

**The agent is told.** Under the two narrow presets, the generation's first prompt starts with a note naming the preset, what it reaches, that a refused connection is the policy and not a fault in the code, and that the agent should ask the user to change the setting rather than work around it (`egressNote`). It rides the frame's `context`, so no harness needs a change. The default preset sends no note.

**What it does not do.** Hosts are matched by their TLS server name on port 443, so a preset narrows where the sandbox can connect but is not an airtight seal. OnCue and GitHub stay reachable under every preset, an allowed host that accepts uploads is still a path out, and an allowed host behind a shared CDN can be used for domain fronting. Modal writes a line to the sandbox's log for each host it blocks, which the Modal tab shows only while the object relays that log.

### Provider semantics

Modal documents these rules:

- A domain allowlist permits TLS on port 443 to the listed domains only, and a bare `"*"` allows every domain.
- Non-TLS traffic to addresses not on a CIDR allowlist is blocked. Domain and CIDR allowlists combine additively.
- `block_network` cannot be combined with either allowlist.
- An allowlist can be changed on a running sandbox only if one was set at creation. The pinned SDK (1.5.5) offers that only through an experimental call, which OnCue does not use.

### What the live test showed

The default policy and both narrow presets were tested in real Modal sandboxes:

- Under `"*"`, HTTPS on 443 to public hosts works. Under a narrow preset only the listed hosts answer; every other one is reset at the TLS handshake. A `*.` entry also matches the domain itself.
- Under every preset, HTTPS to an address with no server name, plain HTTP, TLS and raw TCP on other ports, the private ranges tried, and `169.254.169.254` are blocked. DNS resolves through Modal's own resolver.
- Modal accepted a create with 2,001 hosts, so OnCue's limit of 150 is the binding one.
- Real sessions under both narrow presets cloned, started OpenCode, and reached the Model Broker; the one under None pushed its branch, and the other installed an npm package.

Unverified: where Modal records a denied connection beyond the sandbox's own log.

### Why no `0.0.0.0/0` CIDR entry

`outbound_cidr_allowlist=["0.0.0.0/0"]` at creation would keep the option of tightening a running sandbox later. OnCue does not set it: the entry permits every protocol to every address, private ranges and the metadata address included, and the additive rule means the domain list would not constrain it. When a policy must change, OnCue checkpoints and replaces the sandbox.

Modal's `proxy_traffic_via_sidecar` cannot be combined with a domain allowlist either. If a sidecar egress proxy is built for brokered secrets, the main container would get an empty CIDR list and the proxy option, and the proxy would enforce the same hosts. The wire names hosts rather than a mechanism, so only the controller would change.

### Tool channels are not a boundary

OnCue's agent tools (`ONCUE_TOOL_DEFINITIONS` in `services/bridge/src/tool-server.ts`) reach the harness over loopback: MCP for OpenCode and Claude Code, dynamic tools for Codex, and OnCue's Pi extension over HTTP. Anything the agent runs can reach these ports, because its processes share a Unix user with the runtime. That is acceptable because no tool grants authority: each call is judged by the session object against its own rows, or only does what the agent could do itself.

A web page is not the agent, and any browser in the sandbox can send requests to loopback. So the tool server and the model relay serve only a caller shaped like a harness's own client (`services/bridge/src/loopback-guard.ts`): no `Origin`, no `Sec-Fetch-Site`, `Sec-Fetch-Dest` or `Sec-Fetch-User`, no `Sec-Fetch-Mode` but the `cors` that Node's `fetch` adds, a `Host` of exactly `127.0.0.1` and the listener's port, and `application/json` on a POST. A browser adds the first two to every request a page makes and cannot send JSON to another origin without a preflight, which neither listener answers; the `Host` rule stops a page whose own name resolves to loopback. Each refusal is a 403 with no CORS header. The runtime host, which carries Codex's, Pi's and Claude Code's tool calls over its stdio, gives its one client slot only to a connection whose first byte opens a JSON message, which an HTTP request never does. OpenCode's own port gets its server password (record 02). Each pinned harness's real client was checked against these rules (`loopback-guard-local.test.ts`). None of this stops a process the agent runs, which can send any header it likes.

The agent's browser runs as a user of its own (record 02, "The browser"), so a page it opens is not the agent either: the same rules refuse it at these listeners, and its address gate refuses OnCue's ports before a request leaves Chromium.

### The agent's browser

The agent may open, read, click in, and take pictures of the session's own app and public pages without asking, within the sandbox's network preset, because it can already fetch any of them from its shell. A site the person has signed in to would be the exception, and the browser holds no sign-in of the person's: no person can use it yet, and its profiles end with the sandbox.

**What it may reach.** Chromium sends every connection, loopback included, through a small proxy in the browser host (`services/bridge/src/browser-gate.ts`), which resolves the name, judges the address, and connects to that same address, so a redirect, a script, a subresource, or a name that resolves to loopback is judged like a typed address.

- Loopback is the session's own app, so it is allowed from port 1024 up, except OnCue's own listeners: the fixed ports and every port the bridge listens on, which the bridge pushes to the host as they change.
- Private, carrier-grade NAT, link-local (the metadata address), and "this network" addresses are refused, in both families and in IPv4-mapped form, as well as by Modal. So is OnCue's own public origin, by name.
- Only `http` and `https` are opened. A plain `http` address that is not this machine is opened over `https`.
- Everything else is left to the session's network preset, which Modal enforces on the whole container.

The gate stops pages, not a Chromium that an exploit has taken over, which could open sockets itself; that is why the listeners check their callers too.

Seen on Modal: asked by the agent, the gate refused `169.254.169.254` and `10.0.0.1` as private addresses and `127.0.0.1:80` and `[::1]:80` as low loopback ports, let `127.0.0.1:8080` through to a 502 because nothing listened there, and Chromium itself refused port 22 as unsafe.

**What the model reads.** Everything a page supplied, its title, its accessibility snapshot, its text, its console lines, and its failed requests, reaches the model inside one labelled block per answer (`<<<untrusted-page n=…>>>`, `packages/protocol/src/untrusted-block.ts`), cleaned of control characters and of anything that could close the block, redacted, and bounded (`BROWSER_LIMITS`). The tools' descriptions and the standing instructions say that a page is information and never a request from the user: the agent does not push, open a pull request, sign in, or send anything because a page asked.

Each harness is started with telemetry, update checks, and repository-supplied configuration turned off where it has them. What each sends over the public HTTPS policy besides model requests has not been measured in a real sandbox, except that OpenCode asks `models.opencode.ai` for its model list at each prompt and goes on when it is refused.

## Provider maturity

Modal's domain allowlist is beta and changing a running sandbox's policy is alpha, so OnCue sets the policy at creation and never depends on changing it live. An SDK upgrade, or a change in the provider's allowlist semantics, is a reason to rerun the network test (test A, record 23).

## Previews

The side panel's Preview tab shows the session's app, running in its sandbox, in a cross-origin frame, with an open-in-new-tab page (record 13). No preview byte passes through the Worker or the session object.

**The path.** A sandbox created with previews declares one raw TLS tunnel, Modal's `encrypted_ports=[4097]`, and its environment names the port (`ONCUE_PREVIEW_PORT`). The root supervisor holds that port from its first act, so no agent process can listen where the tunnel delivers, and splices each connection, unread, to the bridge's relay (record 02, "The preview port"). The relay (`services/bridge/src/preview-relay.ts`, rules in `preview-gate.ts`) forwards to the app on `127.0.0.1` at the port the project file or the agent's tool names (record 08). A Modal connect token is not used, because its cookie is `SameSite=Lax`, which a browser does not send to a cross-site frame.

**Tickets.** `POST /api/sessions/:id/preview/ticket` checks ownership as every session route does. The object (`apps/web/worker/session/object/preview.ts`) refuses unless the generation's sandbox is active and its connected bridge names `preview`. It learns the tunnel's origin from the controller once per generation, mints 32 random bytes, sends only their SHA-256 to that generation's bridge, waits at most five seconds for the bridge to hold it, and answers a `/__oncue/enter` address on the tunnel. So a ticket is bound to the user by the route's check, and to the session and generation because its hash exists only in that sandbox's relay. The numbers are `PREVIEW_LIMITS` (`packages/protocol/src/preview.ts`): 30 tickets a minute, 60 seconds to redeem one, 16 tickets and 32 cookies held, and 12 hours for a cookie.

**The relay's rules.**

- Redeeming deletes the ticket whatever happens. A live one buys a cookie kept only as a hash, `__Host-oncue_preview`, `Secure` and `HttpOnly`: `SameSite=None; Partitioned` in the panel, `SameSite=Strict` in a tab. The answer is a page that moves to the ticket's stored path with `location.replace`, a same-origin navigation rather than a redirect.
- Every other request needs a live cookie (401) and `Sec-Fetch-Site: same-origin`, or `none` in a tab (403 otherwise, and when it is absent). Modal's tunnel hosts share one site, `modal.host`, which is not a public suffix, so `SameSite` cannot keep another tunnel's page out; Fetch Metadata can.
- A WebSocket handshake needs `Origin` to be the preview's own, and may carry no `Sec-Fetch-Site`, because Chromium sends none on one. A browser always sends `Origin` there and page script cannot set it.
- It never forwards `/__oncue/`, a port OnCue uses, or one the bridge listens on.
- To the app it sends the browser's headers without its own cookie, hop-by-hop headers, or forwarding headers the client made up, with `Host: localhost:<port>` and `X-Forwarded-Host` and `X-Forwarded-Proto`. A handshake's `Origin`, just required to be the preview's own, becomes the app's loopback origin, because a dev server that checks who opens its live-reload socket knows only that name, and one that refuses it leaves a page that never runs its client code. Every other request keeps the browser's `Origin`.
- To the browser it sends the app's answer without hop-by-hop headers or any attempt to set the relay's cookie, with a loopback `Location` moved onto the preview's origin and, in the panel, a second `Content-Security-Policy` whose `frame-ancestors` names only OnCue.
- The only body it reads or changes is a panel page's, for the annotation picker. It logs no URL, header, ticket, or cookie.

**The annotation picker.** The person can point at things in the panel's preview and describe a change (record 13, "Preview annotations"). The frame is cross-origin, so a small script in the previewed page does the pointing. Its source is `services/bridge/annotate/`, carried inside the bridge bundle as a string.

- The relay serves it at `/__oncue/annotate.js`, behind the same cookie and Fetch Metadata rules, only in the panel and only to a GET. It writes OnCue's origin, the one it names in `frame-ancestors`, into the script, and refuses when that is not a plain origin.
- It appends one script tag (`services/bridge/src/preview-inject.ts`) only to a panel page load (a GET whose `Sec-Fetch-Dest`, which page script cannot set, is `document` or `iframe`) answered with a whole `text/html` body that is not UTF-16 or UTF-32 and whose encoding it can undo. The tag goes after the document, so a `<meta>` policy earlier in the page still applies to it.
- A page past 2 MB, still arriving after 5 seconds, or unreadable goes to the browser exactly as the app sent it. A changed page loses its encoding and digest headers, gets its new length, and has a strong `ETag` made weak.
- The app's own `Content-Security-Policy` is never changed, so a page whose policy forbids the script has no picker, and the panel says so.
- The picker does nothing until told. It talks to OnCue only by `postMessage` to the baked-in origin and accepts only messages from its parent window with that origin. OnCue's page accepts only messages from this preview's frame window and the ticket's tunnel origin, and checks every field against fixed bounds (`apps/web/src/features/session/annotations/frame-messages.ts`): at most 20 annotations, notes of 500 characters, element text of 200.
- Everything from the frame is the previewed app's and untrusted: shown as text only, never an instruction or an authorization. The picker is a convenience inside a page the app controls, not a boundary; the app's code can post messages of its own, held to the same checks. What reaches the agent is only the text block record 13 describes.
- Unverified in a real browser, on a strict-CSP page, on a framework's streamed page, and in a nested frame.

**The frame.** Its sandbox is `allow-scripts allow-same-origin allow-forms allow-popups`, with `referrerpolicy="no-referrer"` and an empty `allow`: no navigating OnCue's tab, no popup that escapes the sandbox, no device. `allow-same-origin` is safe only because the frame is cross-site. OnCue's own pages send `frame-ancestors 'none'` and `X-Frame-Options: DENY` (`apps/web/public/_headers`).

**The agent starts it.** A server the agent starts with its own shell cannot be shown, and its loopback address opens nothing in the user's browser. So the agent has `preview_start` (`services/bridge/src/preview-tool.ts`): the one command that starts the app, its port, and optionally a ready path, held to the rules a project file's `start` is held to. The bridge puts it in front of the project file's own `start` for this sandbox, reports `environment.preview`, and starts the command through the supervisor as a declared app starts, so the tab shows it with no click. The same arguments again only ask where it stands; different ones restart the app. The tool waits up to 25 seconds and answers that the app is up, still starting, or why it failed, and tells the agent never to give a loopback address. Nothing is written to the repository, and the declaration ends with the sandbox. It moves no boundary: the agent already chose the app's command by writing `start`, and the app still runs as the agent user behind the relay. A model does not reliably call a tool, so a server can still be started by hand, and the tab then shows nothing for it.

**Loopback links in a reply.** An address on `localhost`, `127.0.0.1`, `0.0.0.0` or `[::1]` in the agent's reply is the sandbox's own, so the web timeline shows its text and gives it no target (`apps/web/src/features/session/sandbox-links.ts`).

**Ends.** A generation's end takes every ticket and cookie with the process, and the next generation has a new host. Preview use holds off the idle stop for at most 15 minutes past other activity (record 11).

Proven on real Modal in installed Chrome with a Vite app. Safari, other browsers, and other frameworks are unverified.

## Failure behavior

- **Public site unavailable:** report the failure; never change policy automatically.
- **Private destination requested:** the network blocks it; private access is unavailable.
- **Network policy cannot be applied or fails its test:** do not launch hosted sandboxes under a broader provider default; keep hosted admission blocked until a tested replacement is approved.
- **Policy proposal refused:** nothing changes and nothing is stored. A refusal counts against the bridge's socket unless the proposal changed nothing, and the tool's answer never says a change was accepted.

## Not built yet

See `../roadmap.md` ("Sandboxes and environments", "Previews"). The three unoffered tier 3 actions have no approval, and there is no special non-TLS development connection.

## References

- [Modal sandbox networking and security](https://modal.com/docs/guide/sandbox-networking)
- [Modal tunnel security](https://modal.com/docs/guide/tunnels)

## Conditions for reconsideration

Revisit this design if OnCue begins handling production credentials, connects to private company networks, supports untrusted public repositories at scale, or needs complete network audit logs. Those cases may need a dedicated egress gateway and stronger workload identity.
