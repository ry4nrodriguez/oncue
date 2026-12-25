# Minimum emergency controls

**Status:** Approved foundation; partly built. The owner's controls and the automatic lockdown are built. The operator's are a design.

## Purpose

OnCue runs code remotely and brokers access to models and repositories, so unsafe or malfunctioning activity must be stoppable quickly. Three controls are enough: stop new runs, terminate one session, and revoke a credential. The control plane enforces each one; neither the browser nor the agent is trusted to. There is no admin dashboard, user-management console, or abuse detection.

## Built

### Control 1: Stop new runs

`platform_control` is a single D1 row (record 03): `run_admission` (`open` or `stopped`), a per-workspace and a platform-wide cap on concurrent sandboxes, and `allowlist_version`. `decideAdmission` in `apps/web/worker/admission.ts` is the one decision, and it refuses in this order:

1. `control_unreadable`: a missing or malformed row, or a failed query. Admission fails closed.
2. `admission_stopped`: the switch.
3. `workspace_cap_reached`, then `platform_cap_reached`.

It is asked when a session is created, by the Worker and again by the object, and by the object (`decideAdmissionNow`) for each `run.start` from a client, for a Fix CI or Address feedback run, and for a checks-only run it starts itself.

It is not asked when an open run goes on: a steer that resumes a paused or interrupted run, an answered question, or a message held for the next run can start work, on a new sandbox if need be, while admission is stopped. Work already running continues, and sessions, diffs, and outcomes stay readable.

A refused create says "New sessions are paused right now. Try again shortly." (`REFUSAL_COPY` in `packages/client/src/api/sessions.ts`). A refused `run.start` is a `command.rejected` with the reason `admission_closed`.

Two limits today:

- Nothing writes the switch. Stopping admission means editing the row by hand, with no reason or time recorded.
- The caps cannot fire, because every caller passes zero for both counts.

### Control 2: Terminate one session

`POST /api/sessions/:id/sandbox/stop` (`apps/web/worker/routes/session-stop.ts`) lets the owner stop their session's sandbox through the object's one stop path. It revokes the generation's model, GitHub, artifact-upload, and restore credentials, terminates the sandbox, and keeps committed events and earlier checkpoints. It favors stopping over saving: a user's stop takes no new checkpoint (`beginStop` in `apps/web/worker/session/lifecycle.ts`). Record 11 owns the sequence.

### Control 3: Revoke credentials and connections

Revocation blocks new use at the control plane at once. A sandbox holds only short-lived credentials, and the Model Broker refuses a token whose connection is not active or whose generation has ended (record 06).

| What | How | Effect |
|---|---|---|
| Model key | `POST /api/model-connections/:id/revoke` | The sealed key is blanked. Settings first says how many active sessions use it |
| Modal connection | `DELETE /api/modal-connection` | The sealed credential is deleted, after the environment snapshots it can still reach (record 19). New sessions are refused; a running sandbox is not stopped |
| Tool connection | `DELETE /api/connections/:id` | The row is marked `revoked` and its sealed tokens blanked before the vendor is asked to revoke the grant, so no call uses it from that moment. Settings says whether the vendor confirmed, and where to remove access there when it did not (record 06) |
| Repository | `DELETE /api/repositories/:id`, undone by `POST /api/repositories/:id/restore` | New sessions on it are refused. GitHub is not touched |
| Development secret | Deleted per repository (`apps/web/worker/routes/secrets.ts`) | Its row goes |
| GitHub access | Changed on GitHub, honored through verified webhooks (`apps/web/worker/github/webhooks.ts`) | A revoked authorization, a deleted or suspended installation, or a removed repository disables exactly that connection: no new tokens, existing sessions still readable |
| A person | `ONCUE_USER_ALLOWLIST` changed and `allowlist_version` raised by hand | Each isolate re-reads the version at most every 60 seconds; an unreadable version blocks everyone (record 05) |

### Automatic lockdown on a foreign push

When the `push` webhook sees the App's own bot push to a ref that belongs to no session, or force-push to any ref, which OnCue never does itself, it locks down every active or archived session of that repository, at most 25 a delivery (`onPush` in `webhooks.ts`, `lockDownAfterForeignPush` in `session/object/pull-request.ts`). An installation token is scoped to a repository, so the push cannot be pinned on one session.

Each session's Git policy becomes `push: never` and `pullRequest: never`, its live sandbox is stopped as the owner's stop does, and the Worker logs an `error` line, `github.incident.foreign_push`. A late push to the branch of a session deleted in the last three days is not an incident (record 19). Record 07 owns the rule. It writes no audit record.

### What an operator can do meanwhile

Edit `platform_control` in D1, change the allowlist, or stop the sandbox controller so that no sandbox can be created ([record 20](./20-minimal-mvp-deployment.md), "Stopping the controller"). None of these ends a sandbox that is already running, and with the controller stopped OnCue cannot end one either. Its owner can, in the app or in the Modal account it runs in.

## Design: operator controls

Not built. [`../roadmap.md`](../roadmap.md), "Operator controls", lists the pieces and what done means. This is the design they follow.

**Access.** Operator actions use a narrow protected route, never a general "run as administrator". Three checks are required together, and passing one grants nothing: an exact allowlist of operator Clerk user ids in protected configuration, a fresh Clerk session, and Cloudflare Access on a distinct hostname or route. Operator authority is separate from workspace ownership.

**Actions.** Stop or reopen admission, terminate one session by its exact id, and revoke one credential. Each request names the exact action and target and carries a reason a person can read and an idempotency key, so a repeat changes nothing.

**Termination** reuses the object's one stop path: mark the run or session as stopping and refuse new model and tool requests; cancel the runtime and stop the generation; revoke its credentials (`sandbox.credentials_revoked`); keep committed events and earlier checkpoints; record who, when, and why. When a sandbox does not stop, ask the provider again and alert; when the Durable Object cannot be reached, terminate the sandbox directly.

**Audit.** Every emergency action writes one `audit_entry` row: the action, the actor's id and type, the exact target, the reason, the requested and completed times, the result, and the run and generation when there is one. It never holds credentials, prompt content, source code, or raw command output. Today only a repository's network preset change writes the table, and nothing reads it.

**Caps.** Every caller counts active sandboxes with an indexed query, so the caps fail closed before another sandbox is provisioned.

Left out of the design: user suspension and moderation, quotas per user or provider, organization policy, escalation workflow, scheduled maintenance, and bulk termination by search. Expand it when the users outgrow a small group, recurring incidents need faster triage, or several operators need different access.

## Testing requirements

Covered today: the admission decision, the stopped switch on both paths, the owner's stop, revocation, the GitHub removal webhooks, and the lockdown.

Operator controls are done only with tests that prove these too: termination affects only its target; model, GitHub, and sandbox actions fail after it; a duplicate command is safe; a non-operator, and an operator who did not pass Cloudflare Access, are refused; the caps refuse before another sandbox is provisioned; and every action leaves its audit row once.
