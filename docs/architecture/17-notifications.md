# Notifications

**Status:** Built: the tab badge, Web Push, and the workspace webhook. Not built: push to the phone app.

## Purpose

OnCue runs work in the background, so a user whose tab is closed or hidden must learn when a session needs them. "Needs you" matters most; "finished" is wanted by some and noise to others. Routine progress stays in the session timeline.

Three layers, all driven by state changes the session object already commits:

1. **The tab badge.** The title reads "(N) OnCue" and the icon gets a dot while N sessions need the user.
2. **Web Push** through a service worker: on by default for "needs you" once the user turns browser notifications on, opt-in for "finished".
3. **One outbound webhook per workspace**, which the user can point at a chat tool's incoming webhook or any notifier.

There is no notification center, no email, and no chat app of OnCue's own. The phone app edits the same settings and gets no push of its own (record 25).

## What notifies

A session's attention is one of three classes, computed from two facts every outbox snapshot already reads: whether a card is open (`readWaitingForUser`: an approval, a Git behavior proposal, or a question) and the current run's state (`attentionOf` in `apps/web/worker/notifications/attention.ts`).

| Class | When | State named |
|---|---|---|
| Needs you | A card is open, or the run is `waiting_for_approval`, `paused`, `interrupted`, `blocked`, or `failed` | `question` or `approval` for a card (named when the notification is sent), else the run's state |
| Finished | The run is `verified`, `completed_with_warnings`, or `completed` | the run's state |
| None | Anything else, including `cancelled` (the user's own act, or an archive's) | |

`failed` and `interrupted` count as "needs you" because nothing moves until the user acts. Notifications are sent when the class changes:

- Into "needs you" from anything else. Moving between two reasons stays one notification, so a question followed by an idle pause notifies once.
- Into "finished", once per run.

## Where it is decided

Every commit calls `enqueueOutboxSnapshot` (`worker/session/object/commit.ts`): commands, the object's own control events, every stored bridge frame, and the approval, question, proposal, and permission gates. It calls `noteAttention` (`worker/session/object/notifications.ts`) with the two facts it read and the commit's sequence, so no path that changes either fact can be missed.

The last class is the one-row object table `notification_mark`. It is held in memory and read once per wake; a commit whose class did not change reads and writes nothing for notifications. A change writes the mark inside the commit's transaction and updates memory with it, so the next commit reads nothing either. A commit that throws rolls the row back but not memory, which is then one class ahead until the next wake; that can cost at most one notification. A session made before notifications has no mark; its first class is recorded without notifying, so a deploy does not announce old states.

A change worth notifying inserts a row in the object's second outbox, `notification_outbox`, in the same transaction: a dedupe key (`<session id>:<commit sequence>`), the class, the run, and a due time 15 seconds out (`NOTIFY_SETTLE_MS`). No title or content is stored there.

## Delivery

`drainOutboxNow` calls `drainNotifications`, and `rearm` arms the alarm for the earliest due row (`notificationDueMs`). The next due time is held in memory and read once per wake, so the per-frame drain runs no query unless a row can be due (record 01, "Read cost").

A due row is claimed before any await by moving its due time a 60-second lease ahead, so two drains never send it twice. Then the object checks again:

- A session that is gone or no longer active drops the row.
- If the session no longer needs the user (the card was answered within the settle delay, an interrupted run was already replaced), or a finished run is no longer the current run, the row is dropped. This keeps a user who is answering in the app from being notified, and covers the brief "interrupted" of a planned replacement (record 11).
- Otherwise the state is named (an open question says `question`, any other card `approval`) and the title is read from the session row.

`deliverNotification` (`worker/notifications/deliver.ts`) reads the workspace's preferences, opens its sealed subscriptions and webhook, and sends to each target in parallel. Each target has a 5-second timeout. Redirects are not followed, and a response body is never read.

| Answer | Push subscription | Webhook |
|---|---|---|
| 2xx | delivered | delivered |
| 404, 410 | gone: the row is deleted | refused |
| 401, 403 | gone if the subscription was made under another VAPID key, else refused | refused |
| 408, 429, 5xx, network error, timeout | retried | retried |
| any other answer, including 3xx | refused | refused |

A refused webhook delivery counts toward `consecutive_failures`; at 20 in a row the webhook is disabled with a reason Settings shows, until the address is saved again. Targets that answered are recorded on the row, so a retry goes only to the ones that failed, after the outbox's backoff or the longest `Retry-After`, whichever is longer. A row is dropped after 5 attempts or when it is 10 minutes old, with a `notification.dropped` log line.

## What a notification carries

`worker/notifications/payload.ts` is the only place wire text is built. Its input holds a title, a state, and a link and nothing else.

- **Push**, decrypted: exactly `{ "title", "state", "link" }`.
- **Webhook**: `{ "type", "id", "occurredAt", "session": { "title", "state", "link" }, "text" }`, where `type` is `session.needs_you`, `session.finished`, or `test`, `id` is the dedupe key, and `text` is a line chat tools show as is ("<title> asked you a question: <link>"), with `&`, `<`, and `>` escaped so a title cannot mention a channel or forge a link.
- The link is `<origin>/sessions/<id>`, the origin being the one the browser subscribed from or the webhook was saved from. Opening it runs the normal authorization.

The title is the session's title as it stands when the notification is sent: the short name generated for the session (record 15, "Cost and privacy clarity"), or the first line of its first message (up to 80 characters) until one arrives or when none could be made. A push is end-to-end encrypted to the browser, so the push service never reads it; a webhook receiver does. Leaving titles out of webhook deliveries is not built.

## Web Push

Written with Web Crypto alone (`worker/notifications/web-push.ts`), no dependency:

- **VAPID** (RFC 8292). An ES256 JWT with `aud` set to the push service's origin, `exp` 12 hours out, and `sub` set to `ONCUE_VAPID_SUBJECT`, else the subscribing browser's https origin, else `mailto:webpush@<host>`. It is sent as `Authorization: vapid t=…, k=…`.
- **Encryption** (RFC 8291 over RFC 8188 `aes128gcm`). An ephemeral P-256 ECDH key per message, HKDF-SHA-256, AES-128-GCM, one 4096-byte record.
- **Headers.** `TTL` is a day for "needs you" (urgency high) and an hour for "finished" (normal). `Topic` is a digest of the session id, so a push service keeps only the newest undelivered message per session.

The test reproduces RFC 8291's worked example byte for byte, and the end-to-end push double decrypts with Node's own crypto, a second implementation.

A push endpoint must be https on the default port at a browser's push service: `fcm.googleapis.com` (Chrome and most Chromium browsers), `*.push.services.mozilla.com`, `*.push.apple.com`, or `*.notify.windows.com` (`checkPushEndpoint` in `worker/notifications/url-policy.ts`). A local stack also allows loopback, for the double. A browser's keys must be a P-256 point and a 16-byte secret. A workspace holds at most 10 subscriptions; the same browser subscribing again replaces its row.

### The service worker

`apps/web/public/sw.js` is a classic script with no fetch handler, so it never touches a page load. On a push it:

- tells every open OnCue tab to read its session list again, so the badge follows at once;
- shows a notification with the session's title, a line for the state, and a per-session tag;
- shows nothing when a focused, visible tab is already on that session, except in Safari, which revokes a subscription whose pushes show nothing.

A click focuses a tab on the session, moves another OnCue tab there, or opens one. It never leaves the origin, whatever the payload says. `pushsubscriptionchange` re-sends a rotated subscription.

### Browsers

| Browser | Behaviour | Verified |
|---|---|---|
| Chrome, Edge, Brave (Chromium) | Push through FCM (WNS for Edge). Permission only from the click on "Turn on". Chrome does not enforce "a push must show something" while a tab of the site is focused and visible, which is the only case the worker shows nothing. | The service worker and badge in Playwright's Chromium, with the push delivered through the DevTools protocol. The live leg through FCM in the installed Chrome is written (`e2e/live-push.spec.ts`) and has not run. |
| Firefox | Mozilla's autopush. Silent pushes count against a quota, and subscriptions can rotate (`pushsubscriptionchange`). | No |
| Safari on macOS 13 and later | Apple's push service. Every push shows a notification. Apple refuses a VAPID `sub` that is not https or mailto. | No |
| Safari on iPhone and iPad (16.4 and later) | Only from a Home Screen app: `apps/web/public/manifest.webmanifest` makes OnCue installable, and Settings tells an iPhone user to add it first. Permission must be asked inside the installed app. | No |

The rows not verified come from the vendors' documentation; each needs a sitting on that browser.

## The tab badge

`apps/web/src/features/notifications/attention-badge.ts` counts what the sidebar marks "Needs you", plus a blocked or failed run not yet opened. The sidebar shows those as ended, while notifications call them "needs you". The badge sets the title and swaps the icon for one with a light dot.

The list behind it is read on the usual triggers, and also:

- when a card opens or closes on the session on screen;
- when the service worker reports a push;
- when the workspace socket says a status or a "needs you" changed, in a hidden tab too (record 01, "The session list's socket"); a hidden tab passes over an activity line, which no badge shows;
- while that socket is down, every 30 seconds from a hidden tab and every 4 from a visible one while some run is working (`HIDDEN_POLL_MS`, `WORKING_POLL_MS`; record 01 counts the cost).

The SVG icon does not change in browsers without SVG favicons; the title still does.

## Settings

Settings → Notifications (`src/features/notifications/NotificationsSection.tsx`):

- **This browser.** Turn on (which is when the browser asks for permission), Send a test, Turn off. It says why when push cannot work here: the deployment has no key, the browser is unsupported, permission is blocked, or an iPhone must install the app first.
- **What notifies you.** "Needs you" (on by default) and "Finished" (off), each for the browser and the webhook, per workspace.
- **Browsers.** Each subscribed browser by its label, with Remove.
- **Webhook.** An https address, shown back by host only, with Send a test, Replace address, New secret, and Remove. The signing secret is shown once, when it is made. Replacing the address keeps it.

Home shows a one-time line, "Get a notification when a session needs you", with Turn on and Not now. It shows only while this browser has neither granted nor denied permission and the deployment has a VAPID key. Not now is remembered in this browser.

## The webhook

Signed in the Standard Webhooks form (standardwebhooks.com), so a receiver can verify it with an existing library:

- `webhook-id` is the delivery's id.
- `webhook-timestamp` is the time in seconds.
- `webhook-signature` is `v1,<base64 HMAC-SHA256 of "id.timestamp.body">`, keyed with the bytes after `whsec_`.

Every delivery is a POST with `Content-Type: application/json` and `User-Agent: OnCue-Webhook/1`.

The address is the user's choice, so it is checked before it is saved and again before each send (`checkWebhookUrl`):

- https only, on the default port;
- no user name or password in it;
- at most 2,048 characters;
- no IP literal in any spelling (the URL parser rewrites `2130706433` and `0x7f.1` to dotted form);
- no `localhost` and no name without a dot;
- no internal suffix: `.local`, `.internal`, `.lan`, `.home.arpa`, `.onion`, `.test`, `.invalid`, `.example`, or `.localhost`;
- not the deployment's own host.

A name that resolves to a private or loopback address is expected to fail at Cloudflare's edge. That is unverified here; a webhook saved to such a name on the hosted deployment, with Send a test, would settle it. Whatever is reached gets only this fixed POST, and only its status code is ever shown. A local stack also allows loopback over http, for a developer's listener and the tests. A chat tool's incoming-webhook address is itself a bearer secret, so the address is sealed like the signing secret.

## Storage

D1, migration `0024_notifications.sql`:

| Table | Holds |
|---|---|
| `notification_settings` | One row per workspace: the four category flags. An absent row reads as the defaults. |
| `push_subscription` | One row per browser: the endpoint and both keys sealed together, bound to `id \| workspace \| push_subscription`. Also the endpoint's SHA-256 for finding the row again, the push service's host and the browser's label for display, the origin it subscribed from, the VAPID key it was made under, and delivery health. |
| `notification_webhook` | One row per workspace: the address and the signing secret, each sealed under its own discriminator, the host in the clear, the origin, and delivery health. |

The session object holds `notification_mark` and `notification_outbox` (`worker/session/schema.sql`); both are erased with the session (record 19).

Sealing is the credential keyring's (`sealCredential`). Only `openSubscriptions` and `openWebhook` produce plaintext.

The routes under `/api/notifications` (`worker/routes/notifications.ts`) go through `authorizeActor` and name only the actor's workspace.

## Configuration

- **`ONCUE_VAPID_PRIVATE_KEY`.** The deployment's VAPID key pair, as a P-256 private JWK, whose public half is derived from it. It is a Wrangler secret. Make one without seeing it with `pnpm --silent vapid:key | ONCUE_ENV=hosted pnpm wrangler:hosted secret put ONCUE_VAPID_PRIVATE_KEY`; `scripts/vapid-key.mjs` refuses to print to a terminal. Without it, browser notifications are off and say so, and the badge and webhook still work. Replacing it ends every browser's subscription, and each must be turned on again from Settings.
- **`ONCUE_VAPID_SUBJECT`.** Optional.
- **`ONCUE_NOTIFY_SETTLE_SECONDS`.** Honoured only when `ONCUE_ENV` is `local`. The lane sets 2. The unit suites set `off`, which keeps the mark but queues nothing, so other suites' alarm times stay their own.
- **Local and test keys.** `e2e/setup-local-auth.mjs` generates a throwaway VAPID key into the gitignored `.dev.vars.lane` and reuses it. `vitest.config.ts` generates one per run in memory. No key is tracked, and the secret scanner refuses a private JWK in a commit or a bundle.

## Out of scope

Email, text messages, an in-app notification center, OnCue's own Slack or chat app, organization routing and escalation, digests, and user-authored notification rules. Native push on the phone is in `../roadmap.md`, "Phone client".
