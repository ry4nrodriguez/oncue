# Identity and private workspaces

**Status:** Approved foundation

## Purpose

Each person signs in to a private account and gets one private workspace. Repositories, model connections, sessions, secrets, artifacts, and settings in one workspace are invisible to every other user. Clerk authenticates; an operator-managed allowlist decides who may have a workspace at all. There are no paid plans, quotas, or billing.

## Decisions

- Clerk provides sign-up, sign-in, sessions, password recovery, and identity verification.
- D1 is the authority for OnCue users, workspaces, ownership, and authorization.
- Every admitted user gets exactly one private workspace, created automatically.
- Hosted access is limited to an operator-managed allowlist of Clerk identities.
- Shared workspaces, organizations, invitations, and team roles are deferred.
- Users bring their own model keys (record 06), GitHub App installation (record 07), and Modal account (record 02). The operator funds neither model access nor compute.

## Identity and authorization are separate

Clerk answers "who is making this request?" OnCue answers "what may that person access?" A valid Clerk session grants nothing by itself: the Worker resolves the Clerk subject to an OnCue user and workspace in D1 before authorizing anything.

Clerk subjects are external references, not ownership keys. OnCue's own `usr_` and `wsp_` identifiers own resources, so the data model is not tied to one identity provider.

## How a request is authorized

`apps/web/worker/auth/` implements the rule:

1. **Validate the Clerk session.** `verifyClerkSession` (`clerk.ts`) verifies a Clerk session token against the public JWT key with no network call. A browser presents it as the `__session` cookie (or Clerk's suffixed `__session_<suffix>` form), with the request's own origin as the only authorized party. A native client presents it as `Authorization: Bearer <token>`, under the rule in "Native clients" below. A request that carries an `Authorization` header is decided by that rule alone and never falls back to its cookie.
2. **Check the allowlist.** `ONCUE_USER_ALLOWLIST` holds exact Clerk subjects, comma or newline separated (`allowlist.ts`). Each isolate re-reads `platform_control.allowlist_version` at most once a minute, so an operator's revocation (a version bump) reaches every isolate within that window. When the version cannot be read, nobody is allowed.
3. **Resolve or register the user** (below).
4. **Resolve the resource to its workspace** from the row the server reads, never from a workspace id the client sent.
5. **Confirm the user owns that workspace.** A session being deleted then answers as missing, to its owner too, on every route but the delete itself (`authorizeSessionRequest`, record 19).
6. **Apply resource rules and perform the operation**, which is the calling route's job.

"Not found" and "not yours" are distinct internally but answer identically (403 over HTTP, close code 4403 over WebSocket), so a caller cannot learn which session ids exist. Knowing or guessing an identifier never grants access, and every D1 query that reads workspace data includes the authorized workspace.

An authenticated person who is not on the allowlist gets `not_allowlisted` and no workspace; the browser shows `BlockedScreen` (`apps/web/src/features/auth/`).

## Native clients

A native client (the phone app, record 25) has no cookie jar tied to OnCue's origin, so it sends Clerk's ordinary short-lived session token as a bearer. The rule, all in `verifyClerkSession`:

- **Shape.** The bearer is read only from a request `isNativeClientRequest` (`client-shape.ts`) accepts: no `Sec-Fetch-Site` header, no session cookie (`__session` or any `__session_<suffix>`, whatever its value), and no `Origin` header, except that a WebSocket upgrade may carry an `Origin` exactly equal to the request's own origin. A bearer is never ambient authority, since a browser never attaches one by itself, so cross-site request forgery does not apply to it. The shape keeps browser-shaped requests off the path anyway, so the cookie stays a browser's only credential: a browser page's cross-origin or unsafe request carries `Origin`, current browsers add `Sec-Fetch-Site`, and a page cannot put an `Authorization` header on a WebSocket handshake at all. A bearer from any other request is refused, even beside a valid cookie for the same subject.
- **Header.** Exactly `Bearer `, one space, and an RFC 6750 token. Another scheme, another case, an empty token, extra parts, or two headers combined are refused.
- **Token.** Verified by the same `@clerk/backend` `verifyToken` against the same `CLERK_JWT_KEY`, so an expired, not-yet-valid, foreign-key, tampered, unsigned, or wrongly typed token is refused as on the cookie path.
- **Authorized party.** An `azp` claim that is present must equal the request's own origin; a token with no `azp` is accepted. Whether a token Clerk mints for a native app carries `azp` is unverified; decoding one from a development build would settle it. The Worker accepts such tokens: a person has signed in through Clerk from the simulator against a local Worker and from a phone against a hosted one. The cookie path still requires `azp`.
- **After verification**, the allowlist, registration, and ownership steps run exactly as for a cookie, on the same Clerk subject, so a phone sees the same workspace and a subject off the allowlist is refused.

The client WebSocket upgrades, a session's and the session list's, authorize through the same function (record 01). `worker/index.ts` classes a request with no `Origin` and no `Sec-Fetch-Site` as `unknown_client`, and an upgrade with its own `Origin` as `same_origin`, so both reach it; an upgrade with a foreign `Origin` is refused by the same-origin guard with 403 first, and the predicate refuses it too, so the rule does not depend on the guard.

The upgrade's `Origin` allowance exists because React Native cannot leave the header out. By the source of React Native 0.88.1, on iOS and Android alike the handshake carries `Origin` set to the socket URL's own origin, which the app can replace but not remove; an `Authorization` from the socket's `headers` option is copied onto the handshake; the handshake and `fetch` also send whatever the app's shared cookie store holds for the origin; and `fetch` sends no `Origin` and no `Sec-Fetch-*`. The app streams sessions from a local Worker this way; a session opened from a phone against a hosted deployment is unverified, and opening one would settle it. An HTTP request that is not an upgrade still refuses any `Origin`.

The bearer path accepts any token the instance's key signs with type `JWT`, a subject, and a current lifetime. OnCue defines no Clerk JWT template; one defined later and signed with the same key would be accepted here too, with whatever lifetime it sets.

Locally, `GET /dev/bearer-token` on the dev server (`apps/web/vite-plugins/dev-harness.ts`) returns `{ token, subject }`, signed like `/dev/sign-in`'s cookie but with no `azp`, for a native client or `curl`. It answers only while the Worker behind the dev server reads `ONCUE_ENV` as `local`, never exists in a build, and `scripts/check-no-dev-harness.mjs` fails the build if its path reaches `dist`.

## Registration

The first authorized request registers the person (`register.ts`). The user and workspace ids are derived, not random: a SHA-256 over a fixed namespace and the Clerk subject. Registration is then four `INSERT ... ON CONFLICT DO NOTHING` statements in one atomic D1 batch (user, `external_identity` with provider `clerk`, the private workspace, and the owner membership). Two racing first requests compute the same ids, at most one workspace survives, and registering an existing subject is a no-op.

A new user starts with an empty workspace: no repositories, model connection, Modal connection, or secrets.

## Workspace rules

Every repository connection, GitHub installation link, model connection, Modal connection, development secret, session, approval, artifact, and repository setting belongs to exactly one workspace. Every request for one establishes the workspace before reading or changing it.

A workspace has one member, its owner. The membership table exists so shared workspaces can come later without a data-model change; no team interface exists.

## D1 tables

| Table | Purpose |
|---|---|
| `user` | Internal user and `status` (`0002_identity.sql`) |
| `external_identity` | Links an external identity to a user: the Clerk subject, or the GitHub user verified during App installation (provider `github`, record 07) |
| `workspace` | The ownership boundary; `kind` is always `private`, unique per owner |
| `workspace_member` | User-to-workspace membership; the only role is `owner` |
| `deletion_request` | A request to delete a session's data, and its receipt once done (record 19) |
| `audit_entry` | A change of a repository's network preset writes a row (`apps/web/worker/github/store.ts`, record 09); nothing reads the table |

Other security-relevant actions are recorded as structured log lines (`apps/web/worker/log.ts`, record 18), not in `audit_entry`. The sidebar's arrangement is the user's own (`sidebar_preferences`, record 03).

## Admission and safety limits

The `platform_control` row in D1 holds the global run-admission switch (`open` or `stopped`) and two concurrent-sandbox caps, seeded at 3 per workspace and 50 across the deployment (`0001_core.sql`). `decideAdmission` (`apps/web/worker/admission.ts`) checks them before a session is created or a `run.start` is admitted, and fails closed when the row cannot be read (record 01, "Run admission").

The caps are not enforced yet: every caller passes active-sandbox counts of zero, because nothing counts active sandboxes. Today admission is refused only when admission is `stopped` or the row is unreadable. Nothing in the product writes the switch; record 22 describes the emergency controls and what is missing.

These are operator safety limits, not credits, tiers, or quotas.

## Account lifecycle

`user.status` allows `active`, `disabled`, and `deletion_requested`. Registration writes `active` and nothing reads the column, so disabling an account or requesting its deletion does not block any work yet. Deleting an account must remove or disconnect every OnCue-owned resource, not only the Clerk account; GitHub branches, commits, pull requests, and comments stay in their repositories. Record 19 defines retention and deletion.

## Security boundaries

- The Worker validates Clerk tokens server-side; the browser never decides ownership.
- Artifact downloads are authorized on every request and streamed by the Worker from R2; no download URL is issued (record 03).
- A sandbox's bridge credential identifies one session and one sandbox generation.
- Model, GitHub, and secret credentials follow their own scoped designs (records 06, 07, and 08).

## Not built yet

The sandbox caps, operator routes, and the audit trail are in `../roadmap.md`, "Operator controls"; disabling or deleting an account and a Clerk webhook route are in its "Accounts and stored data".

**Open question.** Whether the full-page `BlockedScreen` should be replaced with a smaller denial surface, or the allowlist itself removed, is undecided. Replacing the screen is a presentation change. Removing the allowlist would change an approved foundation: anyone completing Clerk sign-up would get a workspace, rows, and calls to the operator's control plane (compute is already the user's own Modal account). Until decided, the allowlist and `BlockedScreen` stay.

## Deferred

Shared workspaces, invitations and member management, roles beyond owner, single sign-on administration, domain claiming, SCIM provisioning, billing and paid plans, and user-facing quotas.

## Conditions for reconsideration

Revisit before OnCue is offered as a broad public service, before users collaborate in one workspace, or before enterprise identity requirements arrive. Self-service registration, invitations, organization policy, abuse prevention, support tooling, and account recovery will then need their own design.
