# Phone Client

**Status:** Built, as source you build and install yourself. Native push is not built.

## Purpose

OnCue's agent already runs behind a public control plane, so a phone needs no laptop, relay, or pairing: it is a second client of the control plane the browser uses, with the same HTTP routes, the same session socket, the same event log, and the same Clerk subject. It is for the moments away from the desk: see what every session is doing, read one as it streams, answer what it waits on, and start another.

## Decisions

- The app is `apps/mobile` (`@oncue/mobile`): Expo, React Native, Expo Router, and strict TypeScript, at the versions its `package.json` pins. It shares `packages/protocol` and `packages/client` (record 24) with the browser and has no interface package in common with it.
- It runs in Expo Go, with no committed `ios/` or `android/`. Every native module but one ships in Expo Go: `expo-speech-recognition`, pinned exactly, is present only in an installed build, and without it the microphone focuses the field ("Dictation"). Its other runtime libraries are JavaScript only: `markdown-it`, and Clerk's Expo SDK (`@clerk/expo`), whose optional native module Expo Go lacks and which then runs on Clerk's JavaScript client alone. Android is kept bundling; only iOS is tried.
- It holds a sign-in token and a cache of what it has read, and nothing else: no model key, no GitHub token, no Modal credential. Authorization stays in the Worker on every request and every socket upgrade (record 05).
- Styling is React Native stylesheets over the phone's own design tokens and component kit. There is no utility-class layer.

## Visual language

The look: a white, quiet screen; a pinned top bar of round glass buttons that content scrolls under and fades behind; status told by small marks rather than words; each turn's work folded behind one line; details in sheets. Controls are black, white in dark mode; orange is only the OnCue mark. A session never says "Done": a finished run not opened yet has a blue dot, a failed one a red dot, a session that needs the person a plain yellow dot, a working one the 3 by 3 dot matrix, and a seen, settled one nothing. Every mark has words for a screen reader.

- **Tokens** are in `src/theme/tokens.ts`, read through `useTheme()` (`src/theme/theme.tsx`), which follows the system's light or dark appearance on every screen unless a subtree pins one.
- **Components** are in `src/ui/`, one module each. They are drawn from their props; the composer sends nothing itself. Icons are drawn with `react-native-svg`, so they match on both platforms. Animation uses React Native's `Animated` and stands still under reduced motion. Sheets are the system's own: a route presented as `formSheet` (`SHEET_OPTIONS` in `src/ui/Sheet.tsx`).
- **Marks** beside GitHub, Modal, the model providers, and the harnesses are OnCue's own neutral shapes, never a third party's logo: a terminal window for a harness, a disc for a provider, a rounded tile for a service, each named in words beside it. `src/ui/brand-marks.ts` takes them from `packages/client/src/brand-marks.ts`, the web's source, so the two apps draw the same shapes.
- **The gallery** (`/dev/gallery`, also in the side menu of a development build) shows every component in every state. A release build redirects the route, and `__DEV__` keeps the gallery's modules out of its bundle.

**The app opens on the new-session screen** once per launch, with the session list behind it (`app/index.tsx`).

**Home** (`/`, `src/screens/SessionsScreen.tsx`) is the session list under the pinned bar, with the menu, search, and a floating composer that opens `/new`; its microphone opens `/new` listening. Filters (All, Needs you, Working, each with its count) sit above Working, Pinned, and one folder per repository; archived sessions are reached through search and the menu. A folder's pencil opens `/new` with the repository as `?repository=`. A long press on a row (or a screen reader's action) holds Pin or Unpin, Archive or Unarchive, and Delete, with the browser's confirmations as system alerts. Home is the root stack's first screen and is not guarded, so the stack falls back to it, and it sends a signed-out person to sign-in.

**Search** (`/search`) finds sessions by title through the client package's `groupSessions`, narrowed to one repository (`repo`), with archived sessions behind a switch; `archived=only` is the archived list alone.

**The side menu** (`/menu`) is a drawer over the list: Sessions, Needs you, Archived, Settings, each repository with its count, the profile, and New Session. Its counts come from the saved list, so opening it sends no request.

**Settings** (`/settings`) shows what is in force beside each row: Repositories (each with its network preset and development secrets), Model providers, Harnesses, Agent permissions, Spending limit, Connections (each outside account, with Connect, Test, Reconnect, and Disconnect, as on the web; record 06), Modal, Notifications (the browser channel and the webhook; the phone gets none of its own), Usage, the server, the release, and Sign out. Usage (`/settings/usage`, `src/screens/settings/UsageScreen.tsx`) is the browser's Usage section in grouped rows: the range, the totals, the grouping, then one row per day, model, harness, or session with its cost, and its calls, tokens, runs, and sandbox time on a second line. A session's row opens the session. Its row in Settings shows no value, so opening Settings sends no usage request; the words and the notes come from `@oncue/client` (`usage-view.ts`), as on the web. An older Worker without the route reads as "couldn't read". Setup works on the phone ("Actions"). While it is unfinished, home lists the three steps in place of the composer, each finished on the phone, with the browser's `/setup` one tap away (`src/sessions/SetupPanel.tsx`).

**Starting a session** (`app/new/`, `src/screens/new-session/`). `/new` shows one question, rows for the repository, the branch, and the agent (harness, model, and effort), and the composer with Add, the approvals chip, dictation ("Dictation"), and Send. One provider in `app/new/_layout.tsx` holds the choices for the screen and its sheets (`/new/repo`, `/new/agent`, `/new/add`). The defaults and every rule are the web Home's (`choices.ts`), including the refusals of the default and protected branches, a harness and a model moving each other when one cannot run the other, "Allow for this session" carried in the start only for a harness that asks, and "Always allow" saved for the workspace at once. A repository that declares development secrets shows the disclosure card and starts only from its answer; a moved branch asks again (record 08). A refusal keeps the words, the attachments, and every choice, in the Worker's words; a start with no answer says it was not sent, and the next tap is the same start under the same id. A created session replaces `/new` with its screen. Add also holds a "Connections" level (`AddSheet.tsx`, `connection-choice.ts`): the workspace's connections that may be picked, each a switch reading "Read only" or "Needs reconnecting in Settings", preselected from the chosen repository's default, with a switch that saves the choice as that default; a chip in the composer's bar names what is on. Two things differ from the web: the chosen model is not remembered between visits, and Pushes only says "Ask first", because the start request carries no push level; it is changed from the session.

## Session details

The session's "…" menu (`/sessions/[id]/menu`, a transparent modal over the session) lists the browser's side-panel views, then Pin, Copy branch, Archive, and Delete; choosing a view replaces the menu with that view, so closing it lands on the session. Archive asks first only when the Worker answers `409 run_open`, and Delete always asks, in the browser's words for what it erases. Each view is its own route under `src/screens/details/` and reads the session as the session screen does (`DetailSession.tsx`: the saved log, then a socket from its end, with the send-once ledger), so it asks the server only for what the log lacks; the cost is a second socket while it is open.

- **Changes** and a file's diff (`/changes`, `/changes/[file]`): the changed files or the repository's whole tree listing, the checks line, Run checks, and Push; a diff by hunks with line numbers and the next and previous file, read from the session diff (or its stored patch, cut to the one file); a file the session left alone is shown as the base commit has it. There is no syntax highlighting, and no whole-file view of a changed file, since the files route reads the base commit, not the branch's head.
- **Side chat** (`/side-chat`, a tall sheet, `screens/details/SideChatScreen.tsx`) is the browser's tab (record 13, "Side chat") on the client package's `useSideChat`, over the sheet's own socket: the chats as a row of pills with New chat, the suggestions, each answer's Markdown, note, Copy, Use in message, and footer, Stop while one is written, and delete behind a confirmation. Use in message hands the answer to the session screen's composer (`session/session-link.ts`), which adds it to the end of its draft once the saved draft is read, and closes the sheet. Each answered turn in the timeline offers Ask about this, which opens the sheet with that answer quoted. Unlike the browser, the phone keeps no draft per chat.
- **Pull request**, **Sandbox**, **Commands**, **Agents**, and **Context** follow the browser's panes with the client package's rules (`gitButtonStates`, the sandbox phase, `contextMeterOf`). Sandbox counts down an idle sandbox's stop, and its network row changes the repository's preset for its next sandbox.
- **Preview** starts the declared app once per generation and opens it on a fresh ticket in the system's in-app browser (`expo-web-browser`), which keeps the untrusted page apart from the app. Annotations are not offered: the picker talks to the page that frames it, and an in-app browser frames nothing the app can hear.
- **Terminal** (`/terminal`, full screen, dark in both themes) drives the client package's `TerminalClient` with the phone's own base64 decoder. The screen is xterm in a `react-native-webview` page whose script and stylesheet are inlined at build time (`scripts/xterm-transformer.js`, Metro's transformer for `terminal/xterm-assets.js`), so the page loads nothing. Its policy refuses every request, it swallows the escapes the browser's emulator swallows, follows no link, and the app reads only its own message shapes from it. A key row adds Escape, Tab, Control, and the arrows. Leaving for the background detaches and coming back attaches where the screen left off.

## Configuration

Tracked files describe the local stack only, as the web app's do. `app.config.ts` reads the gitignored `apps/mobile/deployment.json` when it exists (template `deployment.example.json`: the control plane's https origin, the Clerk publishable key, the bundle identifier, and the Apple team, all public values) and puts the origin and sign-in method in `expo.extra.oncue` (`config/app-config.ts`). With no deployment file the app targets `http://localhost:<app port>` for `ONCUE_PORT_SLOT` (`scripts/dev-ports.mjs`), signs in through the stand-in, and carries the placeholder identifier `dev.oncue.local`.

| Variable | What it does |
|---|---|
| `ONCUE_MOBILE_ORIGIN` | Points a local build at another loopback port, such as `scripts/net-proxy.mjs`'s, or at the Mac's private network address (10/8, 172.16/12, 192.168/16), so a real phone in Expo Go on the same Wi-Fi reaches the stack. It must be an http origin on one of those hosts, and beside a deployment file it is refused, so the stand-in is never pointed at a deployment. |
| `ONCUE_DEV_LAN=1` | On the dev server, makes it listen on every interface for such a phone. Anyone on that network can then reach the dev sign-in, so it is for a trusted network only and off by default. |
| `ONCUE_MOBILE_SIGN_IN` | `stand-in` (or unset) keeps the stand-in, which the end-to-end suites and the doubles depend on. `clerk` tries Clerk against the local stack. `stand-in` beside a deployment file is refused: a deployment always signs in through Clerk. |
| `ONCUE_MOBILE_CLERK_PUBLISHABLE_KEY` | The key for a local Clerk build; otherwise `VITE_CLERK_PUBLISHABLE_KEY` in the web app's gitignored `apps/web/.env.local`. A missing or misshapen key stops the build with an error that never repeats the value. |

The Worker behind a local Clerk build has to verify the instance's tokens, so it runs with `pnpm dev:real`; the doubles' stack signs only stand-in tokens. At run time a Clerk build with no key is refused (`src/config.ts`) rather than falling back to the stand-in.

## Sign-in

Sign-in sits behind one interface (`src/auth/auth.ts`: restore, sign in, token, refresh, sign out, and optionally the accounts offered and the account's picture), so the screens and requests do not know the method.

**The local stand-in** (`src/auth/stand-in.ts`): `GET /dev/bearer-token` on the configured origin (record 05, "Native clients"), with the token kept in the platform's secure store.

**Clerk** (`src/auth/clerk.ts`), through Clerk's Expo SDK. The SDK is React-based and the interface is not, so the two meet at one point: `app/_layout.tsx` renders Clerk's provider at the root of a Clerk build (`src/auth/ClerkSignIn.tsx`, loaded only by such a build), and a component under it hands the `Auth` object a small port (`src/auth/clerk-port.ts`) once Clerk has loaded. Launch opens the cache first. A phone the cache records as last signed in shows its screens and its saved list at once, while Clerk loads; any other phone waits. Until sign-in is confirmed, requests wait for the token, and no saved conversation is shown (`SessionScreen.tsx`, `DetailSession.tsx`). If Clerk has not loaded within 15 seconds (`CLERK_LOAD_BOUND_MS`) the person goes to sign-in. The saved data stays for the next launch, words typed on the new-session screen are kept for this one, and the app follows Clerk if it loads later.

- **Signing in.** "Continue with GitHub" and "Continue with Google" each run Clerk's browser hand-off (`useSSO`: `expo-auth-session` makes the return address, `exp://<Metro host>/--/sso-callback` in Expo Go, and `expo-web-browser` opens the provider in the system's sign-in sheet), then make the new session active. A closed sheet or an unfinished sign-in leaves the app signed out with "Sign-in didn't finish." The Clerk instance needs its Native API on and the app's return addresses allowed.
- **The token** is Clerk's ordinary session token from `session.getToken()`, which Clerk caches and renews; the app never stores it. What lasts between launches is Clerk's device token, kept by Clerk's secure-store token cache, wrapped (`src/auth/clerk-token-cache.ts`) so sign-out can delete every key Clerk used without naming Clerk's internal one. A refresh asks Clerk once for a token past its cache; no token, or a failure, signs out.
- **Signing out** signs out of Clerk, then deletes the device token even when Clerk could not be reached. The session Clerk may still hold in memory is not used again; it is ended before the next sign-in.
- **The profile picture** is the Clerk account's `imageUrl` (https only), falling back to the `/api/me` GitHub login's picture, then the person icon.

Sign-in through Clerk with GitHub has been seen from the simulator against a local stack and from a physical iPhone against a hosted deployment. Not verified: a session started or streamed from the phone against the hosted deployment, which doing so would settle, and whether the token a native client gets carries `azp` (record 05).

**Connecting an outside account** (`src/auth/connection-sign-in.ts`, `src/screens/settings/ConnectionsScreen.tsx`) is not a sign-in to OnCue. The Worker starts it and returns the vendor's address; `expo-web-browser`'s `openAuthSessionAsync` shows it in the system's sign-in sheet; the vendor returns to the Worker, which sends the sheet on to the app's own address (`oncue://connections/finished`, or Expo Go's `exp://…/--/connections/finished`, from `expo-linking`) with a one-time finish value the app spends in one request. When the system opens the app by its link instead of handing the sheet the address, the `connections/finished` route finishes it; whichever arrives first spends it. Not seen on a device or simulator: the sheet's return on iOS and Android, and Expo Go's address being accepted by a vendor.

For both methods, a request refused with 401, or a socket closed with 4401, gets one fresh token (several refusals at once share one) and one retry; if that fails, or the retry is refused too, the app is signed out. Signing out from Settings also deletes everything the cache holds and the composer's drafts (`src/auth/sign-out.ts`). A confirmed sign-out that comes about any other way deletes everything the cache holds (`src/auth/remember.ts`) and leaves the drafts, so a session that ended by itself costs no unsent words. Clerk not being heard from is not a confirmed sign-out.

Every request goes through `src/api/request.ts`: `Authorization: Bearer <token>` and `credentials: "omit"`, because React Native otherwise attaches its shared cookie store and the Worker refuses a bearer beside a session cookie. The socket is opened with `new WebSocket(url, undefined, { headers: { Authorization } })` (`src/platform/ports.ts`); React Native adds the URL's own `Origin`, which the Worker accepts beside a bearer on an upgrade only. The token never goes in a URL, a log line, an error message, or the cache.

## The session list

`GET /api/sessions`, read by the client package's parser and grouped by `groupSessions` as the web sidebar groups it, with the workspace's sidebar preferences and the runs this phone has seen end. As on the web, the first list a device ever reads counts as seen; after that a finished run is marked until its session is opened on this phone. Each row shows a status mark, its title, and at most one second line.

That line comes from three facts in the same read (record 03, "Projection rules"), each `null` when there is nothing to say and read as `null` from an older server or a saved row: `waitingReason`, why the session needs the person ("Allow npm install?"); `activity`, what a working run is doing ("Running npm test"); and `changes`, the session's current diff as `{ files, added, removed }`. `waitingReason` can be set while `waitingForUser` is false: a run paused on a model failure, and the agent's push ask after its run, need the person without a card. The words are the server's, at most 80 characters, from the same modules the browser words its timeline and cards with.

The saved copy is shown first (`src/sessions/use-session-list.ts`). The list is read on open, on pull, on return to the screen or the foreground, and, while it is the screen on show and the app is in the foreground, whenever the workspace socket says the list changed (record 01, "The session list's socket"), so a session started or changed in the browser appears without a gesture. The socket carries the bearer, read before each connect, and one refresh answers a 4401. It is open only while the list is the screen on show and the app is in the foreground. While it is up the list is also read every 5 minutes; while it is down, or against a Worker without it, every 4 seconds while some run is working and every 15 while none is. Under a session screen and in the background there is no socket and nothing is read; returning reads at once. Record 01, "Read cost", counts what that costs. A row is keyed by its session alone, so a read that reorders the list does not remount a row under a tap.

## The session timeline

Opening a session draws the saved log first, then opens the socket with `after=<last saved sequence>` through the client package's `useSession` with the phone's options (`src/screens/SessionScreen.tsx`):

- **Credentials** are read before every connect, so a token refreshed between sockets is the one sent, and a 4401 gets one refresh before it stands; 4403 is final.
- **Foreground.** `AppState` leaving for the background closes the socket and stops retrying: iOS suspends a background app's sockets anyway. Returning probes at once with the backoff reset, as the network coming back does. `expo-network` is the network signal.
- **Keepalive** (below).
- **History.** The seed is the saved log, and every event the socket adds is reported once, in order, and appended to the cache.

The timeline is `foldTurns` over `groupTimeline` (`@oncue/client`) in a FlashList (`src/timeline/rows.tsx`): the person's messages, the agent's answers as Markdown, and each turn's work behind one line that opens to its tool calls, each of which opens to its input and output. The line is folded until opened, opens by itself once when a call breaks, and while the turn works counts its time and names the step in hand (`work-line.ts`, a copy of the web's rules). A row that waits on the person is one quiet line, and its card waits above the composer. Each answered turn ends with a copy button and the time. A picture from the agent's browser is drawn as the web draws it (record 13), a thumbnail with its caption under it that opens full size on a tap (`src/timeline/Screenshot.tsx`); the app reads it from the inline picture route with its bearer token into a data URI, because an image view cannot send the header. An installed build from before it shows such a picture as "Saved a file", since the picture is an existing event kind with existing fields. The session's own status is the timeline's last line, unless a working turn's line or the card above the composer already says it.

The list starts at its top, so a timeline shorter than the screen is drawn from the top. A reader is pinned to the end until they scroll more than 48 points away from it (`src/timeline/use-stick-to-end.ts`): while pinned, every change in the content's size scrolls to the end; a reader who scrolled up keeps their place, and is pinned again on scrolling back down. The list's own bottom rendering and autoscroll are not used.

After the launch screen, nothing in the app navigates by itself (`src/navigation/Routes.tsx`). The sessions screens exist only while signed in, or while sign-in is being restored on a phone last signed in, and sign-in only while signed out, so a session screen is left only by the person, or by the account being signed out. A refreshed token, an unreachable answer, and a list read that no longer holds the session leave the screen where it is. A reload of the JavaScript bundle starts again at the start route.

## The session screen

The screen does in a session what the browser does (record 13), through the actions below (`src/screens/SessionScreen.tsx`, `src/screens/session/`).

- **Composer.** It floats above the bottom edge and the keyboard. Send is the actions layer's message: a steer while the run works, a message for the next run, a Continue, or the next run, with any model chosen for it. While the run works and words are typed, a clock button beside Send ("Send after this run") holds the message for the next run instead. The messages waiting for the next run sit just above the composer (`HeldMessages.tsx`), oldest first, each with Edit in place, Send now, and Remove, from the `queue.state` frame the shared hook keeps (record 10, "Messages waiting for the next run"). Stop takes Send's place while a run has not ended and nothing is typed. Add is the new-session screen's sheet (`SessionAddMenu.tsx`): camera, photos, and files, each uploaded once as it is added while the message waits for them, the session's approvals mode and push level, and its connections, each change saved to the session at once and put back with the reason when refused. The microphone dictates into the draft ("Dictation"). While the link is down the person can type, but Send and Stop are off. A message or command that was refused, or not sent, shows why under the box, and "Try again" writes it again under the same id. Nothing is ever resent without that tap.
- **An archived session** shows no card and no composer, only a line saying it is archived and Unarchive (`ArchivedNotice.tsx`).
- **One card above the composer,** chosen from the view alone (`decisions.ts`), so a card answered in the browser goes when its event arrives. In the web's order: the agent's question; its permission ask, showing the whole command or path before any answer (a secret file offers only once or deny); any other approval, with its target and scope; the agent's Git policy proposal, every field it moves; a run the spending limit paused, with Continue with $1.00 more and Stop (record 06), and above the card the line past the warning; a run stopped on its model or key, with Other model, Replace key, and Continue where the web offers them, read against the workspace's keys from `GET /api/me`; the offer to push; and Push anyway after the person's push was held for its checks. "Not now" lasts while the app runs. The card never rises above the top bar: when it is taller than the room left it scrolls in place, and its buttons answer on the first tap with the keyboard up.
- **Model sheet.** `/sessions/[id]/model` lists the workspace's current models, and a rejected key as Replace. A choice is sent with the next message only, with a note above the composer and Undo. A working run keeps its model. The effort of the next run is not offered on the phone.
- **Links.** The context ring, the "…" menu, the changes chip, and Replace key open `/sessions/[id]/context`, `/sessions/[id]/menu`, `/sessions/[id]/changes`, and `/settings/providers`.

## Dictation

The composer's microphone turns speech into text with the phone's own recognizer (`src/dictation/`). The native module is `expo-speech-recognition`, looked up with `requireOptionalNativeModule`. The app imports only types from the package, because its JavaScript throws where the native module is absent. A port (`recognizer.ts`) holds everything that touches the module, so another recognizer can replace it.

**Where the audio goes.** OnCue receives no audio, only the text that is sent. No recording is written and no transcript is logged. Which recognizer listens is decided once per tap and kept for it, so a failure on the phone is said and never retried over the network.

| Mode | When | Permission asked | Audio |
|---|---|---|---|
| On the phone | iOS, where `supportsOnDeviceRecognition()` is true | Microphone | Stays on the phone |
| Apple's service | iOS otherwise | Speech recognition, then microphone | Goes to Apple |
| Android's default recognizer | Android | Microphone | May go to that service's provider |

The two iOS permission sentences and the Android recognizer the app may see are `DICTATION_PLUGIN` in `config/app-config.ts`. No entitlement is added.

**Permission** is read before anything listens, and asked for only when the system can still be asked. A refusal shows a line under the composer with Open Settings. Returning to the app reads the permission again, without asking or listening. A phone that restricts speech recognition gets a line and no button.

**The words** go where the cursor was at the tap, or at the end when no cursor is known, with a space added only where there is none. A selection is replaced by the first words, and stays if nothing is heard. Interim words are shown as they come. An empty final, an error, or an end never removes words already shown.

**What ends it.** A second tap stops, and the last words may still land. These abort at once and keep the words, and later results are ignored: Send (the words on screen are sent), typing (what was typed stands), opening Add, another route or sheet over the screen, leaving it, the app going to the background, a message or start on its way, and any other change to the draft. A call, a network failure, or a recognizer that is unavailable ends it with a line that says so, shown and read out only after listening has ended. Stop on a working run does not end it. It never starts again by itself and never sends. While a message is on its way the microphone is off, because the field is emptied when the message lands.

**Guards on the native module.** It holds one dictation at a time and sends its events to every listener, so a new one waits for the last one's end. The app gives up on a start after 5 seconds and on an end after 2. A start that arrives after its dictation was cancelled is aborted at once, so the microphone is never on with nothing on screen to say so. The iOS audio session is given back at the end, which the package does not do.

**Home's microphone** opens `/new`, which listens on arrival, once. The request is a flag in memory, not a route parameter, so no link from outside the app can open the microphone.

**In Expo Go** the microphone focuses the field, where the keyboard has its own dictation key.

Not verified, because it needs an installed build on a real phone:

- That a free Apple team signs the build.
- That on-device recognition starts with the microphone permission alone. Apple's reference says to ask for speech recognition before any task.
- The words over several sentences, over more than a minute, after a stop right on the last word, and in airplane mode.
- Calls, Siri, headphones, and music resuming.
- That the field does not report dictation's own writes as typing, and where the caret goes.
- That Hermes reports the phone's preferred language.

Dictating on a physical phone through that list would settle them. Recognition in the iOS Simulator is reported broken from iOS 26.4, so a failure there says nothing about the app. Android is bundled and has not been run.

## The cache and its rules

SQLite (`src/cache/cache.ts`, one file in the app's sandbox) holds the last session list, each session's event log with its last sequence, which ended run each session was last seen with, and whether the phone was last signed in. That record is deleted in the transaction that clears the rest, and alone when the rest cannot be cleared, so a saved list is not shown after a sign-out. Events are written up to 100 rows to a statement. The file uses a write-ahead log, emptied on sign-out, and `secure_delete`, so deleted text does not stay in it. Signing out clears the cache and the composer's drafts, then the token, and a part that cannot be cleared never keeps the token. A list read replaces the list and drops the log of any session no longer in it, so a session deleted elsewhere leaves the phone at the next read. Otherwise a session's log is kept whole, with no bound on its size.

The log holds every sequence from 1 to its last, none missing and none twice (`continueFrom` in `packages/client/src/sequence.ts`). The primary key `(session_id, session_sequence)` makes a duplicate impossible. An append that would leave a hole writes nothing at all. The socket applies the same rule before the cache sees anything: a frame that would leave a hole after the last event held is dropped whole and the socket is reopened from that event, after the usual backoff, so the server sends the missing events again; a `caught_up` past what arrived is treated the same way. A repeated or reordered batch adds each event once. A committed event this build cannot read (a type or field from a newer Worker) still holds its sequence: the cache stores the server's JSON as it came, and the screen steps over it, so an older app keeps its place rather than reopening the socket for ever (`heldFrom` in `packages/client/src/transport.ts`, `stepOver` in the protocol's fold). A write that fails leaves the cache short of the screen; the next open asks the server from where the cache ends. The server's log is the truth, and the cache is a copy of its beginning.

With no network the app shows the saved list and saved timelines.

## Streaming text

A model's deltas reach the phone as one frame each. The session hook applies them together at most ten times a second (`liveBatchMs` in `packages/client/src/react/use-session.ts`, which only the phone sets). The first after a quiet spell applies at once, committed events never wait, and what waits is applied before them.

The answer's own row paces the words onto the screen about thirty times a second (`src/timeline/reveal.ts`), so the batches are not seen. It trails what has arrived by about a quarter of a second, jumps ahead when far behind, and paces nothing when the person asked for less motion. Text already there when a row appears is shown whole.

The timeline's units are made again only when a committed event arrives or a message gets its first words, and a row is drawn again only then or when its own words or output change (`src/timeline/turn-units.ts`). The Markdown of a growing answer is parsed from two blocks before its end, and read whole once the answer is finished (`growingMarkdown` in `src/markdown/parse.ts`).

## Connection states

The client package's five states fold into three: **Live** (connected, or caught up), **Reconnecting** (connecting or retrying; the first connect of a screen reads "Connecting"), and **Offline** (the platform says it has no network). Live shows nothing; the other two show a pill under the top bar. The words describe the socket, never the agent: they say the session keeps running, and the session's own status is never replaced by them.

## Keepalive

Mobile networks drop a socket that has been quiet for a while without a close reaching either end. While its socket is open and the app is in the foreground, the phone sends `KEEPALIVE_REQUEST` (`packages/protocol/src/keepalive.ts`) every 25 seconds; if no frame of any kind arrives within 10 seconds, it closes the socket and reconnects. The session object answers through the Durable Object's automatic WebSocket response (record 01), which replies without waking the object, calling `webSocketMessage`, or reading a row. The browser sends none on a session's socket. Both send the same text on the session list's socket, which the workspace object answers the same way.

## One React

The workspace has two Reacts (the web app's and this app's), and the client package keeps the web's for its own tests. `metro.config.js` resolves every import of `react`, `react-dom`, and `react-native` from the app, and `jest.config.js` maps React the same way; without the Jest mapping the screen tests fail with React's "Invalid hook call". `scripts/check-one-react.mjs`, run by `pnpm check` on an exported iOS and Android bundle, fails when a bundle holds more than one copy of React or React Native. The app's Jest preset also brings `@types/jsdom`, which `.npmrc` keeps out of pnpm's hidden hoist so the Worker's typecheck never loads the DOM lib.

## Actions

Everything the browser does from the session screen, Home, and Settings is an action the phone can take, built as screen-free modules the screens call: `src/api/` for the HTTP routes and `src/actions/` for the session socket's commands, drafts, and the plain states a screen draws (`idle`, `sending`, `sent`, `not sent`, `failed`, with the Worker's or the object's own words for a refusal). The phone calls the routes and sends the commands the web does, with the same payloads; the Worker and the session object decide every one again.

- **Over the session socket** (`session-commands.ts`): messages, which the composer turns into the same four deliveries as the web's (`compose.ts`, a copy of the web's rules); cancel; every kind of approval, question, and policy answer; the approval mode and the push level; push, Create PR, update from base, and delete branch; checks; stopping one subagent; GitHub feedback; and starting or stopping the repository's app. The terminal's frames go over the same socket ("Session details").
- **Over HTTP:** starting a session, stopping the sandbox or keeping it running, archive, unarchive, delete, pins, the preview ticket, files and stored artifacts, attachment uploads (React Native's `fetch` reads the file from its URI as the raw body), `GET /api/me`, repositories and branches, and everything in Settings.
- **Setup is on the phone.** The phone still keeps no model key, GitHub token, or Modal credential: what the person types in a secure field, emptied as the request leaves, goes in one request body to the route the web uses, never in a URL, a log line, an error, a result, a draft, or the cache, and no answer brings it back. GitHub's install page opens in the system browser and returns to the deployment's own callback, so the app reads `GET /api/me` again when it comes back.

**Sent once.** A command is written to the socket once (`command-ledger.ts`). Its answer is the object's `command.acknowledged` or `command.rejected`, both durable, so they arrive live or in a replay. If the socket drops after the write and before the answer, the command's clock stops and the next socket's replay decides: an answer in it settles the command, and a replay that reaches `caught_up` without one marks it not sent. A command written while no socket was open is not sent at once, and is not held for the next socket. On a socket that stays up, no answer within 15 seconds marks it not sent; a late answer still settles it. A not-sent command is written again only when the person taps, under the same command id, so the object applies it at most once. A command written while a replay is still arriving is judged only after the socket has caught up and dropped again. HTTP actions follow the same rule: one request per tap, a second tap while it is out does nothing, and nothing is retried by itself. A start keeps its command id until the Worker answers, so a tap after no answer is the same start.

**Drafts.** The composer's text is kept per session in a `composer_draft` table in the app's SQLite file beside the event cache (`drafts.ts`), saved 400 ms after the last key and at once on a send. With it is the id of a message sent and not yet answered. The text stays until the object accepts the message; a refused message's text stays to edit, and the next send is a new message. After a restart, the replay settles a stored id: if it landed the draft goes, and if not it shows as not sent, and a tap sends it under the same id. The secure store holds the sign-in token alone. Signing out clears the drafts with the cache.

## Not built yet

Native push, the `oncue://` deep link, upload progress, a bound on the cache, and a simulator run inside `pnpm check` are in `../roadmap.md`, "Phone client".

## Testing

Record 23, "Phone client".
