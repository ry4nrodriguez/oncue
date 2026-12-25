# Agent runtime and event protocol

**Status:** Approved foundation

## Purpose

A coding harness runs the agent loop inside the sandbox. The platform has to observe that work, keep its important history, enforce approvals, and stay free to change harnesses. A bridge in the sandbox translates each harness's own activity into one typed protocol (`packages/protocol/src/`) that the session Durable Object validates, orders, stores, and broadcasts.

The protocol is OnCue's own, not a universal agent standard. It carries what the product needs and a bounded runtime-specific payload for debugging.

## Components

### The harness

The harness (OpenCode by default) runs the model conversation, chooses and invokes coding tools, reads and edits files, and runs commands with whatever authority the sandbox gives the agent's Unix user. It reaches the model only through the Model Broker's loopback relay (record 06). It owns no identity, permission, durable storage, or policy decision. One run has one primary agent (record 12).

### The sandbox bridge

The bridge (`services/bridge/src/`) runs as its own Unix user. It starts the harness through the root supervisor, holds the session's credentials, translates commands into harness requests and harness output into protocol events, sends heartbeats, redacts known secret values, uploads large output as artifacts, holds a tool call while an approval is open, and reports exits and boot failures. It makes no product decisions.

Its behaviour is one pure reducer, `step` in `agent.ts`, over a closed set of inputs (a frame from the object, a harness event, a process exit, a relay failure, an effect's result); the interpreter in `agent-io.ts` performs the effects it returns. Nothing that decides awaits, so concurrent inputs apply one at a time in arrival order.

Every event about a conversation names it (OpenCode's session, Codex's thread, Claude Code's task), so the bridge tells the primary agent's events from a subagent's (`subagents.ts`; record 12, "Subagents"). An event from a conversation that is neither is dropped, except in a harness that holds no start (Codex), where it is a subagent of an earlier run working again and is aborted.

`normalize.ts` maps harness events to protocol drafts with two tables. `EVENT_TABLE` drops known kinds that mean nothing to the protocol and all reasoning parts, and turns an unknown kind into ephemeral `tool.output` under one synthetic "Unmapped runtime events" call per run. `TOOL_PART_TRANSITIONS` is total over (what the timeline was told, what the harness says now), so a result never lands without its `tool.requested` and `tool.started`. Every `message.started` gets a `message.completed`, synthesised if the turn ends without one.

### Token reports

`message.completed` carries the harness's token report as `usage` (`tokenUsage` in `packages/protocol/src/schema.ts`):

- `usedTokens` is the conversation's size after the message: the last model call's whole input (uncached, read from the prompt cache, and written to it) plus what that call wrote, reasoning included. `maxTokens` is the run's model's window from the catalog.
- `inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, and `reasoningTokens` split it, each kind counted once. `spent` sums every call the message accounts for and is left out when that is the last call alone.
- `prompt` carries the Model Broker's exact counts of the last call's system prompt, the harness's tools, and OnCue's tools (record 06, "Prompt counts"), or `promptStatus` says why not.
- `compactsAtTokens` is the size at which the harness compacts on its own, where its rule was read from its source. Only OpenCode's was (`openCodeAutoCompactAt` in `opencode.ts`, from its `overflow.ts` at the pinned version): where the grant carries an input limit, OnCue sets `limit.input` to it and OpenCode compacts at that limit less the smaller of 20,000 and the output it reserves; otherwise at the window less the output it reserves, `min(limit.output, 32,000)`. It holds because OnCue's configuration sets no `compaction`.

All but `usedTokens` and `maxTokens` are optional, and an event written before the split has only `inputTokens` and `outputTokens`, with `usedTokens` as their sum. Nothing writes the lifecycle events' `usage` yet.

Each parser counts the kinds once: OpenCode already does, Claude Code and Pi count the cache apart from input, and Codex counts cached and cache-write tokens inside input and reasoning inside output, so its parser takes them out. A report with every count zero, which OpenCode puts on a message aborted before its call answered, is no reading and leaves `usage` null.

Codex reports a call's tokens (`thread/tokenUsage/updated`) after its message, so the normalizer holds that `message.completed` until the report, the end of the turn, or the start of any other item, whichever comes first. A message released early carries no tokens and leaves the report to the next message without its own, so a model call that ended in a tool call is spent by the next message.

The broker's counts reach the bridge as the `x-oncue-prompt-tokens` header on its answer to an agent's call, keyed by the first 16 hex characters of the prompt's hash. The relay reads and drops the header (`readPromptCounts` in `relay.ts`) and reports every successful call, header or not, to the normalizer. The normalizer remembers counts by key for the run (at most 16 prompts, `PROMPT_MEMORY_LIMIT`), so a later `pending` for a prompt it has seen counted is still exact; the next `message.completed` carries the reading, which is then cleared, so a message whose call had no header carries none. Counts that would not fit inside the size are left out.

A Claude Code subagent's answers are the one case where the harness's own report is not enough. Claude Code streams only the primary agent's answers; a subagent's arrive as whole `assistant` lines, with no line that ends an answer and a `usage` whose output count is a placeholder. So:

- `claude-wire.ts` ends a subagent's answer itself: when its tool results arrive, when its next answer starts, or when the subagent ends.
- It completes the answer with the provider's own count, which the relay reads off the model stream and hands to the client by the answer's id (record 06, "The relay"; `noteAnswerUsage` in `runtime.ts`).
- When the next answer or the subagent's end comes before that count, the `Agent` call's own `usage` stands in for the subagent's last answer and the line's `usage` for any other, and the bridge logs that the output count is a placeholder.
- A subagent's last answer is completed before its `Agent` call settles, so `agent.completed` carries the whole total.

### Runtime adapters

Each harness sits behind a runtime adapter (`runtime.ts`). Its pure half, `RuntimePlan` (pinned version, providers, port, a `profile` of facts shared code branches on, `planSpawn`, `toolCategory`, and `presentToolName`), is what the reducer calls. One profile fact is `modelSwitch`: `per_prompt` for a harness whose running process takes another model on its next prompt (OpenCode), `none` for one that keeps the model it started on. `promptableModels` gives the models a process was started for. Its I/O half, `RuntimeClient` (`health`, `prompt`, `abort`, `replyHeld`, `replyQuestion`, OpenCode's `pendingQuestions`, and one `subscribe` stream), is what the interpreter calls. Each client's parser produces `RuntimeEvent`, the bridge's one intermediate vocabulary, so nothing above the adapter reads a harness's own shapes. `runtimes.ts` is the registry of adapters; `RUNTIME_CATALOG` in `packages/protocol/src/runtimes.ts` is the list the bridge, the object, and the browser share, built from the harness definitions (record 02, "Harnesses").

Stdio harnesses run under the runtime host (record 02, "Harnesses"). OnCue's agent tools are one list, `ONCUE_TOOL_DEFINITIONS` in `tool-server.ts`: `policy_propose`, `pull_request_describe`, `git_commit`, `git_push`, `run_checks`, `preview_start`, `secret_request`, and `branch_rename`. The bridge answers them all, and they reach each harness through its own channel.

| Harness | Providers | Control | Tools reach it by |
|---|---|---|---|
| OpenCode (`opencode.ts`) | Anthropic, OpenAI, Google, xAI, Meta | HTTP on loopback | MCP from the tool server; OpenCode's permission gate holds `secret_request` and its own asks (record 09, "Agent permissions") |
| Codex (`codex.ts`, `codex-client.ts`, `codex-wire.ts`) | OpenAI (Responses API only) | JSON-RPC to the app-server under the runtime host | Dynamic tools answered by the bridge, which holds `secret_request` itself. Codex offers them through its "code mode" `exec` tool, not as top-level tools |
| Pi (`pi.ts`, `pi-client.ts`, `pi-wire.ts`, `pi-extension.ts`) | Anthropic, OpenAI, Google, xAI, Meta | JSON lines to RPC mode under the runtime host | OnCue's Pi extension registers the relay as the provider, forwards the tools, and holds `secret_request` through Pi's extension UI protocol |
| Claude Code (`claude.ts`, `claude-client.ts`, `claude-wire.ts`) | Anthropic | stream-json with the Agent SDK's control protocol (`initialize`, `interrupt`, `set_model`), without the SDK | MCP from the tool server; every `can_use_tool` prompt comes to the bridge, which holds `secret_request` and forwards the rest as permission asks |
| Any ACP harness (`acp/`, one entry in `acp/harnesses.ts`) | Its definition's | The Agent Client Protocol under the runtime host | HTTP MCP from the tool server, named on every session; the agent's `session/request_permission` holds a call, and its elicitation forms become questions where its definition says so |
| Antigravity (`acp/antigravity.ts`) | Google (the Gemini API) | `agy acp --disable-telemetry --process-per-session` on the ACP adapter | As any ACP harness, with its elicitation forms taken |

The ACP adapter speaks protocol version 1, built against schema release 1.22.0 (2026-11-23). It is held to a scripted ACP agent (`acp/scripted-agent.ts`), in the tests' process and as a real child of the runtime host. Its one harness is Antigravity, defined from its 1.5.22 documentation and changelog and pinned at 1.5.23, the only build Google's installer manifest serves. It is installed in an image whose operator names it (record 02, "Harnesses in the image"), and as the agent user in a real sandbox it answered ACP `initialize` in about 250 ms with its seeded settings and the placeholder key; no model turn has run, for want of a Google key. Its definition reaches the relay through the Gemini API route (`GEMINI_API_KEY` as the relay's placeholder, `GOOGLE_GEMINI_BASE_URL` at the relay, and `modelProvider` in a settings file the runtime host writes), turns its auto-updater off (`AGY_CLI_DISABLE_AUTO_UPDATE`) and its telemetry off (`--disable-telemetry`), holds every session to its `default` mode, maps OnCue's effort to its thinking levels Low to Max (`xhigh` is its Extra), and is refused on a repository carrying hooks, MCP servers, plugins, or custom agents for it (record 02). The relay's Google route is the providers work's, not this adapter's. Each parser of the four is held to a recording of its harness against a scripted model (`services/bridge/fixtures/`, `services/bridge/scripts/`). All four have run with real models in real Modal sandboxes.

Whatever the harness, a held call reaches the reducer as the same permission event: OnCue's secret tool goes to `secrets.ts`, and every other ask to `permissions.ts`, after the adapter's `classifyAsk` (`ask-category.ts`) has put it in one of record 09's categories. A question for the user reaches it as the same `question_asked` event ("Questions to the user"). An interrupted turn reads like OpenCode's abort.

What an adapter must hide from the rest of the bridge:

- **OpenCode** is started with the repository's own configuration ignored (record 12, "One agent, enforced"). Version 1.19.4 would also install its plugin package from npm into its configuration directory, inside its own process, which blocks its one thread for most of a minute in a new sandbox. Before the start the bridge therefore runs `OPENCODE_PREPARE_COMMAND` through the supervisor's `run_check`, as the agent user; it leaves an empty `node_modules` and a lock file naming the package, which OpenCode takes as installed, and touches nothing in a directory that already holds packages. If it fails, the bridge logs it and OpenCode still starts. A message is sent once and never again, because a request OpenCode did not answer may still run. It counts as taken on the HTTP answer or on the event stream's `message.updated` for a user message created since it was sent, and the run fails when neither comes within 240 seconds (`PROMPT_TAKEN_TIMEOUT_MS`), or at once when the connection fails. A message taken after that is stopped, unless a newer one followed it into the same session.
- **Codex** can end a held call itself, when its turn is interrupted or ends or when `serverRequest/resolved` names it. The client then forgets the call and emits `permission_replied` or `question_settled`, as OpenCode's own events do. Several dynamic tool calls may come at once; each is held by its own request id, and the reducer's one-secret and one-question rules refuse or dismiss the extra ones. Codex's other requests are declined in their own shapes: an approval with `decline`, a request for more permissions with an empty grant for the turn, an MCP elicitation with `decline`.
- **An abort also drops what was sent into the turn.** Claude Code is interrupted with `cancel_queued`, which needs each user message to carry its `uuid`, and Pi is sent `clear_queue` first. Without it Claude Code runs the queued message as a turn of its own after the interrupt, and Pi hands it to the next prompt.
- **An ACP agent** has no message boundaries and no steering. Its mapper (`acp/updates.ts`) opens an assistant message at the first chunk or tool call after the last one ended, or at a chunk naming a new `messageId`, and completes it when the turn's `session/prompt` answers. A prompt sent while a turn runs waits for it and starts as soon as it ends, without an idle between; at most eight wait, and past that the newest joins the last. The bridge offers no file system, terminal, or sign-in, and refuses those requests with JSON-RPC's method-not-found. It answers a permission request only with the agent's `allow_once` or `reject_once` option, never an "always" one, and cancels the request where the agent offers neither. On `session/cancel` it settles every request it still holds for that conversation as cancelled, as the protocol requires. The model and effort are written before each prompt through the agent's session settings, where the agent offers them; a model it does not offer refuses the prompt, and an effort it does not offer is left to the broker. A resumed conversation is `session/resume` where the agent offers it, else `session/load` with the replayed history dropped, else a new conversation, whose prompt already carries the resume context. Token counts are the relay's (`noteAnswerUsage`), and the agent's own `usage_update` is dropped. A child conversation (`subagent_update`) is reported under the run's and its events tagged, and the reducer stops it, since no ACP harness's subagents were seen held for the user. When the agent's connection ends, every request the bridge sent is rejected and every subscription ends. The adapter's own bounds: 64 open agent requests, 512 tool calls and 64 conversations remembered, 1,024 events held before the bridge subscribes, and a 30-second timeout on every request but `session/prompt`, which the turn ends. A definition can also say that refusing a call ends the agent's turn; the client then sends the refusal as a short follow-up prompt, at most three times a turn. A definition can name a session mode every session is held to, for an agent whose other modes act without asking: the client sets it, through the agent's mode setting or `session/set_mode`, before a conversation's first prompt and whenever it has changed, refuses the prompt when the agent does not offer it or reports no modes, and stops a turn whose conversation leaves it. A definition can also name work-tree paths that refuse it (record 02); the client refuses a prompt while one exists, and stops the turn when one appears after a tool call finishes. A definition can name a `_meta` key the agent reads rules from, where the agent was seen to give them to the model; the standing instructions go there on every new, resumed, or loaded conversation. It can also name the agent's own question methods, which the client declines with a note to ask in the reply, rather than as a method it does not know.
- **Pi's** messages carry no ids, so its mapper numbers them. A prompt whose response says `disposition: "handled"` started no run and brings no `agent_settled`, so the client settles it as a turn that finished at once; `agent_settled` with `aborted: true` reads as OpenCode's abort even when no message ended aborted.

### Session Durable Object

The object validates, orders, stores, and broadcasts events. It decides whether a command is valid for the session's state and whether a decision can release a waiting action. It judges every sandbox claim against its own rows (records 01 and 14).

## Choosing the harness

A session runs one harness, chosen at creation and never changed. `resolveRuntime` (`apps/web/worker/runtime/resolve.ts`) accepts a harness only when it is in `RUNTIME_CATALOG`, the image can install it (`inImage`), the operator's `ONCUE_RUNTIME_ALLOWLIST` names it (OpenCode alone when unset, in every environment), it can drive the model's provider through the broker, and it can send the run's effort. It refuses an incompatible pair and never substitutes another, and the browser does not list a harness no image can install.

Whether the operator's image does install it is checked when a sandbox is provisioned, not here: the image installs OpenCode, Codex, and Pi (`installedByDefault`), and Claude Code or Antigravity only when the controller's `ONCUE_SANDBOX_HARNESSES` names it (record 02, "Harnesses in the image"). The controller's `prepareImage` answer lists the installed harnesses, and the object fails the run before any create when the session's harness is not among them, with a message that says it is allowed but not installed and names the setting. An allowlist that names a harness the image lacks is therefore offered in Settings and the composer but refused at start. A local development stack composes the allowlist itself (`scripts/dev-runtimes.mjs`), from the same setting where sessions run in real sandboxes.

The choice is stored in `session_index.runtime` and the object's `session_runtime` row, recorded on every `run.queued`, and named on every model grant. The object resolves it again on every `run.start`, so an allowlist change reaches the next run; a refusal is `command.rejected` with reason `unsupported`. The bridge refuses a grant naming a harness it lacks (`unsupported`) or a different one from the one it runs (`wrong_state`).

The grant's model is `{ provider, modelId }`; the object also sends OpenCode's `providerID` and `modelID` for older bridges. The grant lists every catalog model with its limits (`catalog`), which a `per_prompt` harness is configured for at start. The model may change between runs; record 15, "Changing the model within a session", has the rules on both sides.

## How a run moves through the bridge

- `runtime.connected` carries the bridge version and names the runtime `none`, because the bridge connects before any harness exists. Its `capabilities` are the bridge's own: the object sends a terminal, a preview ticket, or a model change in a live sandbox only to a bridge that names `terminal`, `preview`, or `model_switch`. `runtime.ready` follows only after the harness's health check answers, and carries the name and version the harness reported.
- `run.started` is sent when the harness has accepted the prompt, a different fact from the bridge's acknowledgement of the command. The object never sends `run.start` before it has committed `runtime.ready` for the generation.
- A todo update becomes `plan.created`, `plan.updated`, or `plan.completed`.
- When the harness goes idle, the run is not over. In a repository the bridge measures the tree with its own Git, then ends the run `run.completed` ("Done") with no checks. A turn that changed files carries `changes: "files"`, one it could not measure `changes: "unmeasured"`, and a turn that changed nothing, or any run with no repository, carries neither.
- A checks-only run (`run.start` with `checksOnly`) prompts no one: the bridge emits `run.started`, measures the tree, runs the resolved checks through the supervisor as the agent user, and ends the run `run.verified`, `run.failed` at stage `verification`, or `run.completed_with_warnings`, each with a summary. A repository with no declared checks ends `run.completed_with_warnings` (record 14).
- A cancel, checkpoint, or shutdown during verification signals the running check, keeps the records already committed, and adds no terminal event of the bridge's own.

## Event envelope

```json
{
  "eventId": "unique-event-id",
  "sessionId": "session-id",
  "runId": "run-id",
  "sandboxGeneration": 3,
  "runtimeSequence": 42,
  "type": "tool.completed",
  "occurredAt": "2026-09-01T12:00:00.000Z",
  "protocolVersion": 1,
  "payload": {}
}
```

`eventId` makes redelivery safe. `sandboxGeneration` rejects events from a replaced sandbox. `runtimeSequence` detects gaps and duplicates from the sandbox and is null on events the control plane mints. `type` selects the payload schema. `occurredAt` is the producer's clock. After validation the object adds `sessionSequence` and `committedAt`; clients order by session sequence. A committed event a client cannot parse, such as a type a newer Worker added, still takes its place: the client's fold steps over its sequence and applies nothing (`stepOver` in `packages/protocol/src/view.ts`), so it is never a gap.

Each event type declares a scope (`run` or `session`), an origin (`sandbox`, `control`, or `either`), and a durability (`packages/protocol/src/define.ts`). Only `message.delta`, `tool.output`, and `runtime.heartbeat` are ephemeral: the object redacts and broadcasts them but does not store them. The terminal's and preview's frames are not events at all.

## Initial event families

### Lifecycle

- `runtime.connected`
- `runtime.ready`
- `runtime.heartbeat`
- `run.queued`
- `run.started`
- `run.paused`
- `run.interrupted`
- `run.verified`
- `run.completed_with_warnings`
- `run.completed`
- `run.blocked`
- `run.failed`
- `run.cancelled`
- `runtime.disconnected`

`run.completed_with_warnings` comes from either side: the bridge ends a run with it, and the object commits it in place of a `run.verified` its check records do not support (record 14). The refused `run.verified` is never stored, and after three refusals on one bridge socket (`MAX_OUTCOME_REFUSALS`) the next closes the socket with 4001. Nothing emits `runtime.heartbeat` or `run.blocked` yet; the bridge's liveness signal is a `bridge.heartbeat` frame every 15 seconds ("Failure behavior").

### Messages and reasoning summaries

- `message.started`
- `message.delta`
- `message.completed`
- `status.updated`
- `usage.updated`
- `spend.limit`

Raw model reasoning is never stored or shown. Nothing emits `status.updated` yet.

`usage.updated` states the session's model usage as the Model Broker read it from the providers' own counters on the calls it forwarded (record 06, "The usage ledger"): since a stated time, for each provider and model, the number of calls, how many were cut off before their end, how many read more input than the catalog's prices cover, and tokens by kind, each counted once, with the 1-hour cache write apart from the short-lived one. The totals are absolute, so a reader keeps only the latest; at most 16 models are listed (`MAX_USAGE_MODELS`). Only the control plane mints it, so that a sandbox cannot write what a session is said to have cost. It names no run and does not count as sandbox activity (record 11).

The object commits it from its ledger (`worker/session/object/usage.ts`): while a run is working, at most once in 60 seconds (`USAGE_EMIT_INTERVAL_MS`); for a call reported while none is, at once, up to `MAX_QUIET_USAGE_EMITS` more in the same 60 seconds; and at the bridge's run end when calls have been added since the last one.

`spend.limit` is the session's spending limit speaking (record 06, "Spending limit"): `warned` once the estimated model spend passes the warning, `paused` when the limit pauses the running run, and `raised` when the person allows more. Each carries the spend so far, the warning, and the limit in force, in whole cents. Only the control plane mints it, it names no run, and a reader keeps only the latest. A `paused` is committed with the object's own `run.paused`, reason `spending_limit`.

### Plans

- `plan.created`
- `plan.updated`
- `plan.completed`
- `plan.blocked`
- `plan.cancelled`

Plan events carry a user-facing outcome, ordered steps, the active step, and status. Nothing emits `plan.blocked` or `plan.cancelled` yet (record 12).

### Tools

- `tool.requested`
- `tool.started`
- `tool.output`
- `tool.completed`
- `tool.failed`

Tool events carry a category, a display name, timing, result status, and artifact references. Output cut inline is uploaded as a `tool_output` artifact.

### Files and repository state

- `file.changed`
- `repository.status`
- `repository.checkpointed`
- `diff.updated`

`diff.updated` has a `scope`: `turn` is what one run changed, measured from a snapshot taken when the run started; `session` is everything since the session's recorded base. It may name a `tree` artifact listing every path at its head (record 13). Both `diff.updated` and `repository.status` come from the bridge's own Git (record 07), never from the harness's report. They are sent:

- **At run start.** Before the prompt reaches the harness, the bridge snapshots the tree as the turn's base and sends `repository.status` after `run.started`. It is sent on every run in a repository, even when Git could not measure, because it also tells the object the clone's Git grant has done its job; then it names the clone's head with zero counts.
- **At run end.** Before any verification frame: `repository.status` for the end snapshot, `diff.updated` scope `turn` (left out when nothing changed), and `diff.updated` scope `session`.
- **At a checkpoint.** A checkpoint charged to a run sends `diff.updated` scope `session` at the checkpoint's head before `repository.checkpointed`, unless it matches the last one sent.
- **During a run.** The harness's own diff report only asks for a rebuild. The bridge rebuilds at most once every 15 seconds (`DIFF_REBUILD_INTERVAL_MS`), never two at once, and sends only a `session` diff, and nothing when it matches the last.

`repository.status` counts against the recorded base: `ahead` is commits from the base to the snapshot, `behind` is always 0, `dirty` says the tree differs from the last pushed head, and `untrackedFileCount` counts paths the last pushed head lacks.

### Git and pull requests

- `git.committed`
- `git.push.requested`
- `git.push.completed`
- `git.push.from_checkpoint`
- `git.push.failed`
- `git.push.withheld`
- `git.push.asked`
- `git.action.refused`
- `git.branch.deleted`
- `git.branch.rename_asked`
- `git.branch.renamed`
- `git.base.updated`
- `pull_request.described`
- `pull_request.created`
- `pull_request.updated`
- `pull_request.state_changed`

Git events record the commit, parent, author type, branch, and the policy rule that allowed the operation. Pull-request events record the number, state, and verification-section version. Record 07 owns the behaviour; this is what each event says and when the object stores it. The agent's own commits, descriptions, and asks are stored only for the current run they name while it is live (`LIVE_RUN_STATES`: running, waiting for approval, or paused), up to a bound per run.

| Event | From | What it says, and the object's rule |
|---|---|---|
| `git.committed` | bridge | A publish's own commit, or an agent commit made through `git_commit`. At most 50 agent commits a run (`MAX_COMMITS_PER_RUN` in `pr-description.ts`; the bridge itself stops at 30). A publish's commit is told apart by the publish the object has open, never by the frame's own `policy.rule` |
| `git.push.asked` | bridge | The agent's `git_push`: `openPullRequest` and, when it says the user's own message asked, `userAsked`. At most five a run (`MAX_PUSH_ASKS_PER_RUN`), decided when the run ends |
| `git.action.refused` | object | A Push, Create PR, rename, or agent ask it did nothing for: the action, who asked, the reason, and the sentence the Pull request tab shows. The view keeps the newest and clears it when a push is requested or a pull request is created or updated. `nothing_to_push` and `push_not_landed` carry the `pushId` they settle |
| `git.push.from_checkpoint` | object | A push the control plane made from a stopped sandbox's hidden-ref checkpoint: the branch, the commit it moved to, and the checkpoint. The view reads it as a completed push |
| `git.push.withheld` | object | A publish got no push grant because the existing branch the session works on is no longer one it may push to. The view reads it as a failed push |
| `pull_request.described` | bridge | The agent's optional title and body, with no authority. At most ten a run (`MAX_DESCRIPTIONS_PER_RUN`); the object keeps the latest value of each field. `branchName` stays for stored events and is sent null, because OnCue names the branch itself |
| `pull_request.updated` | object | Carries an optional `title`, the new title when the update changed it |
| `git.base.updated` | bridge | An update from base: the base branch, the base commit reached, the new chain tip, the outcome (`merged`, `fast_forwarded`, `up_to_date`, `conflicts`, or `failed` with a category), and at most 50 files left with conflict markers. A commit that later resolves a pending merge is reported as `merged` too. The object moves the session's base on it and keeps a pending merge for the next generation's git grant |
| `git.branch.deleted` | object | A cleanup: the branch, whether GitHub still had it, and whether the hidden checkpoint ref was deleted |
| `git.branch.rename_asked` | bridge | The agent's `branch_rename`: the person's words for a name and `userAsked`, without which it is not stored. At most three a run; the newest is decided when the run ends |
| `git.branch.renamed` | object | The old name (null when the branch had none yet), the new one, and `onGitHub`, false when only OnCue's record of an unpushed name moved. The view takes it as the session's branch and moves a pull request's head that had the old name |

`repository.checkpointed` and `sandbox.checkpointed` name `checkpoint_ref` when the work was saved at the session's hidden ref, `refs/oncue/checkpoints/<session id>` (record 07); `repository.checkpointed` then also carries `ref` and `chainSha`, the agent's chain tip the checkpoint sits on. The object keeps the pair only when `ref` is its own session's. A `branch_push` `repository.checkpointed` carries `pushed`: whether this checkpoint itself pushed to the task branch, or found the head already there. The field is optional; an older bridge's report and every stored one lack it and are read as record 07 describes.

### Policy and commands

- `policy.proposed`
- `policy.updated`
- `policy.declined`
- `command.acknowledged`
- `command.rejected`
- `message.queued`
- `sandbox.keepalive.updated`

Policy events record the policy before and after, the triggering message, who proposed it, its direction, and how it was confirmed. Command events give every command identifier a durable answer.

### Sandbox lifecycle

- `sandbox.provisioning`
- `sandbox.attached`
- `sandbox.idle`
- `sandbox.checkpointed`
- `sandbox.checkpoint_failed`
- `sandbox.output`
- `sandbox.stopped`
- `sandbox.replaced`
- `sandbox.credentials_revoked`

These carry the generation. `sandbox.checkpoint_failed` names a fixed category (`add_failed`, `commit_failed`, `timed_out`, and others), never Git's text, which could hold a path the agent chose; a stop waiting on that checkpoint moves on at once. `sandbox.credentials_revoked` records the stop's revoke step: each of the `model`, `git`, `push`, and `upload` grants is `revoked`, `not_held`, or `failed`. `sandbox.output` relays what the sandbox printed before the bridge could report, plus the control plane's notes on provider calls; it is untrusted text and never drives a row's state.

### Pull-request feedback

- `review.imported`
- `review.updated`
- `review.selected`
- `review.addressed`
- `review.synced`
- `review.dismissed`

Record 16 owns the behaviour. The control plane emits them all but `review.addressed`, a sandbox-origin event that stays defined and unused: the object settles an item from its round's outcome instead. `review.imported` is a comment from an author GitHub says has write access, every field GitHub wrote branded untrusted, with an optional `url` on `github.com`. `review.updated` is a changed item, or OnCue's own change to its state when a round ends; `review.selected` is an Address feedback click; `review.dismissed` is Dismiss. `review.synced` carries counts only (held, and left out as `noWriteAccess`, `bot`, or `overLimit`), so the text of a comment it did not import never reaches an event.

### Verification

- `verification.started`
- `verification.result`
- `verification.completed`
- `verification.settings_updated`

`verification.started` says why the check applies (record 14). A result names the check, command, outcome (`passed`, `failed`, `skipped`, or `inconclusive`), duration, and evidence. `verification.settings_updated` is the object's record of the user's `checks.set`: whether a publish runs OnCue's checks first when none describes the code.

### Approvals

- `approval.requested`
- `approval.resolved`
- `approval.expired`
- `approval.mode_changed`
- `secrets.disclosed`
- `secrets.supplied`

`approval.requested` may carry `toolCategory`, the kind of tool behind a harness permission ask, which picks the card's verb; `resourceDigest`, the bridge's SHA-256 of the whole resource before it was cut ("Cards that wait"); and `agentId`, the subagent whose call asked; the object keeps `agentId` only for a subagent its `subagent` table holds running, and absent means the primary agent. `approval.resolved` may carry `scope` (`once`, `session`, or `always`: what the answer covers) and `automatic` (a saved choice answered, not a click). These are absent on older events and on secrets. `expiresAt` stays required, and a card written since cards wait holds `9999-12-31T23:59:59.000Z` (`APPROVAL_NO_DEADLINE`), which clients read as no deadline (`approvalHasDeadline`); an older card keeps its real date, and an `approval.expired` with effect `tool_denied` on it still means its deadline passed. On a card that waits, `tool_denied` means the bridge withdrew it. `approval.mode_changed` records the composer's approval menu: `ask`, `session`, or `always` (record 09).

`secrets.disclosed` records what a launch disclosed (record 08): the commit the project file was read at and the names supplied, withheld, and missing. `secrets.supplied` records that the bridge answered a secret grant: the names, the approval it answered (null for a launch's selection), and `delivered`, true only when the supervisor wrote every file. An approval card reads "Supplied" from this event, never from `approval.resolved`. Neither event has a field a value could go in.

### Questions

- `question.asked`
- `question.answered`
- `question.dismissed`

`question.asked` is the agent asking the user up to four questions ("Questions to the user"): each a header, the question, up to six choices with a description, whether several may be chosen, and whether the user may type an answer. The text is the agent's and carries no authority. The other two are the control plane's. `question.answered` carries one list of answers per question, in order (the chosen labels and any typed text; empty is a skipped question), and `question.dismissed` a reason: `user`, `message_sent`, `run_paused`, `run_ended`, or `sandbox_replaced`.

### Artifacts

- `artifact.uploading`
- `artifact.created`
- `artifact.failed`

`artifact.created` refers to durable metadata, never to a sandbox path.

### Subagents

- `agent.started`
- `agent.completed`

A subagent is a second model conversation the primary agent starts through its harness (record 12, "Subagents"). `agent.started` names the subagent (`agentId`: OpenCode's child session id, Codex's child thread id, or Claude Code's task id), the primary agent's call that started it (`parentToolCallId`), which of its harness's subagents it is (`SUBAGENT_NAMES`, the union of every harness's), the description, the prompt cut to 4 KiB with `promptTruncated`, and the model. `agent.completed` gives the status (`completed`, `failed`, or `cancelled`), its token count, tool calls, and duration, and what it reported back cut to 4 KiB.

Every message and tool event the subagent produces carries the same `agentId`, absent on the primary agent's events and on every older stored one. So the call that started the subagent is one row on the session's timeline, and its own work opens in the Agents view (record 13).

The object judges each claim on keyed reads of its `subagent`, `run`, and `approval` tables, never the log, and stores:

- `agent.started` only within the live run that names it, once per `agentId`, at most sixteen a run on one sandbox generation (`MAX_AGENTS_PER_RUN`; the bridge counts from zero in each sandbox). Its `parentToolCallId` must be a call the object itself allowed to start a subagent: an approved `start_subagent` ask of that run on that generation, which no other subagent has taken. Past the run's 200 recorded asks a saved choice leaves no row, and the object does not refuse. In a harness that holds no start (the catalog's `subagentStartsHeld`), it must name one of that harness's own subagents instead.
- `agent.completed` only for a subagent its table holds as running in that run on that generation, which may be after its run ended.
- A message or tool event that carries an `agentId` only for a subagent it admitted in that run on that generation.

A frame the rows do not support is not stored and counts against the socket with the other refused claims, unless its run has already ended: a cancel commits the run's end before the bridge hears of it, so what an honest bridge sent meanwhile is dropped uncounted. When a run is interrupted, the object itself commits an `agent.completed` with status `cancelled` for each subagent the lost sandbox left running.

### Environment

- `environment.setup`
- `environment.services`
- `environment.app`
- `environment.preview`
- `environment.snapshot`
- `environment.restore`
- `environment.snapshot_ready`

Record 08 owns setup, services, the app, and snapshots; record 09 the preview.

- `environment.setup` is `started` with the command (the repository's text, clipped) and where it came from (`repository_file` or `detected`), then `finished` with the outcome, exit code, and duration. A failed setup does not stop the session; its redacted tail says why. Three outcomes keep the harness from starting: `secret_left` (with `secretPaths`, at most five files, never a value), `processes_left`, and `unchecked`.
- `environment.services` reports each service the file asked for: `started`, `failed` (it did not become ready), or `unavailable` (not installed where the sandbox runs).
- `environment.app` is `starting`, then `ready` once its readiness check answers on its loopback port, or `failed` with a reason (`timed_out`, `could_not_start`, `exited_early`) and the redacted tail of its output; `exited` when it ended on its own after it was ready, and `stopped` after `app.stop`. The port is the app's own loopback port; the event says nothing about how a person reaches it.
- `environment.preview` is sent only by a bridge whose relay listens, once the runtime is ready and again when an `app.start` reads a changed project file: the relay is `available`, whether the file declares an app (`declared`), and the port the preview shows and whether it came from `start` or `preview`.
- `environment.snapshot` comes from the control plane: `restoring`, `restore_failed` with `expired` or `provider_failed`, `saving`, then `saved` or `save_failed`, each with its duration. `environment.restore`, from the sandbox, reports the copy of the restored tree's ignored files, `copied` or `copy_failed`. `environment.snapshot_ready`, from the sandbox and with no fields, says setup succeeded and scanned clean and the bridge is holding the agent until the tree is saved. The git grant carries `restoredFrom: "snapshot"` and `saveSnapshot: true`, and `bridge.environment` (`saved` or `not_saved`, never acknowledged) lets the bridge start the agent.

### Terminal

- `terminal.opened`
- `terminal.closed`

The owner's terminal (record 02, "The terminal"), both from the object and neither carrying anything typed or shown. `terminal.opened` names the terminal and its first size once the bridge says the host is running; `terminal.closed` says why it ended: `user`, `exited` (with the shell's exit code or signal), `failed_to_start`, `sandbox_stopping` (a stop began), or `rate_exceeded` (the bridge kept past the relay's bounds). A terminal on a generation whose sandbox stopped or was lost is ended whether or not a `terminal.closed` says so (`terminalOpen` in `view.ts`).

### CI results

- `ci.observed`
- `ci.read_failed`

GitHub's word on the session branch's head, read by the control plane (records 07 and 14), never OnCue's checks: neither event changes a run's outcome or anything `verification.*` records, and the bridge neither sends nor reads either. `ci.observed` carries the head, the pull request when there is one, whether this session pushed that head (`pushedBy`), what prompted the read (`source`), the newest run of each check (at most 100: GitHub's id, name and reporting app as untrusted text, status, conclusion, a details link kept only on `github.com`, and when it completed), the counts, whether the head is settled, and whether GitHub held more than OnCue read. A status or conclusion GitHub did not document is `unknown` and never counts as passed. The object commits it only when what it shows changes, at most 40 times a head. `ci.read_failed` says why a read found nothing: `checks_permission_missing` (the App lacks the Checks permission), `checks_unreadable`, `branch_missing`, or `token_refused`; the view keeps the last head beside it.

## Commands sent to the runtime

The control plane's commands (`packages/protocol/src/commands.ts`):

- `run.start`
- `run.follow_up`
- `run.pause`
- `run.cancel`
- `approval.resolve`
- `approval.mode`
- `question.resolve`
- `context.add`
- `spend.raise`
- `agent.stop`
- `checkpoint.create`
- `policy.set`
- `app.start`
- `app.stop`
- `checks.set`
- `git.push`
- `pull_request.open`
- `git.cleanup`
- `git.update_from_base`
- `terminal.open`
- `terminal.close`
- `feedback.refresh`
- `ci.fix`
- `review.address`
- `review.dismiss`
- `runtime.shutdown`

Each command has a unique identifier and the session or run state it expects. `run.start` and `run.follow_up` may carry:

- `gitAllowance` (`push` or `push_and_pull_request`; absent means the agent may not push on this message's say), which the object keeps for the run a `run.start` opens or a steering follow-up joins (record 07).
- `skipRequiredChecks` (absent means false). Nothing infers a skip from message text, and the browser no longer offers it, because a prompted run runs no checks.
- Up to ten `attachments`. The control plane claims each upload for the session before planning the command and puts its own record of it in the command, so the committed content type, size, and label are the Worker's; a reference it cannot claim rejects the command `unsupported`.
- On `run.follow_up`, `effort` for the next run (record 15).

Only eight commands reach the bridge, as `bridge.command` frames carrying the committed envelope (`DeliverableCommandType` in `services/bridge/src/frames.ts`): `run.start`, `run.follow_up`, `run.cancel`, `agent.stop`, `checkpoint.create`, `app.start`, `app.stop`, and `runtime.shutdown`. The frame also carries the run id the bridge's events will use.

- `app.start` and `app.stop` start and stop the repository's app in the current sandbox, once its runtime is ready (record 08, "The app"). The bridge refuses `app.start` while one is already running or starting; a file that names no app starts nothing.
- `agent.stop` is refused by the object unless that subagent of the run is running in its `subagent` table. The bridge aborts that subagent's conversation and it ends with `agent.completed`, status `cancelled`.
- A client's own `checkpoint.create` is acknowledged and goes no further; the bridge only receives the ones the object issues.

The rest are handled in the object:

| Command | What the object does |
|---|---|
| `run.pause` | Commits `run.paused` without telling the bridge |
| `spend.raise` | The spending card's Continue: refused unless the limit paused this run; otherwise adds the object's fixed amount to the session's limit, commits `spend.limit` `raised`, and resumes the run on a new sandbox like Continue (record 06) |
| `approval.resolve`, `approval.mode`, `question.resolve`, `policy.set` | "Approvals", "Questions to the user", and "Policy" below |
| `git.push`, `pull_request.open` | The Push and Create PR buttons ("Publishing" below) |
| `git.update_from_base`, `git.cleanup` | Record 07. The first sends the bridge a `base` grant, whose arrival is the request; the second runs in the control plane alone |
| `checks.set` | Stores the before-publish choice and commits `verification.settings_updated` (record 14) |
| `terminal.open`, `terminal.close` | Tells the bridge with a `bridge.terminal` frame |
| `feedback.refresh` | Reads GitHub's CI and reviews again, at most once every 15 seconds (record 07) |
| `ci.fix` (`headSha`, optional `allowPush`), `review.address` (one to twenty `reviewItemIds`, optional `allowPush`) | Starts a run whose instruction the object writes, recorded on its `run.queued` with trigger `ci_fix` or `review_feedback` and a `feedback` field absent on every other run. `allowPush` is kept for that run only (record 14, "Fixing what GitHub reported") |
| `review.dismiss` | Dismisses an item (record 16) |
| `context.add` | Acknowledged; does nothing yet |

A `run.start` that opens a resumed or replacement generation carries `context`, record 11's durable context summary, which the bridge prepends to the prompt and which is never part of the committed command. A `run.start` or steered follow-up with attachments carries one fetch per attachment, each with a single-use bearer the object mints for that generation, valid ten minutes (`ATTACHMENT_TOKEN_TTL_MS`) and stored only as a hash.

### Acknowledgement

The bridge answers each command and grant with `bridge.ack` after validation and before any work: `accepted`, or `rejected` with `wrong_state`, `duplicate` (a new command for a message already prompted), `no_runtime`, `unsupported`, or `malformed`. The object records acceptance as `command.acknowledged` with `acceptedBy: "bridge"` and a rejection as `command.rejected`. Acceptance means the bridge took responsibility, not that the work succeeded. A redelivered command or grant gets the acknowledgement it got the first time. A `run.cancel` is for the run it names: one the bridge accepted but has not prompted yet, behind a wind-down or the launch's secret files, is dropped, and one naming neither that run nor the active one is refused with `wrong_state`.

### Follow-ups and Continue

A `run_next` follow-up is held until the active run ends, then issued as a new `run.start` with `continuesRunId` and trigger `queued_message`. A `steer_current_run` follow-up is prompted into the live conversation at once; on a `paused` or `interrupted` run it is Continue, which provisions a new generation and sends the message as that run's `run.start` (refused `wrong_state` while a sandbox is live or starting, as is a `run_next` follow-up on such a run). `run.cancel` aborts the turn and leaves the harness up; the object commits `run.cancelled` itself. Record 10 has what the composer offers when.

### Credentials

Credentials travel as `bridge.grant` frames, each with its own grant id. The set is closed (`GrantFrame` in `services/bridge/src/frames.ts`):

- `model`: a Model Broker token for the generation, naming the harness, model, effort, and the catalog's facts about the model. Two facts are optional, absent from an older Worker's grant and ignored by an older bridge: `maxInput`, the provider's cap on one request's input where it is below the window (OpenAI's 922,000), and `harnessWindow`, the input OnCue tells the harness it has where it holds a session under a price line (no provider is held while `HOLD_UNDER_LONG_CONTEXT` is off, its default). The harness is told `harnessWindow`, else `maxInput`, else the window: OpenCode as `limit.input`, Codex as `model_context_window`, Pi as its model's `contextWindow`.
- `git`: a single-use `contents: read` installation token for the clone, narrowed to one repository, naming the branch, the base, the commit the clone must land on, and optionally: a patch bundle to restore with its own one-time download token; the setup-only secrets (record 08); the commit author; `checkpoint` (`ref` and `chainSha`) when that commit is a hidden-ref checkpoint; a pending base merge; and the snapshot fields above.
- `push`: a single-use `contents: write` token for one push. `purpose` is `publish`, to exactly the session branch's ref, or `checkpoint`, to exactly the session's hidden ref; absent from an older object, it means `publish`. It names the parent to build on and, for a publish, `formerBranches`, so a running bridge that still holds a renamed branch's old name moves to the grant's ref. The bridge refuses any other destination before the token reaches a process, and the object revokes the token after the bridge reports, or two minutes (`PUSH_GRANT_TIMEOUT_MS`) after sending it.
- `base`: a `contents: read` token and the base branch, for an update from base (record 07).
- `upload`: a one-time bearer for one declared artifact, answering `artifact.uploading`.
- `secret`: development secret values for the supervisor to write (record 08), sent after `runtime.ready` for a launch's selection and after the user's click for an approval.

### Policy

`policy.set` is the user's side of the Git policy (records 07 and 09) and never reaches the bridge. Its payload is `confirm` or `decline` for the one open proposal (by `proposalId`; `confirm` also names the `policyVersion` the card showed), or `set` to write `commit`, `push`, `pullRequest`, and optionally `agentPush` (absent keeps what is stored) from a product control. `confirm` and `set` may still carry `branchName`, which the object ignores. The agent cannot issue it.

The agent's `policy_propose` tool becomes a `policy.proposed` event, which the object judges against its own rows: it mints the `proposalId` and rewrites `from`, `to`, and `direction` to what it computed (`apps/web/worker/policy/git-policy.ts`), commits `policy.updated` at once for a change that only narrows, and holds a widening or mixed change as the single open proposal. At most five proposals are admitted per run (`MAX_PROPOSALS_PER_RUN`); proposing what is already so is refused without counting; a refused proposal is never stored; and a socket with a fourth refused proposal (`MAX_PROPOSAL_REFUSALS`) is closed with 4001.

The object sends `bridge.policy` with the policy in force when the runtime is ready and on every `policy.updated`, so the bridge's proposals and `git_commit` see the current policy. It is advisory, never acknowledged, and never sent in answer to a frame. It carries `pullRequestDescribed: true` when the session holds the agent's pull request description, which a resumed bridge needs for its `git_push` gate (record 07); absent reads as not described.

### Publishing

A publish is a push the user or the agent asked for, sent as the same `checkpoint.create` a stop sends, with reason `user_requested` and a `push` grant ahead of it. Records 07 ("Push and Create PR", "The agent's push") and 14 ("Before a push") decide when one is sent. A run's end and a `policy.set` push nothing by themselves.

1. The object commits `git.push.requested` with `headSha` null.
2. The bridge commits its snapshot on top of the agent's `git_commit` chain, pushes, and reports `git.committed` and `git.push.completed` or `git.push.failed` (category `workflow_file_rejected` when GitHub refuses a `.github/workflows` change) before `repository.checkpointed`.
3. The object stores a push result only for a publish it asked for and has not heard about, with one exception: `git.push.failed` with category `secret_in_changes` is stored from a generation that holds a secret, because it is how any checkpoint says it published nothing (record 08).
4. The checkpoint report ends a publish only when one is waiting within its two minutes. The object then revokes the push token and opens or updates the pull request. A `repository.checkpointed` with no publish waiting reaches GitHub not at all.

When the bridge's checkpoint found nothing new it sends no push result, so the object commits `git.action.refused` with `nothing_to_push`, and the view ends that push as "Nothing new to push". A report naming a local commit or a patch bundle with no push result commits `push_not_landed`, and the view ends the push as failed; a `sandbox.checkpoint_failed` settles the newest waiting publish as failed. The report's `kind` is the sandbox's word, so a false `branch_push` is settled as nothing to push, with one exception the object can see for itself: a `branch_push` from a bridge that does not say whether it pushed, at the newest hidden-ref checkpoint not yet pushed from, is that checkpoint again and ends the push as not landed (record 07).

### Approvals

`approval.resolve` is the user's answer to an open approval and never reaches the bridge as a command. Its payload is the `approvalId`, the decision, and for a harness permission ask an optional `scope` (`once`, `session`, or `always`); who decided is the user verified on the socket, and when is the object's clock. The object refuses (`unsupported`) a scope the card does not offer: anything but `once` on a secret or a secret file, and any scope on a denial. It takes the answer while the run waits on the card, and also once the run is `paused` or `interrupted` with the card still open, which resumes it ("Cards that wait"); while that run's sandbox is still attached and stopping it refuses `wrong_state`. The bridge learns the outcome from a `bridge.approval` frame ("Approval flow").

`approval.mode` is the approvals picker below the composer (record 09): `ask`, `session`, or `always`. The object commits `approval.mode_changed` and writes the session's own mode (`session` for `session`, `ask` otherwise); for `ask` and `always` it also clears the session's per-category rules. The workspace's default is not the command's: the browser saves it through `/api/approval-settings`, whose answer is what is in force.

## Delivery and ordering

The protocol assumes at-least-once delivery for events and commands. Safety comes from unique command and event ids, monotonic sequences, idempotent commits, explicit acknowledgement, gap detection with replay, and generation checks. The terminal's and preview's frames are the exception, below.

The object admits only the next runtime sequence of the generation, so the bridge keeps its sequence whole (`agent-io.ts`):

- **Nothing durable is dropped unsent.** Frames stamped while no link is up wait in the outbox and go out, in order, when the next link is welcomed, and that link's `runtime.connected` is stamped after them. A streamed frame made while no link is up is dropped before it takes a sequence slot.
- **Sent frames are kept for replay,** durable and streamed alike, committed or not: the latest 4,096 (`OUTBOX_RING`), up to 8 MiB (`OUTBOX_SENT_MAX_BYTES`), because a frame of either kind lost on a half-open link leaves a gap only a resend fills. A replayed streamed frame arrives late, and a client ignores a delta for a message it already holds whole.
- **"Sent" means only handed to the socket,** so nothing is evicted while no link is up or until the current link has stayed up 30 seconds: the frames a half-open link lost are what the object asks for first, and the flush of a long backlog must not push them out.
- **Unsent frames are bounded by bytes** (`OUTBOX_UNSENT_MAX_BYTES`, 32 MiB): past it the bridge stops reading OpenCode's event stream until a link drains the outbox. That bounds the bridge's memory and loses no timeline row; whether OpenCode slows down or buffers what goes unread is unverified, and a long disconnect during a busy run would settle it. The other harnesses' channels are not paused; their output during one outage is bounded by the outage's ten-minute window.
- **A gap is answered with `replay_from`.** The bridge re-sends from there if its ring still reaches back, and otherwise sends nothing; a repeated `replay_from` for a sequence already replayed on the same link is ignored. The object asks at most three times per socket with nothing admitted between (`MAX_REPLAY_ASKS`), then logs `replay_unavailable` and closes with 4001. A generation that cannot get back in step ends through loss reconciliation. A gap larger than the ring is not recoverable.

Every loop with the bridge is bounded on the object's side, because an unbounded replay exchange once exhausted the account's Durable Object reads (record 01, "Read cost"). The object never fabricates missing tool outcomes.

Events originate in the sandbox, where the agent also runs. The object validates shape, generation, and sequence but cannot prove an event reflects reality. The Unix-user separation of record 02 protects the bridge's credentials from the agent, and external effects are audited independently, so verification records are evidence trusted to the extent the sandbox is intact.

## Preview frames

The live preview's frames (`packages/protocol/src/preview.ts`, limits in `PREVIEW_LIMITS`) ride the bridge's socket like the terminal's and are not events: JSON objects whose first key is `type`, so the object relays one before it reads anything. No preview byte reaches the object; the browser talks to the sandbox's tunnel (record 09, "Previews").

- The object sends `bridge.preview` with `action: "ticket"`: the generation, the ticket's SHA-256 (never the ticket), the mode (`frame` or `tab`), the path to land on, the time to live (at most 60 seconds), and OnCue's own origin, the only page that may frame the preview.
- The bridge answers `preview.ticket` with `held`, or `refused` with `wrong_generation` or `unavailable`, and sends `preview.activity` at most every 30 seconds while someone uses the preview. The object settles the waiting ticket request with the first, matching the generation, and writes the second as activity (record 11).
- They take no runtime sequence and never enter the outbox or its ring: a lost answer makes the request time out after five seconds, and a lost activity note only makes the next one count.

## Queue frames

The messages waiting for the next run (record 10, "Messages waiting for the next run") reach clients as a `queue.state` frame (`packages/protocol/src/queue.ts`), not an event: what waits is the object's own `queued_message` table, which an edit or a removal changes without writing the log. The frame is a JSON object whose first key is `type`, starting `{"type":"queue.`, and carries the whole list, oldest first, at most `MAX_HELD_MESSAGES` (20), each with its message id, words, attachments, and when it was held. The object sends it to a client socket after the replay on every connect and to every client socket after each change. A client keeps only the newest list and never merges; one too old to know the frame ignores it, because a client ignores a frame it cannot place, while an unknown event type stops its log. The frame takes no session sequence and is never replayed: the next connect sends the list again.

## Side-chat frames

A side chat (record 13, "Side chat") reaches the owner's devices over the same client sockets as `side.*` frames (`packages/protocol/src/side-chat.ts`), never as events or commands: an event would enter the record the agent is resumed from, and a command writes its acknowledgement into the log. The frames are JSON objects whose first key is `type`, starting `{"type":"side.`, and an older client ignores them as it does any frame it does not know. `side.chat` says a chat started (with its summary) or was deleted; `side.message` carries a question or an answer as it is now, sent when it is written and when it settles; `side.delta` carries new text of an answer being written, with its offset in the answer, so a client that missed some reads the chat again over HTTP. Clients send none: questions, Stop, and deletion are HTTP routes the object answers.

## Connection frames

A session's calls to its outside connections (record 06, "Tool connections") ride the bridge's socket like the preview's and are not events (`packages/protocol/src/connections.ts`, limits in `CONNECTION_LIMITS`). No new event type was added for them: an older app that met one would wait on the sequence gap, and the harness's own tool row already shows the call.

- The bridge sends `connection.request` with its own reference, the tool (`connection_tools` or `connection_call`), the arguments as the harness gave them, and their size. The object takes it only from a negotiated bridge socket whose `gen:N` tag is the session's current generation, before `handleBridgeFrame`, and drops one from an older generation unanswered.
- The object answers `bridge.connection` with the same reference, one text, and whether it is an error in the tool's terms.
- They take no runtime sequence and never enter the outbox or its ring. A lost answer makes the bridge answer the harness itself after 50 seconds; a dropped link answers every open call at once.

## Terminal frames

The owner's terminal (record 02, "The terminal") rides the same two sockets but is not part of the event protocol. Its frames (`packages/protocol/src/terminal.ts`, limits in `TERMINAL_LIMITS`) are JSON objects whose first key is `type`, starting `{"type":"terminal.`, so the object relays one before it reads anything (record 01, "Read cost"). They take no runtime sequence, never enter the outbox or its resend ring, and are at most once: a lost one costs a redraw, not a timeline row.

- The bridge sends `terminal.started`, `terminal.failed` (`refused`, `failed`, `unreachable`, `already_open`), and `terminal.exited`, which the object turns into the two events above, and `terminal.output` (an offset and at most 32 KiB, base64) and `terminal.reset` (the screen starts over at an offset), which it relays to the one attached browser socket, rebuilt from their parsed fields.
- The browser sends `terminal.attach` (a viewer id, its size, and the offset it has rendered up to, or null), `terminal.detach`, `terminal.input` (at most 4,096 characters), `terminal.resize`, and `terminal.ack` (the offset it has rendered).
- The object sends the bridge `bridge.terminal` with `open`, `attach`, `detach`, `input`, `resize`, `ack`, or `close`, never acknowledged, and the browser `terminal.detached` (`attached_elsewhere`, `bridge_disconnected`, `not_open`, `rate_exceeded`).

Flow control is a credit window: the bridge sends at most 128 KiB past the browser's last acknowledgement, at most 16 frames and 1 MiB a second, and stops reading the host while a browser lags a window behind, so the shell's writes block as they would on a slow terminal; input, Ctrl+C included, still reaches the shell. With no browser attached the bridge keeps the newest 1 MiB of output and reads the host at most 4 MiB a second; an attach resumes from the browser's offset when the ring still holds it and otherwise resets to at most the last 256 KiB. Terminal bytes are not redacted and stored nowhere (record 02).

## Streaming without overwhelming storage

Ephemeral events (`message.delta`, `tool.output`) are broadcast live and not stored. Completed messages, tool results, errors, approvals, lifecycle changes, and verification results are durable in the object's own storage.

A check's output is never streamed. Each attempt produces at most three frames: `verification.started` before the process runs; `artifact.uploading` for its full log once it ends (kind `log`, at most 25 MiB, cut with a marker past that); and `verification.result` with at most the last 4,000 characters and the log as evidence. A run has at most ten checks (`MAX_CHECKS_PER_RUN`), and each attempt runs at most thirty minutes (`CHECK_TIMEOUT_MS`). `verification.completed` and the terminal event follow the last check. A log that would pass the run's 100 MiB artifact budget is recorded without evidence.

The agent's own commands are not streamed either. A shell call reaches the object as `tool.requested` (more than once only while its input streams), `tool.started`, and one `tool.completed` or `tool.failed`, plus one `artifact.uploading` when its output was cut, whatever the output's size; Codex's output deltas stay unmapped. The inline output is the head of the output, cut to the 32 KiB inline limit, and once a run has committed 512 KiB of inline output (`RUN_INLINE_OUTPUT_CHARS`) every later call keeps its last 1,000 characters (`OVER_BUDGET_TAIL_CHARS`, `normalize.ts`). Whatever was cut goes whole, as the harness returned it, to a `tool_output` artifact of at most 25 MiB within the run's 100 MiB. The optional `check` and `summary.agentChecks` fields are accepted only for events an older bridge sent (record 14).

A diff is never streamed either. A patch travels inline in `diff.updated` only up to 64 KiB and while its JSON stays under 160 KiB; the file list holds at most 500 entries and is cut further until the event leaves 16 KiB of the 256 KiB event limit for the envelope. Past that, at run end and at a checkpoint, the whole patch (at most 5 MiB as read) uploads as one `diff` artifact announced just before the `diff.updated` that names it, and a turn and session diff with identical bytes share one artifact. A mid-run rebuild never uploads. Every cut sets `truncated`.

## Approval flow

1. The bridge emits `approval.requested` before the action and holds the tool call.
2. The object commits the request and moves the run to `waiting_for_approval`.
3. The person approves or rejects. A narrower action is a new request.
4. The object commits the decision and tells the bridge with a `bridge.approval` frame.
5. The bridge acts only on an outcome for the call it is holding.

Approval is never inferred from silence, a model message, or a client-only state change.

Record 09's tier table (`apps/web/worker/policy/tiers.ts`) allows two kinds of request: supplying an optional development secret that was not selected at launch, and the harness's own permission asks (`outside_project`, `secret_file`, `repeated_action`, `start_subagent`, `other_request`; record 09, "Agent permissions"). The protocol's other categories (`external_connection`, `network_expansion`, `external_action`) have nothing that could act on an approval and are refused.

For a secret:

- The request is trusted for one fact, that a tool call waits for the secret named in `resource`. The object refuses a request while another is open or outside the running run, a sixth in a run (`MAX_APPROVALS_PER_RUN`), a name not declared optional at launch, one already supplied to this generation or denied in this run, and one with no saved value. Refusals are never stored. Those an honest agent produces (a repeat while one is open, a sixth in a run, an undeclared name, one already supplied or denied) are not counted or logged; the rest are, and the fourth on a socket closes it with 4001.
- The object mints the `approvalId` and writes the title, risk, scope, and `expiresAt` itself, discarding the sandbox's versions.
- `bridge.approval` carries `pending`, then `approved`, `denied`, `expired`, or `refused`, and is never acknowledged. `pending` arms nothing: its `expiresAt` is a day ahead and the bridge ignores it. `approved` releases nothing by itself: the value arrives in a `secret` grant, and a bridge with no value answers "not supplied". An approved name also joins the names every later sandbox of the session receives.
- A denial denies the tool call and returns the run to `running`. A card that waits and how one ends are under "Cards that wait".

For a harness permission ask:

- The bridge forwards one ask at a time (`permissions.ts`, at most 16 held), and a secret request waits while a permission card is out, as a permission ask waits behind a secret card.
- It is trusted for the category, the resource it names, and the tool's kind. The resource is the tool and its path or paths, never a command's text, or for `start_subagent` the built-in subagent's name and the agent's description of the task, a shape the object checks. It is redacted like every frame and only then cut to 200 characters, so a value straddling the cut is still caught.
- The object writes the card itself (`permission-asks.ts`, `object/permission-gate.ts`) and records at most 200 a run in each sandbox (`MAX_PERMISSION_ASKS_PER_RUN`, counted in `generation_permission_count`, so a run resumed on a new sandbox counts again; past that a saved choice answers unrecorded and an ask needing a card is refused, uncounted). It either commits the request with an automatic `approval.resolved` at once, leaving the run `running`, or opens the card and moves the run to `waiting_for_approval`.
- The bridge then hears `allowed` (it replies `once`), `denied`, `expired`, or `refused` (it replies `reject` with words that tell the model to continue without it). It never replies `always`, because OnCue keeps the saved rules. Refusals share the secret gate's counters and limits; a repeat while a card is open is not counted.

### Cards that wait

A card has no deadline. Silence denies nothing; the person answers when they come back.

- **While the sandbox is up** the bridge holds the harness's call however long it takes, and arms no timer of its own. The hook that holds a Claude Code subagent start waits 25 hours (`AGENT_START_HOLD_SECONDS`), longer than the one-hour keep-alive and any sandbox's life, so the answer or the stop always comes first.
- **Parking.** A run waiting on a card counts as idle. After the longer of the idle period and ten minutes (`approvalHoldMs`, shortened locally by `ONCUE_APPROVAL_HOLD_SECONDS`) with nothing else happening, the idle stop pauses it (`run.paused`, `idle_stop`), checkpoints, and stops the sandbox, as it does for a run waiting on a question (record 11). A lifetime ceiling reached while the run waits parks it the same way instead of restarting it on a sandbox with no harness to answer. The card stays open. A session with no repository loses its files at that stop, and the card says so.
- **An answer after parking** resumes the run on a new sandbox, with a message in OnCue's words that quotes the card and says what was decided (`parkedAnswerMessage` in `worker/session/approval-waits.ts`). Allowed, the agent is told to make the call again in the same words. The object leaves the run a one-time allowance (`approval_allowance`), keyed by the run, the category, the bridge's digest of the whole resource, and the tool's kind, so the redo passes without another card, with an automatic `approval.resolved`; the allowance is used once and dropped when the run ends or the person sends another message. A subagent start is keyed by the subagent's name, so the next start of that name passes. A repeated action has no key: the new conversation has no repeats, so the message alone is enough. An approved secret joins the names every later sandbox receives. Denied, the agent is told and goes on without it.
- **The digest.** The bridge takes the SHA-256 of the redacted resource before cutting it to 200 characters and sends it as `resourceDigest`; the object stores it in `permission_ask_key` and never shows it. An ask from an older bridge carries none, so its redo asks again.
- **Reconnects.** A bridge that reconnects is sent the decision on its generation's newest card again, as a question's answer is, and drops one for a card it no longer holds. After a gap in OpenCode's event stream the bridge reads `GET /permission`, as it reads `GET /question`, and offers each waiting ask again; one it already holds changes nothing.
- **Withdrawal.** When the harness ends the held call itself (an abort, or a reject from elsewhere spreading to it), the bridge sends `bridge.withdraw` with the card's reference, an unstamped frame like an acknowledgement. The object takes it only from the current bridge, and only for an open card of this generation whose run still waits; it then ends the card as `approval.expired` with `tool_denied`, and the run goes on. The bridge keeps the withdrawn card's place, answering nothing, until the object's frame closes it, and sends the withdrawal again after a reconnect. A reference that names no open card is answered with the generation's newest card's decision.
- **Other ends.** The card ends with `run_paused`, which resumes nothing, when its run ends, when the bridge pauses the run (the turn and its held call were aborted), when the planned replacement restarts the run, when a stop revokes the credentials of a sandbox whose run still waits, and when the person sends a message to the run or pauses it. A message to a parked run ends its card and starts the run again with that message. A user's live steer of a running sandbox keeps the card. A lost sandbox keeps it: its run is interrupted, and an answer resumes it.
- **Counters** count per sandbox: at most 200 asks and ten questions in each sandbox of a run, so a run resumed after parking can ask again.

## Questions to the user

The agent may ask the user up to four questions, each with up to six choices and room for a typed answer, before it chooses an approach. Every harness asks through its own channel, and the bridge turns each into one shape (`services/bridge/src/questions.ts`):

| Harness | How it asks | How it is answered |
|---|---|---|
| OpenCode | Its own `question` tool, allowed for the primary agent alone; the `question.asked` server event | `POST /question/{id}/reply` with one list per question, or `/reject` |
| Claude Code | `AskUserQuestion`, which is offered but never pre-allowed, so it arrives as `can_use_tool` | `allow` with the original questions and an answer keyed by each question's text, or `deny` |
| Codex | OnCue's dynamic tool `oncue_ask_user`, because Codex refuses its own question tool outside plan mode | The tool's result text, one line per question and answer |
| Pi | OnCue's extension tool `oncue_ask_user`, which opens a dialog titled `oncue.question` | The dialog's value, which the extension returns as the tool's result |

OpenCode drops a tool call held open through OnCue's MCP tool server after 60 seconds, which is why questions use each harness's own channel. None of these channels has a deadline. Only OpenCode's path runs end to end in tests (`apps/web/e2e/questions.spec.ts`); the other three are unit-tested and appear in their recordings. No record shows a question asked by a real model on Codex, Pi, or Claude Code; one such run on each would settle it.

1. The bridge bounds the questions (four, six choices, the protocol's text limits), keeps positions so answers line up, redacts them with every other draft, and sends `question.asked` under its own reference. One question waits at a time: a second, or one asked with no running run, is dismissed at once, and the harness is told which rather than that the user dismissed it. OpenCode's reject carries no text, so its model hears only that the question was rejected. OpenCode keeps a waiting question across a gap in its event stream, so after each reconnect the bridge reads `GET /question` and offers what is pending; the question it already waits on, offered again, changes nothing.
2. The object admits it only from the session's current run while it is running or waiting for an approval, at most ten a run in each sandbox (`MAX_QUESTIONS_PER_RUN`, counted in `generation_question_count`) and only when none is open. It mints the `questionId` and stores the bridge's reference. A refusal is never stored; the bridge is told `refused`, and a fourth counted refusal on a socket (`MAX_QUESTION_REFUSALS`) closes it with 4001.
3. `question.resolve` answers (one list per question) or dismisses the open question. The object commits `question.answered` or `question.dismissed` and tells the waiting harness through a `bridge.question` frame, never acknowledged, which it sends again when that generation's bridge reconnects.
4. A message the user sends while the question waits dismisses it (`message_sent`) before the message is delivered, and so does the user's pause (`run_paused`), which would otherwise hold the answer until the sandbox idled. A run that ends, fails, or that the bridge pauses dismisses it (`run_ended`). The planned replacement at the lifetime ceiling dismisses it as it interrupts the run (`sandbox_replaced`): the harness's call does not exist on the new sandbox, and the restarted run's context says the question went unanswered so the agent can ask again.

There is no timeout. A running run that waits only on a question of the current run and generation counts as idle, so the sandbox stops on its normal timer; the idle stop pauses the run (`run.paused`, `idle_stop`) and the question stays open. An answer to a paused or interrupted run resumes it on a new sandbox, like Continue, and is refused in the same words as Continue when the run's model connection is not active. The run's message is "Answers to your questions:" with each question and answer quoted and clipped as the resume context quotes them, and the whole within one message's bound; the resume context (record 11) also replays each question and what became of it.

## Coding work profile

The platform, not the harness, owns what makes repository work a coding session: how the repository and base commit are provided (record 07), which checks run (records 08 and 14), the Git policy (record 07), and which approvals exist (record 09). That is why a second harness runs the same kind of work under the same rules. There is no general work-profile mechanism yet; other profiles would reuse the lifecycle, message, tool, approval, artifact, and verification families and add types only when a real need appears.

## Versioning

Every envelope carries `protocolVersion`, which is 1 (`PROTOCOL_VERSION` in `envelope.ts`); the object refuses any other value as `unsupported_version`. There is no version negotiation and no check of the bridge version before work is accepted. Compatible changes add optional fields or new event types, and readers accept older payload shapes (for example a stored `run.queued` without `effort`); stored events are never rewritten.

## Failure behavior

- **Harness exits:** The bridge sends `runtime.disconnected` with `runtime_exited` or `runtime_crashed` and the exit code, and a run still waiting on the agent ends `run.failed` at `execution`. The harness is not restarted. The next message's `run.start` is refused with `no_runtime` and moves to a new sandbox, as the next item says.
- **A `run.start` that is refused or never answered:** `settleUndeliveredStart` (`object/bridge-dispatch.ts`) decides what becomes of its run, in the turn that records the refusal, because a run left `queued` counts as working and turns the idle stop off. A run that already started or ended is left alone. While the sandbox is being stopped the run stays queued, since the stop's last step starts it on a new generation. A queued current run refused with `no_runtime` in a live sandbox begins that same stop, with its checkpoint, so the message runs on a new sandbox; it can happen once for a run, which is never `queued` again. Any other run fails with `start_refused`. A start, a model grant, or a clone grant the object gives up on after five sends (`MAX_DISPATCH_ATTEMPTS`) fails the run with `start_unanswered`.
- **Boot fails:** A clone, chown, start, or health failure sends `runtime.disconnected` with reason `boot_failed` and `expectReconnect` false; the object ends the generation as a failed provisioning.
- **A link goes half-open:** With each 15-second heartbeat the bridge sends a WebSocket ping, which Cloudflare's runtime answers without waking the object. Once a pong has come back, two heartbeat intervals with nothing heard mean the link is half-open, and the bridge drops it and reconnects. A link with no pong four intervals after its welcome says so once in the sandbox's output, since such a link is never timed out; whether the hosted edge answers pings is unverified, and a hosted session's sandbox output would show it.
- **Bridge reconnects:** The bridge's reconnect budget is per outage, not per process (`createReconnectPolicy` in `services/bridge/src/protocol.ts`). Waits start at 0.5 seconds, double to at most 5, and are jittered between half and all of that. A link that was welcomed and answered for 30 seconds (measured to the last frame or pong heard) ends the outage before it, so a sandbox survives any number of separate drops. One outage, attempts and short-lived links together, gives up after ten minutes, and the bridge exits. The object's close codes 4000 (stale generation, before or after the handshake) and 4401 (a credential it does not accept, or a session that was deleted) end the bridge at once, since every attempt would get the same answer; 4001 and every other close are reconnected after. The WebSocket upgrade has a 20-second bound, and an opened socket that is not welcomed within two heartbeat intervals is dropped.
- **Bridge disconnects:** The object waits for a reconnect and asks the provider through `getStatus` 15 and then 30 seconds after the close. Only a confirmed-gone sandbox is a loss: an executing run becomes `run.interrupted` when a checkpoint exists and `run.failed` at `execution` when none does (record 01).
- **Event rejected:** The object refuses it and, for the bounded cases above, closes the socket; the bridge reconnects.
- **Approval unanswered:** Nothing expires. The run parks with its sandbox stopped, and the answer resumes it ("Cards that wait").
- **Large output fails to upload:** The bridge emits `artifact.failed`; the tool result keeps its inline cut and claims no durable artifact. The protocol's `incomplete` tool-result kind is defined for this and not yet emitted.
- **Client disconnects:** Work continues.
- **Model request refused:** The relay reports the broker's category. On `authentication_failed`, `usage_limit_reached`, or `model_unavailable` the bridge sends `run.paused` with reason `model_failure` and aborts the turn; on the first, the object then stops the sandbox at once, with a checkpoint (record 11). Other failures are left to the harness's own retries (record 15).

## Not built yet

`../roadmap.md`, "Sessions and runs": delivering `context.add` to the harness, protocol version negotiation, and retrying a paused run. The events nothing emits are named in their families above, and recovery from a replay gap larger than the ring is under the roadmap's "Risks still live".

## Non-goals

Exposing raw harness events as the public API, preserving hidden reasoning, a universal agent protocol, storing every output byte, letting the sandbox approve its own actions, and exactly-once delivery.

## Conditions for reconsideration

Revisit the harness choice if a harness cannot expose the events OnCue needs, hold a tool call for approval, drive the supported models, recover sessions, or give reliable tool control. Revise the protocol when a real work profile cannot express its progress or evidence without leaning on opaque runtime payloads.
