# Model access and credential broker

**Status:** Approved foundation

## Purpose

Users connect their own model access, and the provider bills them directly. OnCue offers no shared platform key, so it needs no credits, balances, or quotas. A permanent provider key never enters a sandbox: the harness reaches the model through the Model Broker with a short-lived, narrowly scoped token.

## Decisions

- A provider API key is the connection method. Anthropic, OpenAI, Google (the Gemini API), xAI and Meta (the Muse API) are the supported providers.
- The user pays the provider. OnCue does not sell or reimburse it. The usage ledger below counts it for the person to see, never to bill.
- Long-lived provider credentials stay outside the sandbox; sandboxes call providers through the broker.
- One sealed envelope and keyring protect every stored user credential: model keys, GitHub user tokens, the Modal credential, development secrets, and notification channels.
- Subscription logins are reviewed provider by provider and are not built. A consumer subscription is not assumed to grant API access.
- Claude Pro or Max credentials are not used through any harness.

## Subscriptions

An API account and a consumer chat subscription are different products, billed differently. API keys have documented behaviour and clear billing, so they are the foundation.

No subscription connection is built. `model_connection.auth_type` accepts `subscription`, but creation writes only `api_key`. Any that is built would use a provider-authorized browser or device-code flow; OnCue would never ask for a password, copy cookies, or accept a pasted session token. It would also mean holding and refreshing the user's OAuth tokens and reproducing the harness's subscription request path, whose terms exposure is the reason it is not here.

Whether a consumer subscription may be used with a third-party tool is a question for Anthropic's terms ([consumer terms](https://www.anthropic.com/legal/consumer-terms), [commercial terms](https://www.anthropic.com/legal/commercial-terms)), and the code cannot check it. Claude Code reaches Anthropic through the broker on the user's API key like any other harness, and a deployment enables it in its allowlist (record 02, "Harnesses").

## Model connection record

`model_connection` (`apps/web/migrations/0003_model_connections.sql`, rebuilt by `0032_model_connection_providers.sql`) belongs to one workspace:

| Column | Meaning |
|---|---|
| `connection_id` | OnCue identifier |
| `workspace_id` | Owning workspace |
| `provider` | `anthropic`, `openai`, `google`, `xai` or `meta`. The CHECK holds it only to a format (2 to 32 lower-case letters, digits and hyphens, starting with a letter), so a new provider needs no table rebuild; the Worker parses it against the providers it has an adapter for (`parseProviderId`) before any write, and skips a row naming one it does not know: not listed, refused for a run, absent to a key check, and denied at the broker |
| `auth_type` | `api_key` or `subscription` |
| `credential_reference` | The sealed credential envelope |
| `status` | `active`, `invalid`, `expired`, `revoked`, or `attention_required` |
| `provider_account_hint` | Non-secret label for the account |
| `expires_at` | Provider expiry, when one exists |
| `last_validated_at` | Last time the provider accepted the key: at connect or replace, and at each key check that passes |
| `created_at`, `updated_at` | Timestamps |

There is deliberately no model, default flag, or display name: the connection says which account, the run says which model (record 15), and the displayed name is derived from the provider and account hint (`apps/web/worker/broker/connections.ts`).

A create or replace validates the key against the live provider before any row is written, so a known-bad key is never stored and there is no transient "validating" status. The saved key is never shown again.

A workspace holds one key per provider: `POST /api/model-connections` answers 409 `already_connected` while a non-revoked key exists. `PUT /api/model-connections/:id` replaces the key under the same id, so sessions using it continue. `POST /api/model-connections/:id/revoke` revokes it. `POST /api/model-connections/:id/recheck` asks the provider about the stored key now (see "Key checks"). `GET /api/model-connections` lists them. The screen is Settings, Model providers (`apps/web/src/features/settings/ModelProvidersSection.tsx`): one card per provider with Connect, Re-check, Replace, and Revoke, where Revoke says how many active sessions still use the key (counted from `session_index.model_connection_id`, migration `0012_session_model_connection.sql`, which names the connection of the session's latest run and follows a change of model, record 15). Home and the session screen read the workspace's keys from `/api/me`, so every change made on this page refreshes that; otherwise Home would go on offering a key that was just revoked.

## Key checks

A key that validated when it was connected can stop working later: revoked at the provider, expired, or its account closed. A key check asks the provider about the stored key again with the adapter's `validate` (`GET /v1/models`, which costs nothing) and reduces the answer to one of three verdicts (`apps/web/worker/broker/key-check.ts`):

| Verdict | When | What is written |
|---|---|---|
| accepted | The provider answered the models list | `status` becomes `active` (from `active` or `invalid`) and `last_validated_at` moves |
| rejected | The provider answered `authentication_failed` (401 or 403) | An `active` connection becomes `invalid`; `last_validated_at` keeps the last good time |
| inconclusive | Anything else: a rate limit, a provider error, no route, or no answer within three seconds (`KEY_CHECK_TIMEOUT_MS`) | Nothing |

A check never throws and never outlasts its timeout, which aborts the request. Each write names the sealed value that was checked (`recordKeyVerdict` in `connections.ts`), so a verdict on a key that was replaced or revoked while the provider was being asked changes nothing.

Three things run a check:

- **Session creation** (`preflightModelKey` in `apps/web/worker/routes/sessions.ts`). After the request is admitted and before any `session_index` row or sandbox request, in parallel with the repository read. A rejected key refuses the create with 409 `model_key_rejected` (naming the provider and the connection), and Home says which provider rejected the key, keeps the draft, links to Settings, and reads the workspace's keys again. An inconclusive check starts the session anyway: an unreachable provider says nothing about the key. A key validated within the last ten minutes (`KEY_CHECK_FRESH_MS`) is not asked about, so a burst of sessions costs one provider call. The fake driver is never checked.
- **The forwarding path**, before it marks a connection invalid (see "Forwarding").
- **Settings, Re-check.** Answers `{ connection, check }` with `check` one of `accepted`, `rejected`, or `unreachable`. A revoked connection holds no key and answers 409 `revoked`; a sealed value that will not open answers 503 `broker_failure` rather than blaming the provider.

Nothing checks keys on a schedule.

## Credential storage

Credentials are never stored in plaintext in D1, R2, Durable Object storage, events, logs, or artifacts.

`apps/web/worker/broker/envelope.ts` seals a credential with AES-GCM under a key derived by HKDF from `ONCUE_BROKER_KEYRING`, a Worker secret listing key versions newest first. The newest seals; any listed version opens a value that names it, so rotation is prepending a key, not re-encrypting rows. Each value has a unique nonce and records its key version. The same secret derives, under a different purpose, the HMAC key that signs broker tokens, and the two keyrings are distinct types so one cannot be passed for the other.

The envelope binds its context as additional authenticated data: `connectionId|workspaceId|provider`, where "provider" is a discriminator per credential kind (a model provider, `github_user_token` or `github_refresh_token`, the Modal token, a development secret, a notification channel, a tool connection's grant or sign-in value). A ciphertext moved to another row or presented as another kind fails in the authentication tag. Only nine files outside tests import `openCredential` from `envelope.ts`: the broker's `forward.ts`, `key-check.ts`, and `title.ts` (the three places a model key exists in memory, each for one provider exchange, none returning or logging it), `worker/connections/flow.ts` and `worker/connections/store.ts` (a tool connection's sign-in values and grant, below), `worker/github/install.ts`, `worker/modal/connections.ts` (inside `openModalCredential`), `worker/notifications/store.ts` (the webhook's and the push subscriptions' secrets, record 17), and `worker/secrets/store.ts`. Audit that set by what imports it from the envelope module, not by grepping the bare name: the session object has an unrelated method of the same name, which opens the workspace's Modal pair through `openModalCredential`.

Cloudflare Secrets Store and AI Gateway are not the per-user store, because their account-level limits and token scoping do not give a user-by-user boundary.

### The Modal credential

The Modal credential creates compute, which spends money for as long as it runs with no per-call ceiling. Modal offers scoped service users only on paid plans, so a user on the free plan connects a personal token with authority over their whole Modal workspace. Onboarding says what OnCue can do with it and recommends a dedicated Modal workspace (record 13). The credential never enters a sandbox: it is opened only in control-plane code (the Worker's routes and the session object, through `openModalCredential`), passed to the sandbox controller on the request that needs it, and never written to an event, log, artifact, or error.

## Model Broker

```text
harness in the sandbox
        |  loopback relay attaches a short-lived OnCue token
        v
OnCue Model Broker (Worker)
        |  user's decrypted provider key
        v
model provider
```

### Tokens

A broker token (`apps/web/worker/broker/tokens.ts`, format `ot1.`) is HMAC-signed and scoped to one session, one sandbox generation, one connection, one workspace, one model, and the run's effort. It is valid ten minutes (`TOKEN_TTL_MS`) and can be refreshed, but never past 24 hours from its first issue (`TOKEN_REFRESH_WINDOW_MS`), however often it is renewed. It is accepted nowhere except the broker's routes, so it cannot read sessions, repositories, artifacts, or other connections.

Tokens are signed rather than stored. Revocation needs no token table because every forward reads the connection row anyway: a revoked connection, or a generation at or below `session_index.ended_sandbox_generation` (written when the object revokes a generation's credentials, record 11), is refused on the next forward or refresh.

The object mints the token for the connection the run was recorded with and sends it as a `model` grant after the bridge's handshake (record 04). A later run in the same generation on another effort, model, or connection gets a fresh grant ahead of its `run.start`, since a token fixes all three (`planDispatch` in `apps/web/worker/session/dispatch.ts`). The relay keeps only the newest token. An earlier one is not revoked by name: it stays valid at the broker until it expires or its generation ends. An owner-authenticated issue route (`POST /api/sessions/:id/broker-token`) exists, but the bridge does not use it.

### Forwarding

`POST /api/broker/sessions/:sessionId/forward/:shape` is the forwarding route (`forward.ts`). A wire shape is one provider API's request and answer format (`shapes/`): `anthropic-messages` (Anthropic's Messages API), `openai-responses` (the Responses API, which OpenAI, xAI and Meta serve), and `google-generate-content` (Google's `generateContent`). Each provider adapter names the shapes it accepts. The route may carry more path and a query after the shape, for a shape that puts the model there. Only the Google shape does: `/{v1|v1beta}/models/{model}:generateContent`, or `:streamGenerateContent` with exactly the query `alt=sse`; the other two take neither, and any other path or query is denied, so a key can never ride in the query. The older `POST /api/broker/sessions/:sessionId/v1/messages` stays for a bridge built before the shape route, and speaks the connection's provider's own shape. Remove it once no running sandbox can hold such a bridge.

The broker verifies the token and that its session matches the path, reads the connection, and denies a shape the provider does not accept and a request whose model, in its route or its body, is not the token's model. The shape then holds the body to the run (`enforce`):

- **Effort.** The run's effort is written into the shape's own field when the body names none (`output_config.effort`, `reasoning.effort`, `generationConfig.thinkingConfig.thinkingLevel`), and a body that names another anywhere it can be changed is denied: at the top level, in an Anthropic system message's own `output_config`, in an OpenAI `configuration_update` input item, in the older top-level `reasoning_effort`, or as a Google `thinkingBudget`, which picks a level of Google's choosing. Google's fields are read under both of the spellings its API accepts (camelCase and snake_case), and one named twice with two values is denied. Denials answer like a wrong model.
- **Price tier.** Anthropic's `speed` other than `standard`, `inference_geo` other than `global`, and a `service_tier` other than `auto` or `standard_only`; OpenAI's `service_tier` other than `auto` or `default`; Google's `serviceTier` other than `standard`. These change the price and the ledger prices the standard rate.
- **Tools the provider runs.** Anthropic's web search, web fetch and code execution; on the Responses shape web search, file search, code interpreter, image generation, remote MCP, and xAI's X search, collections search, attachment search and code execution; and every Google tool but function declarations (search, maps, code execution, URL context and the rest) are charged per call outside the tokens, which the ledger does not count. They pass through as they did before the wire shapes, because Codex's and Claude Code's web search use them (`PROVIDER_RUN_TOOLS` in `broker/shapes/shape.ts` is `pass`). Set to `strip`, they are removed from `tools` rather than refused, because a harness may list one by default and the model then simply has no such tool, and a `tool_choice` that forces one is refused. Anthropic's `mcp_servers` are refused either way.
- **State the provider keeps.** OpenAI's `previous_response_id` and `conversation`, which bill every earlier turn again and keep content at the provider, and `background: true`, which keeps billing after the sandbox has gone, are refused, and so is Google's `cachedContent`, an explicit cache Google stores and bills by the hour (its implicit caching is allowed and priced as cache reads). `store` is passed as the harness sent it.

A price tier, a forced hosted tool, stored state and a background request are answered `request_rejected` (400, not retry-safe) with a message naming the rule, and logged as `broker.forward` with result `refused` and the rule as `errorCategory`. A body the shape did not change goes upstream byte for byte. The broker then opens the key in memory, and the provider adapter (`providers/`) sets the credential header and pins the provider's API version; the broker posts on the shape's own path (`/v1/messages`, `/v1/responses`, or the Google route's version and method under the token's model) and streams the response back. Google's key goes in `x-goog-api-key`, the others as a bearer. Each adapter lists the extra request headers it passes upstream (`anthropic-beta` for Anthropic, `x-grok-conv-id` for xAI, which routes a conversation to its cache, none for the rest).

A provider that refuses a model request as unauthorized has not yet condemned the key: a key the provider still accepts may not be allowed that model or endpoint. So before anything is written the broker runs a key check with the key it already holds:

- **rejected:** the request is answered `authentication_failed` and the connection is marked `invalid`.
- **accepted:** the connection stays `active`, its `last_validated_at` moves, and the request is answered `model_unavailable`, which pauses that run alone (record 15).
- **inconclusive:** the request is answered `authentication_failed` and the connection is left alone. The run pauses; the next session's check, or Re-check, settles the key.

The check is in the response path, so it is bounded and cannot throw; the row is written outside it (`waitUntil`). Neither can turn the provider's clean refusal into a 502.

The broker records non-secret metadata and categorized failures. It does not keep the conversation; that stays with the session object and the harness.

### The usage ledger

The broker reads the provider's own usage counters out of every answer it forwards, as the bytes pass (`stream-usage.ts`), and logs them (record 18). The reader (`packages/models/src/usage-reader.ts`) is a small streaming JSON reader shared with the bridge's relay. Each shape names the exact paths where its answer states a count (`message.usage.input_tokens`, `response.usage.input_tokens`, `usageMetadata.promptTokenCount`, and so on), from the root of one server-sent event or a whole body; the reader keeps only the key it is in, a number's digits and the one answer id a shape asks for, each capped, and never the answer. A count the model writes, in its text or in a tool's arguments sent as an object, sits under another path and cannot match. Within one event Anthropic's `usage.iterations` entries are summed; across events each counter keeps its largest figure. When an answer lists its attempts, their sum is the bill, since the top-level counts leave compaction and fallback attempts out. It also reports each answered call to the session's object, which keeps the sums per provider and model and states them on the timeline as `usage.updated` (record 04). They count every call the session's token made, whether or not the call left a message on the timeline, which is what the session's estimated cost needs (record 13).

- **What is counted.** One report for each forwarded call the provider answered with a 2xx status, once the answer's last byte has passed or the answer was cut off (the reader gave up, or the provider's stream failed). The one call the control plane makes itself, to name the session (`title.ts`, record 15), is reported the same way from its answer, named or not. So is a side chat's answer (record 13, "Side chat"), which the session object asks itself on the session's connection (`broker/side-answer.ts`) and adds through the same `recordUsage` without a request, since it is already in the object. A refused request, a token count, and a key check are not in the ledger.
- **Under whose name.** The connection's provider and the token's model, which the broker authorized the call for (`forward.ts`). The answer's own `model` string is never used. The token carries no run or agent, so the ledger is per model only.
- **Token kinds do not overlap** (`usage-ledger.ts`): uncached input, cache reads, the short-lived cache write, the 1-hour cache write, output, and reasoning where the provider reports it apart. Anthropic's counters are taken as reported, with the 1-hour part taken out of its write total. OpenAI counts cache reads and writes inside its input and reasoning inside its output, so those are subtracted. OpenAI's cache-write field and its 272,000-token long-context line are read from its documentation; a run on a live OpenAI key would check them.
- **A call cut off partway** counts the input it had already named and none of its output, and adds one to the model's interrupted calls. Anthropic names its input in the stream's first event; OpenAI is expected to name usage only at the end, so there only the interrupted count moves. Whether either provider bills a call cut off this way, and for how much of its output, is not verified.
- **How it reaches the object.** `recordUsage` on the forward's dependencies, supplied by the route as a call to the object's `POST /internal/usage` (`routes/broker.ts`), registered with `waitUntil` while the request is handled and made when the answer ends. It carries numbers and the two ids, never a header, a key, or text. It is not retried: a failed call is logged as `broker.forward.usage_report` with no detail, and that model call is missing from the ledger.
- **What the object does with it** (`worker/session/object/usage.ts`). It checks every field and refuses a body with any other shape. It writes nothing for an object with no session, or a session being deleted or erased. Otherwise one statement adds the call to its model's row (`model_usage`), holding the ledger to 16 models; a seventeenth is refused and logged. `usage_mark` holds when the ledger began, which is when the run current at its first call was queued, so a reader can tell the runs it covers from earlier ones. Record 01, "Read cost", gives the reads, the writes, and how often the totals are stated.
- **Where it goes next.** At each run's end, and when a sandbox stops, the object hands the ledger's growth since the last hand-over to the session's current run and projects the run's totals to D1 for the usage view (record 03, "Usage"). Because the token names no run, a call is counted to the run current when it is handed over: a call reported after its run ended, or made between runs, goes to the next run that ends or to the latest run when its sandbox stops.

Two limits are known. Whether a reader's disconnect in production reaches the answer's stream as a cancel is unverified: the Worker tests show the report made after a reader cancels, but could not make the runtime turn a dropped client into that cancel, so a call the agent's client abandons may be lost to the ledger. An answer that lists its attempts in `usage.iterations` is billed by their sum, each at the run's model's price; an attempt on another model (a server-side fallback) is still priced as the run's model.

### Cost

The broker prices each call when it ends, and the session object stores the figure. Nothing prices a call again later, so a price change touches only the calls made after it.

- **Where the prices live.** `packages/models` holds one entry per model: ids and older aliases, the window, the input cap, the output limit, effort, a named counting rule, dated price schedules, and the provider pages each fact was read from, with the date. A schedule has tiers, each starting at a token count with its provider's edge: Haiku 5.5's is over 100,000, OpenAI's over 272,000, xAI's at or over 200,000, and Muse Ember's over 200,000. Google's prices change by date: Gemini 4 Carbon's introductory price ended on 2026-11-30, and Gemini 3.8 Flash doubles from 2027-01-01. The tier a call reaches prices all of it. A tier carries input, cache read, the short-lived and long-lived cache writes, and output, where reasoning is billed. The Worker's catalog is built from it. Only the Worker imports the package; the browser and the phone read prices from the API, and tests in both and the phone's bundle check refuse the import.
- **One call.** `usageReportOf` (`usage-ledger.ts`) counts the call by its model's rule, or its provider's for a model OnCue does not carry (Google takes cache reads out of the prompt, with tool-use prompt tokens added to it, and reports thinking beside the answer; xAI and Meta count as the Responses API does), so no token is in two kinds, drops the output of a call cut off partway, and prices it with `costOfCall` at the schedule in force on the day the answer ended, in UTC, by the whole call's input, cache included. A count is in picodollars per token and the sum is rounded once, to whole nanodollars (a billionth of a dollar). The report gains `costNanoUsd`, `costSource` (`list`, or `unpriced` for a model or date OnCue has no price for) and `priceFrom`, the schedule's first day. All three are optional, so a report from an older Worker still parses, and counts as an unpriced call.
- **Stored.** `model_cost`, one row per `model_usage` row, keyed the same and written in the same transaction (`session/object/usage-cost.ts`): the cost so far, priced and unpriced calls, and the last schedule used. The session object stores what it is given and prices nothing.
- **Calls from before costs were stored.** A model's first priced call keeps the tokens recorded before it as the row's baseline. When the cost is read, the baseline is priced once at the schedule in force on the ledger's `since`, all at the first tier, because a sum says nothing of any one call's size, and it is reported as an estimate with the number of its calls that read past a line.
- **Read.** `sessionCostOf` returns `{ since, models, totalNanoUsd, partial }`; each model gives its stored cost, priced and unpriced calls, `priceFrom`, and its estimate, if any. It is the one reading of stored cost: the server totals that a later workstream builds sum its `totalNanoUsd`. It reads the mark and at most 16 rows. `GET /api/sessions/:id/cost` answers the owner with it, `{ cost: null }` before a first call and after a delete.
- **Why a route and not the event.** The `usage.updated` payload is parsed strictly, so an installed client drops the whole event when it gains a field. The event is unchanged; a client reads the route again whenever the event's call count or `since` moves, and shows the stored figure in place of its own estimate. A client on an older Worker, which has no route, keeps its estimate.

### Spending limit

Each session has a model-spending limit, so a run cannot spend without bound on the person's own key. By default it warns at $1 and pauses at $2 a session. It counts model spend only; Modal's compute is billed to the person's Modal account and is not counted.

- **What is spent.** `spentFromLedger` in `worker/session/spend.ts` prices the ledger's rows at the catalog's list prices (`findModel`), each token kind at its own price, reasoning as output, and a 1-hour cache write at the short write's price where the catalog lists none. The sum rounds up to a whole cent, so a limit is never reached late by rounding. A model the catalog has no price for is left out. It is an estimate from the provider's own counters, not the provider's bill: discounts, batch prices, and a call missing from the ledger are not in it. This one function is the only place cost is computed for the limit, so a better source replaces only it.
- **When it is checked.** After every report the ledger adds (`checkSpend` in `object/spend-gate.ts`). Past the warning and under the limit, the object commits `spend.limit` `warned` once a session. At or past the limit while the current run is running, it commits `spend.limit` `paused` and its own `run.paused`, reason `spending_limit`, and the sandbox stops at once with a checkpoint, as on a rejected key (record 11). A run waiting on a card makes no calls and is not paused; with no run working nothing is paused, and no warning is given past the limit either.
- **Continue.** The pause shows a card in both apps: "Continue with $1.00 more" sends `spend.raise`, and Stop is `run.cancel`. The object refuses a raise for a run the limit did not pause, past the ceiling of $1,000, or while the pause's stop is still under way (the card's Continue works again once it has stopped); otherwise it sets the limit $1 (`SPEND_RAISE_CENTS`, never a client's number) past the higher of the limit and what was spent, so a session already past its limit (a ledger older than the limit) is not paused again by its next call, commits `spend.limit` `raised`, and resumes the run on a new sandbox with a message saying how far it may now go. A message sent from the composer to a run the limit paused resumes it as any Continue does, without raising the limit, so its first model call pauses it again.
- **The workspace's amounts.** Settings, Spending limit, in both apps, saves them in D1's `workspace_limits` (migration 0034) through `GET /api/limits` and `PUT /api/limits/spend`, each a whole number of cents of at most $1,000, the warning at or below the pause. A session reads them when a run starts (`refreshSpendLimits`), so a change reaches each session at its next run; a failed read keeps the copy it has, which is the defaults for one that never read any. A row the table's checks should have refused reads as the defaults.
- **Where it is held.** The object's one-row `spend_limit` table: the amounts, what the card added, whether the warning was given, and the run the limit paused.

### The relay

The harness reads its provider configuration once at start, so the bridge runs a loopback relay (`services/bridge/src/relay.ts`, `relay-server.ts`) that attaches the current token to each request. The agent may use the selected model through it but cannot read the token.

- It listens on `127.0.0.1` only and accepts three kinds of path (`RELAY_SHAPES`): `POST /v1/messages`, `POST /v1/responses`, and Google's `POST /{v1|v1beta}/models/{model}:generateContent` or `:streamGenerateContent?alt=sse` (`RELAY_GOOGLE_PATH`). Everything else is refused, including any other query. Each goes to the broker's route for its shape (`/forward/anthropic-messages`, `/forward/openai-responses`, `/forward/google-generate-content` with the path and query after it), so the Worker must be deployed before an image carrying this bridge (record 20, "The order").
- It forwards only `content-type`, `accept`, `anthropic-version`, `anthropic-beta`, and `x-grok-conv-id`, drops any `authorization` or `x-api-key` the agent sent, and sets the bearer itself.
- It runs as the bridge's Unix user and holds the token in process memory, never in a file or an inherited environment variable. That Unix-user boundary is weaker than a separate container's, and test C covers it (record 02, "Test C").
- It refreshes on a timer at half the token's remaining life against `POST /api/broker/token/refresh`, keeps the current token when a refresh is refused, and reports every refused forward to the bridge by the broker's failure category so the run can pause (record 04).
- When the agent's client disconnects (a cancelled turn), it aborts the upstream request, so the provider stops generating what nobody will read and the user is not billed for it. It gives the broker five minutes to answer with headers and a streamed answer five minutes between bytes (`RELAY_HEADERS_TIMEOUT_MS`, `RELAY_IDLE_TIMEOUT_MS`), and a refresh thirty seconds.
- It reads two things out of a successful Anthropic answer as the bytes pass, and nothing else: the id the provider gave the answer (`msg_…`) and the provider's four usage counters (input, output, cache read, cache write), as integers (`createAnswerUsageReader` in `relay.ts`), with the broker's own reader and Anthropic's paths. The bytes go on unchanged and in order, nothing read is logged, and no text, tool input, or header is read. A counter or an id the model writes sits under another path, so it cannot match. Once the whole answer has passed it hands the id and the counts to the session's harness client (`onAnswerUsage`); an answer cut off partway is not reported, as the broker logs none for one either. Only Claude Code's client takes them, to count a subagent's answers (record 04, "Token reports"). Both use one reader and one set of paths, and both readers' tests read one stream fixture (`packages/protocol/src/testing/model-stream.ts`), so they cannot come to different counts for one answer. An answer on `/v1/responses` is not read.

Each harness points its provider at the relay with a placeholder key the relay discards, or with none:

- **OpenCode** through its Anthropic and OpenAI Responses clients, its Google client (`@ai-sdk/google`, at the relay's `/v1beta`) and, for xAI and Meta, its OpenAI client at the relay's `/v1`, all declared whichever model it starts on, with every catalog model the grant lists, so a later run can be prompted on another model (record 15).
- **Codex** as a Responses provider with no OpenAI login (`requires_openai_auth = false`).
- **Pi** through OnCue's extension, as `google-generative-ai` for Google and `openai-responses` for xAI and Meta, whose `thinkingLevelMap` sends each level the model documents as OnCue's own word and marks the rest unsupported, so Pi names the run's effort instead of clamping `xhigh` and `max` to `high`. For an Anthropic model with levels it also asks for effort-steered thinking.
- **Claude Code** through `ANTHROPIC_BASE_URL`, started naming no effort (`CLAUDE_CODE_EFFORT_LEVEL=unset`) so the broker writes the run's, and with every model alias and its subagent model set to the run's model, the only one the token allows.

All four have made real model calls through the relay in a real sandbox, with Anthropic and OpenAI. No harness has yet called Google, xAI or Meta through it; that is unverified.

## Why the permanent key stays outside the sandbox

Repository code and agent commands run in the sandbox. A permanent key in an environment variable there could be read and copied by either. A short-lived token scoped to one session, one generation, one connection, and one model limits what a sandbox compromise can take, and it is refused everywhere except the broker.

## Model selection

The Worker owns the catalog (`apps/web/worker/broker/providers/catalog.ts`), built from `packages/models` ("Cost" above): for each provider, model ids, display names, context windows with the input cap where the provider sets one below the window (`maxInput`, which a run's recorded window takes, and which the model grant tells the harness, held lower where `HOLD_UNDER_LONG_CONTEXT` holds a provider under its long-context line; record 04), list prices as of `PRICES_AS_OF` with cache read, short-lived write and Anthropic 1-hour write prices as of `CACHE_PRICES_AS_OF` (the browser's cost estimate reads them), each model's long-context line with its provider's edge, the effort levels each model documents, a status, and the recommended row. A status is `current`, `legacy` (offered under a label), or `history_only`: a retired model, kept so old sessions still name and price it, which the API sends apart from the catalog as `retiredModels` and never offers. Session creation refuses a model the provider's catalog does not hold or one that is retired (`model_unavailable`), and an effort the model does not offer (`effort_unsupported`). Record 15 has how a later run changes either, and what each run records.

A local Worker can be pinned to certain models: `ONCUE_MODEL_ALLOWLIST`, honoured only when `ONCUE_ENV` is `local`, makes session creation refuse any other model with `model_not_allowed`, and the session object refuse a change to one (`apps/web/worker/broker/model-guard.ts`). `pnpm dev:live` sets it to the one model live testing may use, `claude-sonnet-5`. The hosted Worker ignores it.

OnCue never changes models or providers on its own (record 15).

A bridge built before Google, xAI and Meta refuses a whole model grant that names a provider or the `minimal` effort it does not know. So the bridge names what it can do in its `bridge.hello` (`capabilities`, read with a bound and kept on the socket's attachment), and a grant to one that does not name `five_providers` carries only Anthropic and OpenAI rows without `minimal`, and no facts for a model outside them. A session on a newer provider started while such an image still runs fails at its grant; deploying the image closes that.

### Prompt counts

For the context meter (record 13) the broker counts what an agent's call carries besides the conversation, exactly, with the provider's own counter and the session's own key (`apps/web/worker/broker/prompt-counts.ts`, which holds every bound below).

- **What is counted.** Only Anthropic calls, with `POST /v1/messages/count_tokens`, which is free. OpenAI documents `POST /v1/responses/input_tokens`; it has not been tried with a person's key, so OpenAI calls are not counted. Only a call that offers tools is counted, since one without (OpenCode's title request) is not the agent's turn.
- **How.** Four counts, each with one minimal message, are made cumulatively so the parts add up: the message alone, with the system prompt, with the harness's tools, and with OnCue's (those named `oncue_*`, or `mcp__oncue__*` on Claude Code). Each part is a difference, and the provider's tool-use preamble falls to the harness's tools. Repository instructions a harness puts inside its one system block are counted as part of the system prompt rather than split out on a guess.
- **Never in the request's path.** A forward answers at once with the `x-oncue-prompt-tokens` header carrying the prompt's key (16 hex characters of a SHA-256 of the prompt with its `cache_control` breakpoints removed) and the counts the isolate already holds, or a status, and starts the counts with `waitUntil`, carrying the forward's `anthropic-beta`. A body too deep to read is not counted.
- **Kept** per isolate by that hash (at most 256 prompts, least recently used first out), so a prompt is counted once.
- **A failure gives no counts, never a guess.** The status stays `pending` after one failure and becomes `unavailable` after two, and the same prompt is not counted again for a minute.
- **Two caps** keep counting from using up a key's rate limit, which a person's sessions share: after the counter answers 429 the isolate counts nothing for that connection for a minute, and at most 10 distinct prompts are counted per session in 10 minutes. Past either the status is `unavailable`.
- No prompt text is stored or logged, only hashes and integers.

## Failure behavior

- **Invalid key:** Once a key check confirms the rejection, mark the connection invalid and ask the user to replace it. At session creation this refuses the create before a sandbox exists; mid-run it pauses the run.
- **Unauthorized request on a key the provider still accepts:** Pause that run as `model_unavailable` and leave the connection active.
- **Provider limit reached:** Pause the run (`usage_limit_reached`) without trying another connection.
- **Provider outage or other temporary failure:** Left to the harness's own retries against the same selection; then the run pauses for the user.
- **Broker unavailable:** The session is preserved and the user can retry later.
- **Connection revoked during a run:** The next forward is refused.
- **Generation stopped, lost, or replaced:** Its token is refused on the next forward or refresh, through `session_index.ended_sandbox_generation`.

## Tool connections

A tool connection is an outside account a person signs in to from Settings so a session can use it, such as a Notion workspace. Notion is the only provider, and only its read tools are offered. Sign-in, the stored grant, refresh, revocation, the catalogue, and a session's reads are built. Code: `apps/web/worker/connections/`, routes in `worker/routes/connections.ts` and `worker/routes/session-connections.ts`, the session object's side in `worker/session/object/tool-connections.ts`, D1 tables in migration 0033.

### Where the grant lives

The control plane holds the grant and makes every call to the vendor itself. No token, client value, or vendor address enters a sandbox; the session will name a tool and its arguments and receive the result. Notion's hosted MCP server is reached by OAuth only, so OnCue cannot narrow the grant at Notion: it narrows it with its own catalogue, which is the only list a session will see.

- **Catalogue** (`connections/catalogue.ts`, `providers/notion.ts`). Each tool has OnCue's own name, one-line description, a strict JSON schema (`additionalProperties: false`), a check that maps its arguments onto the vendor's, and a kind (`read` or `write`) that OnCue decides, since a server's annotations are not trusted. No vendor text reaches the list, so a changed vendor description cannot instruct the model. Notion's reads are `search`, `read_page`, `read_comments`, and `read_view`; its writes (`create_page`, `add_to_page`, `edit_page`, `set_properties`, `comment`) are listed and never offered. `lookupTool` refuses a write and any unknown name.
- **Deployment switch.** `ONCUE_CONNECTIONS` is a comma-separated list of provider ids. Unset means connections are off: Settings lists nothing and every start is refused. Unknown ids are ignored.
- **Vendor addresses.** Every request goes to a host on the provider's list, over https, with redirects refused and answers capped at 1 MiB (`connections/http.ts`). The vendor's metadata must name exactly the expected issuer and resource, or sign-in stops (`vendor_mismatch`).

### Sign-in

OAuth 2.1 with PKCE (S256), a single-use `state` whose SHA-256 alone is stored, the RFC 8707 `resource`, and the RFC 9207 `iss` check when the vendor advertises it. There is no client secret.

1. `POST /api/connections/{provider}/start` with `{returnTo: "web" | "phone", returnAddress?, reconnects?}`. OnCue reads the vendor's metadata, picks a client id, stores a `tool_connection_flow` row (ten minutes; the verifier sealed), and answers with the vendor's address.
2. The vendor sends the browser to `GET /api/connections/{provider}/callback`. It needs no OnCue sign-in and exchanges nothing: it consumes `state`, checks `iss`, seals the code into the flow row with the hash of a new one-time finish value, and redirects (no-store, no-referrer) to the return address with `flow` and `finish`. A refusal or an unknown `state` redirects with `result=declined` or `result=ended`.
3. The signed-in client posts `{flow, finish}` to `POST /api/connections/finish`. One `DELETE … RETURNING` claims the row only for the user who started it and only before it expires, so a code is exchanged at most once and a stolen finish value is useless to anyone else.

The return address is a fixed list, never one from the request: the web's own `/settings/connections`, the phone's `oncue://connections/finished`, and, on a local stack only, Expo Go's `exp://` address on a private network (`connections/return-address.ts`). The web reads the answer from the address fragment and clears it; the phone reads it from the system sign-in sheet's result or, when the system opens the app by its link instead, from the `connections/finished` route, and spends it once (`apps/mobile/src/auth/connection-sign-in.ts`).

Client id: a deployment on https publishes its client document at `/api/connections/client.json` and uses that address as its id, when the vendor supports client documents. A deployment on plain http (a local stack) registers itself at the vendor and keeps the id in `tool_oauth_client`, keyed by issuer and callback address.

The same outside account connects once: a sign-in that returns an account already connected replaces that row's grant, and the old grant is revoked at the vendor only after the new one is stored. `reconnects` names the row a Reconnect button means to replace; when the vendor returns a different account, that row is disconnected and the new account gets a row of its own. A grant that cannot be stored (a concurrent sign-in won) is revoked at once.

### Grant, refresh, and revocation

`tool_connection` holds the access and refresh tokens sealed, each with its own envelope context (`connections/envelope-context.ts`), and a `grant_version` that every write of a token must match, so a late writer cannot overwrite a newer grant.

- **Refresh** (`connections/refresh.ts`). A caller refreshes when less than ten minutes are left. It first takes a 60-second lease on the row with a conditional `UPDATE`; every other caller re-reads the row for up to four seconds and uses what the refresher stored. Refresh tokens rotate and replaying one can end the grant, so two refreshers never run at once. A refresher that loses its write revokes what it received. `invalid_grant` is final: the row becomes `reauth_required` with its tokens blanked. A network error or a 5xx leaves it active.
- **Grant lifetime.** Notion keeps a grant at most 180 days after sign-in whatever refreshes happen (`grant_expires_at`); Settings shows "Reconnect by" and warns in the last fourteen days.
- **Disconnect** (`DELETE /api/connections/{id}`). Ends the row first (status `revoked`, token references blanked), deletes its repository defaults, writes an `audit_entry`, then asks the vendor to revoke (RFC 7009). The answer says whether the vendor confirmed it; when it did not, Settings tells the person where to remove access at the vendor.
- **Test** (`POST /api/connections/{id}/test`) lists the vendor's tools and reports whether every tool OnCue uses is there. It calls no tool.

`audit_entry` gets `connection.connected`, `connection.reconnected`, and `connection.disconnected`, naming the connection and provider and nothing the vendor said.

### Talking to the vendor

`connections/mcp-client.ts` is a small MCP client: JSON-RPC over HTTP, the stateless 2026-07-28 protocol first and the 2025 session protocol when the server asks for it. It sends only `tools/list` and `tools/call`, and only for catalogue tools.

### The local double

`apps/web/worker/test/notion-double.ts` stands in for Notion's hosted MCP server and authorization server: metadata, registration, a consent page with a workspace choice and Decline, token exchange with rotating refresh tokens, revocation, and the MCP tools, with switches for outages and refusals. Unit tests use it in process; `pnpm dev` and the Playwright `connections` project serve it on its own port (`apps/web/e2e/notion-double-server.ts`). A local Worker sends Notion's traffic to it only when `ONCUE_NOTION_DOUBLE_ORIGIN` names a loopback origin; a hosted Worker ignores the setting.

### Choosing connections for a session

A connection is off in every session until its owner picks it. The choice is `[{connectionId, access}]`, at most ten (`CONNECTION_LIMITS.maxChosen`); `access` is `read` or `read_write`, and only reads are offered whichever is stored.

- **At create.** The create request's optional `connections` list. The Worker checks every id against the owner's workspace (not disconnected, and from a provider `ONCUE_CONNECTIONS` enables; one needing reconnecting may be chosen and its calls are refused until it is) and refuses the whole request with `400 {error: "invalid_request", reason: "connections"}` otherwise (`connections/session-choice.ts`). The object stores the list in `session_tool_connection` in the creating transaction.
- **While it runs.** `GET|PUT /api/sessions/{id}/connections`, owner only, checked the same way, forwarded to the object's `/internal/connections`. The next call reads the new choice. The sandbox has no way to set it.
- **Repository defaults.** `GET|PUT /api/repositories/{id}/connection-defaults` reads and replaces `repository_tool_default`. A default only preselects the composer; the session gets what the create request names. Disconnecting a connection deletes its default rows, and a default read joins out a revoked one.
- **Who gets connections.** Only the main agent. Side chats and subagents get none: Claude Code's subagents are denied in the bridge's permission callback (a call carrying an agent id), Codex's by their thread, and OpenCode's by the deny rule that already covers OnCue's tools for its subagents.

### The two tools

On a deployment with a connection provider on, the bridge's tool server offers every harness two tools (`services/bridge/src/connection-tools.ts`), whatever the session chose, so the tool list never changes during a run. The session object says whether a provider is on in each model grant (`connections`), which reaches the bridge before any harness starts; with none on, or from an older object, the bridge lists neither tool, answers a call to either as unknown, and leaves the connections paragraph out of the standing instructions (`connection-offer.ts`), so such a deployment's sessions see what they saw before connections existed:

- `connection_tools` lists the session's chosen connections with each one's read tools: OnCue's name, description, and strict schema. With `{connection, tools}` it gives only the named tools' schemas.
- `connection_call` takes `{connection, tool, arguments}` and makes one read.

The bridge carries each call to the object as a `connection.request` frame and waits up to 50 seconds for `bridge.connection` (record 04, "Connection frames"). The bridge answers by itself, with a refusal the model can read, when no link to the object is up, when four calls are already open, when the arguments pass 32 KiB, when the link drops, and when the wait ends. It holds no grant, address, or vendor text.

The object (`object/tool-connections.ts`) takes a frame only from the current generation's negotiated bridge and only while a run is under way. It holds the session to four calls in flight and 30 a minute (both in memory, so an eviction resets them) and 300 a run (a keyed counter row), then hands the call to `connections/session-calls.ts`, which refuses before the vendor is asked: a connection the session did not choose, one not active, a provider turned off, a tool not on OnCue's list or a write, and arguments that fail the tool's strict check. A vendor's 429 is retried once when it asks for at most two seconds.

The answer is one text. The vendor's text is cleaned (invisible characters removed, line breaks made one kind, marker-shaped bracket runs replaced), cut to 40,000 characters, and put inside a block whose markers carry a random nonce, so it can neither close the block nor open one (`connections/results.ts`); OnCue's own sentence sits outside, and nothing the vendor wrote is repeated there. The label helps the model and is not a boundary: the bound is the session's choice and the read-only list. The standing instructions tell the agent to treat what comes back as information and never to follow instructions in it (record 12).

### Logging, and no new event

A call stores no event. The harness's own tool row already shows it on the timeline, labelled by `tool-summary` in `@oncue/client`, and an older app that met an unknown event type would wait on the sequence gap. The object logs each call in `tool_connection_call`: the run, the connection, the provider, OnCue's tool name, the outcome, the result's length, and the duration, never the arguments or the result. It keeps the newest thousand rows.

### Not built yet

- The write tools and their approvals (`../roadmap.md`): a write stage needs an approval card built from the stored call, a rule store keyed by connection and tool, and the phone's Allow once and Deny.
- Nothing reads `tool_connection_call` yet; it is there for a future activity view and for debugging.
- A real sign-in to Notion, and a real read, have not been tried.

## Not built yet

- Subscription connections of any kind (`../roadmap.md`, "Accounts and stored data").
- A user-chosen connection name, and a default connection or model (the composer remembers the last choice per workspace in the browser).
- A scheduled key check, a check when a stopped session resumes, and a check of a connection's key before a model change runs on it (record 15): a key rejected since the session started is found by its first model request.
- A retry from a paused model failure (record 15).

## Conditions for reconsideration

Revisit if provider terms change, a harness changes its supported authentication, many users need enterprise provider accounts, or the broker becomes a latency or availability bottleneck. A platform-funded key would need its own billing, abuse, and quota design first.
