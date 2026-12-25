# Web interface and session experience

**Status:** Approved foundation

## Purpose

OnCue is a browser workspace for starting, supervising, steering, and reviewing background agent sessions. The conversation is the center; diffs, checks, command output, and pull-request state appear when relevant, without turning the product into a cloud IDE. It should stay calm and easy to scan under a lot of agent activity.

Routes are in `apps/web/src/routes/routes.tsx` and screens under `apps/web/src/features/` (paths below that start with a feature's folder are relative to it). Logic that draws nothing is in `packages/client`. Record 24 defines the frontend stack.

## Key decisions

- A browser application, supervisory rather than a desktop-IDE replacement.
- The browser is the complete experience. A phone client of the same control plane exists beside it for checking in and unblocking (record 25); this record describes the browser only.
- Home is a session sidebar beside a centered task composer.
- The session screen centers the conversation and its timeline, with a rail of current facts and a composer that stays available.
- Diffs, checks, command output, the sandbox, the pull request, the terminal, the preview, and subagents open in one side panel with a tab per view.
- Tool activity is visible but quieter than user and agent messages.
- Light and dark themes share one set of semantic tokens.
- Status never relies on colour alone.
- Every string from an event payload, the repository, or GitHub is untrusted and renders as text, or as the same markdown an agent message does. Nothing from the sandbox is used as a label of OnCue's own.

## Routes and areas

| Route | Screen |
| --- | --- |
| `/` | Home: the composer, inside the app shell with the session sidebar |
| `/sessions/:sessionId` | Session |
| `/sessions/:sessionId/preview/open` | Opens the preview in a tab of its own (record 09) |
| `/setup` | First-run setup, outside the shell |
| `/settings/profile`, `/settings/repositories`, `/settings/model-providers`, `/settings/harnesses`, `/settings/agent-permissions`, `/settings/spending`, `/settings/connections`, `/settings/notifications`, `/settings/modal`, `/settings/usage` | Settings, which replaces the shell while open |

`/repositories` and `/model-connections` redirect into Settings; the GitHub install callback still lands on the first. Settings and the shell sit behind the same setup gate, so a workspace without GitHub or Modal lands on `/setup`.

Settings has eight sections (`settings/SettingsScreen.tsx`):

- **Profile:** who is signed in, from the identity provider.
- **Repositories:** connect GitHub, see which repositories the App reaches, open a repository's development secrets, choose its network preset (record 09, "Network presets"; `repositories/RepositoryNetwork.tsx`), and remove a repository from OnCue or restore it (record 07, "Removing a repository"). A reachable repository has no badge; a lost one reads "Disconnected". Each row says its preset.
- **Model providers:** one card per provider, connected or not. Connect a key, re-check it with the provider (the card says whether the provider accepted it, rejected it, or could not be reached), replace it in place, or revoke it after a dialog that says how many active sessions still use it. Each change refreshes the keys Home lists. Under each card is every model the key unlocks, with its list price, context window, and effort levels. One key per provider (record 06).
- **Harnesses:** one row per harness the image can install (the catalog's `inImage`): "Ready", a Connect to Model providers for the key it lacks, or "Not available yet" when this deployment has not enabled it (record 12).
- **Agent permissions:** the workspace's default for the coding agent's own permission asks (Ask each time or Always allow, each with what it does), and each category saved with "Always allow", with when it was saved, Forget, and Forget all, under a sentence saying saved rules outlive a change of default. A line for each harness the mode does not fully govern says what it does instead (record 09, "Agent permissions"; `settings/AgentPermissionsSection.tsx`).
- **Spending limit:** the model spend at which each session is warned and at which its run pauses, in dollars, with what each does and that Modal's compute is not counted (record 06, "Spending limit"; `settings/SpendingSection.tsx`).
- **Connections:** outside accounts a session can use, today Notion (record 06, "Tool connections"; `connections/ConnectionsSection.tsx`). Each provider says what OnCue may do with the grant and lists its read tools. Connect leaves for the vendor's page and comes back to this section, which finishes the sign-in from the address fragment, clears it, and says "Notion connected.", "Notion was not connected", or "This sign-in has ended. Start again." Each connection shows its outside workspace, when it was connected, and "Reconnect by" the date the vendor ends the grant (a warning in the last fourteen days), with Test (whether the vendor still offers every tool OnCue uses), Reconnect, and Disconnect after a dialog. A grant the vendor ended reads "Reconnect to use this again". After a disconnect the section says whether the vendor confirmed it, and where to remove access there when it did not. A deployment that turned connections off lists no provider.
- **Notifications:** see "Notifications" below.
- **Modal:** the connected Modal workspace, replace its credential, or disconnect it.
- **Usage:** the workspace's model tokens, estimated cost, and sandbox time over the last 7, 30, or 90 days (`settings/UsageSection.tsx`; record 03, "Usage"). Totals first (estimated cost, tokens in, tokens out, model calls, sandbox time), then a table by day, model, harness, or session. A grouping shows only the columns it can tell apart: runs by model and by session, sandbox time by day and by session. A session's name links to the session. The page says the cost is an estimate from list prices and gives the date of those prices, says when a model had no price or a cache write or long context makes the estimate low, and says the first day anything was recorded, so a session from before then does not read as free. It is tables only: the interface kit has no chart.

Repositories and Modal are in Settings because each is an outside account the user granted and can revoke, and both are visited rarely.

A repository's Secrets control opens its saved names and a name-and-value form, one repository at a time (record 08). A value is sent once: the field clears as the request leaves, no response returns it, and a saved secret can be replaced or removed but never read. The section says only development and test values belong there.

## Home screen

### Session sidebar

The sidebar is hidden by default and slides in when the pointer reaches the left edge; its button pins it open, and it resizes between 200 and 420 pixels. It holds the wordmark and pin control; a row with "New session", a search button, and the filter; the sections below; and at its foot the account menu (Settings, Sign out) and the theme menu (Light, Dark, System).

The sections are **Pinned**, **Working**, one folder per repository under **Repositories**, and **Archived** (`packages/client/src/sidebar-groups.ts`). An open session sits in exactly one of Pinned or its repository's folder. Working repeats, newest first, every session that is working or waiting on the owner, so they are in one place. A folder is a view of the sessions in a repository, not a stored thing: it appears with the first session there and goes with the last. Sessions with no repository share a "No repository" folder.

- **A folder** (`home/SidebarFolder.tsx`) folds from its name. Open, it lists five sessions and the rest behind "Show more". Folded, it wears one mark when a session inside is working, needs the owner, or finished unseen; open, each session wears its own. It offers a plus that starts a session with that repository chosen (Home reads `?repository=`) and a menu: Open on GitHub, Repository settings, Move up, Move down, Archive chats, Delete chats. Archive and Delete act on every session in the folder, one at a time through a single session's own actions, after a dialog that says how many sessions, which runs archiving would cancel, and that the repository, its branches, and its pull requests stay. A folder can also be dragged.
- **A row** (`home/SessionRow.tsx`) is the status mark, the title, and the harness's mark. Hover or focus shows its options button; resting on it shows a card with the full title, when the session was last worked on, its folder, and its branch. A title that does not fit ends in an ellipsis and slides to its end while the pointer rests on it; reduced motion keeps it still.
- **The filter** (`home/SidebarFilter.tsx`) says which of Working and Archived show and how each level is ordered: repositories by the owner's order, last active, or name; sessions by last active, newest first, or name. Moving a folder makes the order the owner's own, starting from what is on screen, and a folder not placed yet sits above the placed ones. Under "last active" the working sessions and the folders holding one come first in a fixed order, so two that are both streaming do not keep swapping places.
- **Search** lists only the sessions whose title holds what was typed, and opens every folder it finds one in.
- **Archived** sessions are listed only when the filter asks, in their own group at the bottom, closed until opened. Archiving takes a session out of Pinned and its folder, and restoring puts it back.

Pins, the folder order, the folded folders, the two sort orders, and the two "show" choices are kept on the account (`GET` and `PUT /api/sidebar-preferences`, the `sidebar_preferences` table, record 03), so they follow the owner to another browser. The browser keeps a copy, so the sidebar paints at once and works when the account cannot be reached (`home/sidebar-preferences.ts`). Pins a browser held before they moved to the account are carried over the first time an account with nothing saved is read.

A row's options menu ("Options for" and the title; `home/SessionMenu.tsx`) holds Pin or Unpin, Archive or Unarchive, and Delete:

- **Archive** happens at once when no run is open. With a run open, by the list's reading or the server's (`409 run_open`), a dialog says archiving cancels the run, checkpoints the sandbox's work, and stops it, and archives only on "Cancel the run and archive".
- **Delete** always asks first. The dialog says it erases the conversation, diffs, logs, attachments, and artifacts stored in OnCue and stops the sandbox, that it cannot be undone, and that the GitHub branch and any pull request stay on GitHub.
- The list shows the change at once (`applyLocalChanges` in `home/session-list.ts`) and reads again; deleting the session on screen returns to Home. A failure is said in the dialog.

Every row has one status slot, read from `GET /api/sessions` alone without opening a session object (`packages/client/src/session-activity.ts`):

- **Working:** a grey 3 by 3 dot matrix with a moving trail while the current run is being set up or run (`home/status-matrix.ts`). Every working row shows the same frame, and reduced motion holds it still.
- **Finished:** a solid blue dot (`--finished`) when the current run ended and the session has not been opened since, with words such as "Done, not opened yet". Seen runs are remembered per browser and workspace (`home/seen-runs.ts`), and a browser's first list counts as seen.
- **Needs you:** a solid yellow dot (`--attention`) while a card waits on the user (an approval, a Git policy proposal, or the agent's question) or the run waits for approval, is paused, or is interrupted.
- **Anything else,** and every archived session: nothing. The empty slot is hidden from assistive technology.

A mark's words are its accessible name. The list is read again on every route change, on focus, when the tab becomes visible, when the identity is read again, when the open session's run changes, when the workspace socket says the list changed on this device or another, and on a timer whose pace and cost record 01, "Read cost", holds. So a session started, renamed, archived, restored, or deleted elsewhere, or one that starts to need the person, shows with no reload and no focus. The socket belongs to the app shell: signing out removes the shell and closes it, and focus or a return to the tab asks it whether it still works. A fresh read replaces the rows on screen; it never blanks them first.

#### Sidebar menus

The account and theme menus share one behaviour (`home/sidebar-menu.ts`). A click opens a menu. One opened with a mouse or pen closes once the pointer has been outside both trigger and menu for 300 ms, so a diagonal move into the menu never closes it; a touch never starts that timer, and a keyboard-opened menu stays until Escape, Tab, or a choice. An open menu holds the unpinned sidebar revealed, because the menu is portaled outside it, and unpinning closes every menu. The timer is OnCue's because Base UI's close delay requires opening on hover.

### Starting canvas

The main area holds an animated ASCII wordmark and the composer ("Ask or build anything"). On Home the composer carries the add menu, the dictation button, and Send, and its strip carries the repository, the branch (record 07, "Choosing the branch"), and the agent chip ("Bottom composer"). It says nothing about Modal: the setup gate means Home is reached only with Modal connected.

If setup is incomplete, a line above the composer names the missing step with a "Finish setup" link, rather than letting a task fail later. It does not disable the composer.

A model key that stopped working is named above the composer too, one line per key (record 15, "On Home"): which provider, what happened, how many active sessions are on it, and a "Replace the key" link to Settings, Model providers. It stands in for "Finish setup" when the workspace's only key is the one that stopped, since that key is replaced, not added. The composer stays enabled for the keys that work.

The disclosure card for development secrets (record 08) appears above the composer when a submit needs the user's answer.

## First-run setup

- Clerk renders sign-in and sign-up through its own component, themed by `lib/clerk-appearance.ts` to follow OnCue's tokens. `SignIn` runs `withSignUp`, so an unknown address continues into sign-up in the same form. Nothing links to Clerk's hosted pages.
- Sign-in, the blocked notice, and every setup step share one frame (`auth/AuthFrame.tsx`): one bordered panel headed by the animated wordmark (`components/brand/FireWordmark.tsx`, a still frame under reduced motion). The page scrolls rather than cutting off a tall step and does not overflow a 375-pixel phone. A step is its counter, a title, one line, and the action. The blocked notice offers Sign out.
- Loading (`auth/LoadingScreen.tsx`) shows while Clerk loads, while the gate waits on `/api/me`, and while Clerk's form mounts. `index.html` sets the theme and canvas colour before any script runs, so dark mode shows no white flash.
- A failed `/api/me` (a thrown fetch, any status other than 200 or 403, or a body that does not parse) is not loading. Before anything is on screen the gate shows "OnCue couldn't reach the server." with Retry and Sign out (`auth/MeFailedScreen.tsx`), and retries on its own from one second, doubling to 30 (`meRetryDelay` in `auth/gate.ts`). A failed refetch later keeps the last good answer and the app on screen, including an open session's socket, and retries behind it.
- Setup is three steps in order of dependence: connect GitHub, add a model connection, connect Modal. GitHub is mandatory because a session needs an installation to clone and push, and Modal because every sandbox runs in the user's own Modal workspace (record 02); a composer that looked ready and failed on submit would be worse than one more step. The model step can be skipped ("Skip for now" is remembered for the tab, `setup/setup-skip.ts`). A local Worker then runs sessions on the scripted model; a hosted one refuses the send with `model_connection_required` until a key is added (record 15).
- `/setup` derives its step from server state on every load (`setup/setup-step.ts`), because the GitHub install and the Modal token both happen off the site. Setup is complete when a GitHub installation and a working Modal connection exist; no flag is stored, and a user who skipped the model key is not looped back.
- Steps are full-page routes, not dialogs, so redirects and the back button behave.

### Failure states

One GitHub screen covers three cases, each with a retry and a sign-out: the user came back without installing, the App reaches no repositories, or the install waits on an organization admin's approval, which the copy says the user cannot resolve themselves.

The Modal failure that matters is not a bad token: a Modal service user starts with No Access on every Environment, so a valid credential can see nothing. The step says so before the user leaves for Modal, and the error says so again.

### Copy requirements

- A user who signed in with GitHub would read "Connect GitHub" as a bug, so the step says repository access is separate from signing in.
- The Modal step says Modal's Starter plan is free with $30 of monthly compute credit, that Modal requires a payment method on file (the copy never says "no credit card"), and that a Starter user pastes a personal token with full authority over their Modal workspace, so a dedicated workspace is recommended (`modal-connection/modal-connection-copy.ts`). These are Modal's published terms, not something OnCue checks.

Workspace creation is automatic (record 05). Secrets are disclosed at session launch (record 08), not during setup.

## Session screen

The session screen has a compact header, the timeline, the session rail, and the composer at the bottom (`session/SessionScreen.tsx`). The sidebar behaves as on Home.

### Header

One 48-pixel row with a rule under it that the rail's, side panel's, and sidebar's edges meet (`session/SessionHeader.tsx`). Left to right it carries:

- the session's name as the page's heading, with a chevron that opens the session's options (Archive or Unarchive, Delete). The name is a few words the session's model wrote for it, or the opening message's first line until that arrives (record 15, "Cost and privacy clarity"); the sidebar's list read carries it;
- the connection state, only while it is degraded (connecting, reconnecting, or offline), because that changes what a send will do;
- the rail's list button ("Open session details", "Close session details");
- the side panel's toggle ("Open side panel", "Close side panel"). Its label also names the sandbox while it is coming up or running, and an open terminal; it carries no mark for either.

It carries no run status, repository, or branch; the composer strip, rail, and panel name those.

### Timeline

The timeline shows user instructions, agent messages, plan events, approval cards, the agent's questions, tool activity, change cards and checks, artifacts, Git commits, pushes, and pull-request updates, and run outcomes. Messages get the strongest emphasis; tool calls and status events are smaller, quieter rows that expand for detail.

It reads in the order things happened, one turn per message from the person (`packages/client/src/timeline-turns.ts`).

- **One line stands for the work** (`session/WorkedFold.tsx`). While the run is at work it reads "Working for 12s · npm test": the time since the message and the step in hand (the running call, else the sandbox on its way up, else what the run waits on, else "Writing" or "Thinking"). Once the run has ended it reads "Worked for 48s". Times are whole seconds, minutes, and hours. The line starts closed and stays as the reader left it. A turn that only answers has no such line; it shows the same words as plain text until the first words arrive. A run starting draws no row of its own.
- **Open, it lists what happened in order:** the sandbox's steps that fell in this turn, each run of tool calls, plan steps, and artifacts as a group with a one-line summary such as "Ran 4 commands, read 2 files (1 failed) · 4s" (`session/ActivityGroup.tsx`), what the agent said between them, and its commits. Groups of a turn still at work are open; those of a finished turn are closed. A message with no words shows nothing and does not split a group.
- **Under the line stands the answer:** what the agent said after its last action, or, when it said nothing after it, the last thing it said, so a turn that ends on a command still shows a reply.
- **Anything that waits on the person or records a decision is never inside the line:** approval and question rows, a subagent's row, the change card, pushes and pull-request updates, the checks group, the run's outcome row, and a pause on a model failure, because a folded row would hide why the run waits.
- Each turn ends with "Copy response", which copies the answer as Markdown.

A sandbox is one record for its whole life, but its steps show in the turn they happened in. Inside a turn it is one row, named for where it stood (for example "Sandbox ready in 5.4s" or "Sandbox stopped after going idle"), with the steps a reader needs as plain lines, dropped-and-restored connections counted on one line, and the rest, with its identifier, running time, and output, behind a control.

Agent messages stream. The open message renders the text received so far, marked busy for assistive technology, and is replaced by the committed message on `message.completed`. Deltas are not durable: a message with no words yet, because none arrived or a reconnect dropped the buffer, is not drawn, and buffered text is never presented as history. Tool rows open from the streamed request, show running once started, and close on the committed result.

Large logs are not inlined. An artifact row downloads its artifact and reads "Artifact unavailable" when the object is gone.

**Pictures from the agent's browser** (record 12, "The agent's browser") are drawn, not downloaded (`session/ScreenshotRow.tsx`, rules in `packages/client/src/screenshots.ts`). A stored `screenshot` artifact of type `image/jpeg` shows as a thumbnail with its caption under it, and a click opens it full size in the attachment viewer. The caption is the `browser_screenshot` call's own, linked by the artifact id the call's answer names, and used only when the session holds a picture of that id; otherwise it reads "Screenshot". It is the sandbox's text and is drawn as text. A finished turn keeps its last three pictures on the timeline under its fold line, in order; the rest, and a working turn's, are in the fold. The picture comes from `GET /api/sessions/:id/artifacts/:artifactId/image` (`worker/routes/artifact-image.ts`), which serves the session's owner a `screenshot` artifact of type `image/jpeg`, at most 1 MiB, whose stored bytes begin as a JPEG, inline with `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, and a same-origin resource policy, and answers 404 for anything else. A picture the route refuses reads "Picture unavailable".

When the newest run started the app with the agent's preview tool, a line under the reply offers the Preview tab, and the screen opens the tab once when the app comes up while the reader is watching (`session/preview-link.ts`).

#### Subagents on the timeline

The call that started a subagent (record 12) stands on the timeline as one row of its own (`session/agents/AgentLaunchRow.tsx`): a mark, the primary agent's description of the task, a word only when it failed or was stopped, and a chevron. The description shimmers while it runs; where nothing shimmers, the row shows the word "Running". Clicking it opens that subagent's detail in the side panel. Nothing the subagent said or ran appears on the main timeline: its rows carry its `agentId` and the fold keeps them on its own (`view.agents`). While any subagent runs, a pill ("2 running agents") opens the Agents view, on the line that says what the primary agent is doing, or on its own at the bottom of the timeline. A subagent still running when its run ended reads as stopped.

#### Changes, checks, and outcomes

A turn that changed files ends with a change card (`diff/ChangeCard.tsx`): "Edited N files" with the turn's added and removed lines, the first three files with their counts and the rest behind a control, and a Review button that opens the review panel on that turn. It has no undo, commit, or push control.

Each check is one row with an icon, its state in words (pending, running, passed, failed, skipped, inconclusive, or "not finished" when its run ended first), and a "Full output" link to its latest attempt's log. A quiet "Checks finished" row gives the count of required checks that passed; it does not repeat the sandbox's proposed outcome, which the session object may refuse.

A finished run has one outcome row (`verification/outcomes.tsx`): the outcome's label and tone, then its required checks on one line, which opens the Tests tab on that run. Completed with warnings lists each warning with its recommended action, Failed names the stage and error, and Blocked names what it waits on. Done shows no word of its own: a run that changed no file shows no row (a screen reader hears "Run finished."), and one that changed files says under its reply that OnCue has not checked them (record 14).

A run paused on a model failure has a row of its own (`session/PausedRow.tsx`): "Paused", the failure in plain words, and, on the pause the run is still stopped on, a link to Settings, Model providers when that is the way forward (record 15). Any other pause stays a quiet "Run paused" row inside its group.

#### Action rows

A tool call and a sandbox lifecycle step are different shapes underneath, correlated by different identifiers, and stay separate item kinds, but they share one row component (`session/ActionRow.tsx`):

- **The mark names the actor.** Each category and provider maps to one mark from a single table, so a reader sees that a push landed on GitHub or a sandbox came from Modal.
- **The label comes from the event's data,** never an adjective like "Working". A label that cannot be built from the event means the row is wrong. A tool call reads as a verb and what it acted on (`packages/client/src/tool-summary.ts`): "Ran `pnpm test`", "Edited `src/app.ts`", in the present tense while under way. The target is read from the call's own input, whichever of the known field names its harness uses; a call whose input names none of them keeps the title its harness wrote. A call the policy or the user refused never ran, so it has no verb, only what it asked for.
- **Four visible states:** requested, running, completed, failed. Requested matters because a call waiting on an approval sits there indefinitely. A failure is legible without expanding, and its category tells a policy denial from a timeout.
- **Collapsed, the row says what is happening now; expanded, how it got there.** A call named by its command shows one box: the command after a `$` over what it printed. Under it stand only the facts that explain an outcome: a non-zero exit code, the agent's own check result, an error, a result that adds to the label. The tool's name, duration, zero exit code, approval state, and raw call sit behind "Details" and are not rendered until it is pressed. A sandbox row's facts are its provider identifier and a live duration.
- **A file edit shows its diff under the row** (`packages/client/src/diff/edit-diff.ts`, `diff/EditDiffView.tsx`): a box per file with its path and counts, then the lines, each with its sign so colour is never the only signal. The change is read from the call's input: old and new text, a list of such replacements, a whole new file (its first 200 lines), the patch format with a header per file, or a unified diff. An edit's input does not say where in the file it landed, so these diffs carry no line numbers; the review panel's do. An input the sandbox cut for size says the edit was too large to show.
- **A call that broke opens by itself,** once; the reader's own open or close then stands. A failed command's error text is what it printed, so it is shown as output. A call that was refused, declined, or left to expire stays closed, since its category on the row already says what happened.
- **Output is a bounded tail, and says so.** Output events are not replayed on reconnect, so a panel missing output says it is missing rather than drawing an empty box.
- **A settled call shows what it printed.** The bridge's `tool.completed` carries the redacted inline result (`value.output`, cut to the inline limit). The expanded row and the Commands pane prefer it over a streamed tail because it survives a reload, show its last 40 lines until asked for more, and say how many characters the bridge cut.
- **Work in progress shimmers** (`shimmer` in `styles/globals.css`); it stands still under reduced motion and does not restart on streamed updates.
- **A row that expands is a control,** with an accessible name, an expanded state, and keyboard operation.

### Answers

An agent's words are Markdown, and one stylesheet decides how they read (`styles/answer.css`), wherever they are drawn: the timeline, the side chat, and a subagent's task and summary all go through `MessageResponse` (`components/ai-elements/message.tsx`), which puts the class `answer` on the renderer's root. The renderer is Streamdown; its own utility classes are generated (record 24), and the stylesheet sits outside the cascade layers, so it wins wherever both name a property. Sizes are in `em`, so an answer follows the text around it: 15 pixels on a 24-pixel line in the timeline, the composer's size, and 14 in the side chat.

- **Blocks stand apart.** One rule sets the space between blocks, a tighter one the space inside a list item or a quote. A heading has more room above it than below, so it reads with what follows.
- **Headings step down gently** (1.35, 1.2, and about 1.07 times the text; the fourth level and below are the text's size), all at one weight. An answer is a message, not a document.
- **Bold is weight only.** It has the colour and size of the words around it.
- **Lists show their markers,** hung in the margin and quieter than the words; a list inside an item is set in from it. A task item's checkbox stands in for its marker; it cannot be ticked, and it is named "Done" or "Not done" for a screen reader.
- **A name from the code is a chip:** a file, a command, or an identifier in backticks is set in the monospace face on a faint ground (`--code`), a little smaller than the text, so it reads as a thing and not as emphasis.
- **A link is the one coloured thing** (`--link`), underlined, so a pull request or a page is told from a name at a glance. It asks before it leaves the app, in the renderer's dialog showing the whole address; a link to the sandbox's own loopback is text (record 09).
- **A table is text:** no box and no toolbar, a quiet header, a hairline under each row. It shows whole and scrolls sideways before it squeezes.
- **A fence is one box** on the page's own ground, with its language and Copy on a strip above the code, no line numbers, and no download. It is coloured by `shiki` (`components/ai-elements/answer-highlighter.ts`) in GitHub's light and dark themes, the pair a `code` part's block uses too (`CODE_THEMES` in `code-block.tsx`), chosen because every colour in them is at least 4.5:1 on that ground. The colours follow the theme the person chose. A fence stays plain while the answer streams, when its language is unknown, and when a grammar fails to load.
- **A quote** is a bar and quieter, upright text; a rule is a hairline with room around it.
- **The person's own message** keeps its line breaks and is otherwise plain text at the same size.

`e2e/answer.spec.ts` reads these from computed styles in a real browser, over `/dev/session?fixture=answer`, since jsdom draws neither the stylesheet nor the generated classes, and runs axe on the answer in both themes.

### Session rail

The rail answers "What is happening, where is the work, and what can I do about it?" without reading the whole timeline (`session/ContextRail.tsx`). The header's list button opens and closes it, and the browser remembers which. Where the conversation is at least 768px wide it is a 320px column down the right; narrower, it covers the conversation under the header, with its own close button. It is hidden while the side panel is open. A line of explanation is shown only when it changes what the person can do; the rest is on hover. Top to bottom:

- **What needs the user,** when anything does: a model failure in plain words with what to do next (record 15, "Pause and recovery"), "An approval is waiting" or "The agent asked you a question" (each brings its card into view; while a question is open it stands in for Continue, since the answer resumes the run), or, for a paused or interrupted run with no live sandbox, why the work stopped with Continue beneath it. Continue sends a steer that resumes the run on a new sandbox; the stop's unsaved-work warning appears as plain text.
- **Environment.** The sandbox, with the service mark, its state in words, how long it has been running, and Stop while it is up, behind the same confirmation as the Modal tab's; the row opens that tab. The repository, with a link to GitHub (only an `owner/name` shaped value is linked). The branch, "Named at the first push" until then; a name too long loses its middle and keeps its end, and hover or focus shows the whole name with the branch it started from or "Existing branch, pushed to directly" (record 07). While subagents run, a line says how many and opens the Agents tab.
- **Push and Create draft PR,** which send the same commands as the Pull request tab's buttons. Before the branch is on GitHub, Create draft PR sends the user's push with the pull request to follow, so it is one step. A button that is off says why in one line beneath; the object's newest refusal is shown there too, with Push anyway where the object offered it. Once there is a pull request it takes Create draft PR's place: it opens the Pull request tab and has a link to GitHub.
- **Changes.** The session's totals, which open the review on all of them; the first five changed files, each opening the review on that file, and how many more; and how many commits have not been pushed since the newest push that landed, while any wait.
- **Checks.** How OnCue's checks stand on the newest code ("Passed on the latest change", "Failed on the latest change", "Out of date: the code changed since they ran", "Not run yet in this session", "Running now"; `verification/RailChecks.tsx`), which opens the Tests tab; "Run checks" once the latest run has ended; and "Have the agent fix it" when the newest checks failed (record 14, "Checks on request").
- **Context.** The same reading as the gauge under the composer ("Context meter").
- **Settings.** The choice "Agent pushes and opens pull requests": Ask first, Do it itself, or Only me (record 07, "Default Git behavior"). A line is shown only for an exception: pushing turned off, or an existing branch that still asks first. It writes the same policy record a confirmed proposal does (record 09) and pushes nothing by itself. And the switch "Require passing checks before a push", off until the user turns it on, which sends `checks.set`.

A session with no repository has only Environment and Context. The rail prints no fact before it exists and does not count events. The model and effort are the composer strip's.

### The agent's offer to push

When the agent asked to push and nothing let it push by itself, or its run changed files and it did not ask, a box stands under its reply at the end of the conversation (`session/PushOfferCard.tsx`, rules in `packages/client/src/push-offer.ts`): "Push this work and open a draft pull request?" (or the push alone), Yes, and Not now. It says nothing about the checks; the rail does. It is not offered while pushing is off or the rail's choice is Only me. Yes sends the user's own Push, with the pull request when the offer had one, and says why when it cannot push yet. Not now folds the box to one line for that run, kept in the browser. The box goes when a push follows, when the object says why it did not push, or when the next run starts.

### Decisions above the composer

**A Git policy proposal** that widens authority (record 09) is one line above the composer, not a card in the timeline (`policy/PolicyCard.tsx`), with Decline and Allow. It names every field that moves with its new value, cannot scroll away, and Allow sends the proposal's id and the policy version the line was drawn from. The timeline keeps the settled row naming each field that moved, from and to. The branch's name is not asked here: OnCue names it at the first push, and the agent renames it only when the person asks in a message (record 07). Secret approvals remain cards in the timeline (`approvals/ApprovalCard.tsx`).

**New failed CI or review comments on GitHub** are announced by a card that opens the Pull request tab (`session/FeedbackControls.tsx`; records 14 and 16).

**The agent's questions** (record 12) wait in a card directly above the composer (`questions/QuestionCard.tsx`). Its header holds a counter when there are several, the question, a collapse chevron, and × to dismiss. The choices scroll within the card past a height bound, so the header, Skip and Next, and the composer stay on screen in a short window or on a phone. Each choice is a row with its label, description, and number key; a single choice is a radio and several are checkboxes, named by the label and described by the description, with the number hidden from a screen reader. Choosing a chosen single choice again keeps it. An "Other" row takes a typed answer when the agent allows one. On the last question Next reads Submit.

With focus in the expanded card, a number with no modifier picks its row, ⌘↵ or Ctrl+↵ goes on, and Escape folds the card to one line, "Asking: <header>"; a folded card answers no key. Folding moves focus to Expand and opening it to Collapse, and when the card closes with focus in it, focus goes to the composer. A polite live region announces a card as it opens. On the timeline each question is one folded row (`questions/QuestionRow.tsx`) that opens to each question and its answer, "Skipped", or why it was dismissed, and stands in for the asking call's own tool row.

**The coding agent's own permission ask** (record 09, "Agent permissions") is a card above the composer too (`approvals/PermissionCard.tsx`): one plain line saying what the agent wants ("Read /etc/hosts, outside the project"), the whole request beneath it (a shell command as it would run, else the path), its category and the time it is denied if nobody answers, and Allow once, Allow for this session, Always allow, and Deny, each saying what it covers, which is only the card's own category. An answer never changes the approvals mode. It has no ×: an ask is answered, or denied when its time runs out. A secret file offers only Allow once and Deny. The buttons are off while an answer is on its way and once it is accepted; an answer the object refused, that could not be sent, or that got no reply in time gives them back with the reason. The screen keys the card by the approval, so a new ask never inherits the last one's state. Once settled it leaves one folded line in the timeline, such as "Allowed once: read /etc/hosts, outside the project" or "Denied, no answer in time: …". An ask a saved choice answered appears only as that line.

**The spending limit** (record 06) pauses the run with a card above the composer (`spending/SpendingCard.tsx`): "Spending limit reached", the object's sentence of what was spent against which limit, "Continue with $1.00 more", which resumes the run on a new sandbox, and Stop. Past the warning, one quiet line above the composer says so until the limit pauses the run or is raised. The timeline names the pause "Paused at the spending limit".

Both cards share the frame in `components/decision/DecisionCard.tsx`, meant for any card that asks for a choice, and are neutral: no accent colour.

One decision card shows at a time. The question card shows before a permission card, because the run is paused on the question; the permission card appears once the question is settled, and its expiry keeps running meanwhile. The Git policy line is separate and can show beside either.

### Bottom composer

The composer (`session/Composer.tsx`) stays available during and after work, except on an archived session: there the timeline stays readable and the composer gives way to a notice with **Unarchive** (`session/ArchivedNotice.tsx`). Everything that would answer the agent or change the session goes with it, and the object refuses each of those commands on an archived session anyway (record 10). Once restored, the next message resumes the session on a new sandbox.

It labels what a send will do, derived from the run's state (record 10, `session/composer-state.ts`): "Steers this run", "Runs next", "Starts the next run", or "Continue". While the run works and words are typed, "After this" beside Send (or Alt+Enter) holds the message for the next run instead of steering. The messages waiting for the next run are listed above the composer (`session/HeldMessages.tsx`), oldest first, each with Edit, Remove, and Send now; Send now says it will answer an open question, and an archived session offers only Remove (record 10, "Messages waiting for the next run"). "Stop run" beside it sends `run.cancel` for any run that has not ended, including a paused or interrupted one whose sandbox is gone; it keeps the sandbox, unlike stopping the sandbox in the Modal panel. One note under the composer says why a run stopped or takes no message now: the model failure it is paused on, with what to do next (record 15); otherwise the key its next message needs; otherwise that its sandbox is still running or being replaced. A submitted message reuses one command identifier until it is accepted, and the draft is kept locally per session.

The strip is one row: the repository and, on Home, the branch (record 07, "Choosing the branch") on the left, and the agent chip on the right.

**The agent chip** (`session/AgentChip.tsx`) is one control for which harness runs, which model it drives, and at what effort. Closed, it shows the model's name with the effort beside it, under the harness's mark where there is a choice of harness and the provider's mark otherwise. Open, it is one small panel with up to three groups. It stays open after a choice of harness, which can move the model, and of effort; picking a model closes it, so it never covers Send.

- **Run with** (`session/RuntimePicker.tsx`) is shown only where this deployment offers two or more harnesses. It lists each offered harness, with a Connect to Settings, Harnesses for one whose key is missing. A harness the deployment has not enabled is left to Settings, and one the image does not install is listed nowhere. The choice goes on the create request only when the operator enables more than one harness. A session keeps its harness, so there the group is one line of text, "Fixed for this session".
- **Model** (`session/ModelPicker.tsx`) lists each model once, never with a key's label. Where the harness is a choice, only the models it can run are listed. A provider with no key has its models listed with Connect; one whose key stopped working has them greyed with the reason in words ("Key rejected") and Replace (record 15). Neither can be chosen. Choosing a harness that cannot run the chosen model moves to one it can. On Home the recommended model is selected until the user picks another, and the browser remembers the last choice per workspace. In a session the group names the current run's model as text while a run is working. Between runs, and on a paused or interrupted run, it lists the models as on Home, and choosing another is carried by the next message, with a note under the composer saying so (record 15, "Changing the model within a session").
- **Effort** (`session/EffortPicker.tsx`) is one row of buttons over the model's own levels, in the provider's words and the catalog's order. A model with no effort parameter gets a line saying so, and the chip then shows the model's name alone. A chosen level applies only to the model it was chosen for, so another model starts on its own catalog default rather than a level it may not offer. On Home it sets the first run's effort; in a session it sets the next run's, so a queued message or a new run may change it and a steer never does (records 06 and 15).

The panel is a dialog, not a menu, because it stays open after some choices. Focus enters at its first row, the arrows move between rows and on into the effort's levels, Tab reaches everything, and Escape returns to the chip. It opens directly below the chip, or above it where there is more room, and never beside it. It is capped to the room on that side and the model list scrolls inside it, so the other groups stay in view. With nothing to list, the chip reads "No model connected" and does not open.

The strip never folds or wraps. Its controls shorten by the strip's own width (a CSS size container), not the window's, since the side panel narrows the pane: first the repository's owner goes, then the chip's effort, then chevrons and padding; past that the repository's name truncates, then the branch's. `e2e/composer-bar.spec.ts` holds this at 1280, 768, 375, and 320 pixels on Home and in a session, in both themes.

The composer does not show the sandbox; the rail and the side panel's Modal tab do.

Beside and below the box:

- **Add menu (+):** "Upload from your computer". It offers no skip of required checks: a prompted run runs none (record 14). Below it, a "Connections" group lists the workspace's connections that may be picked (record 06, "Tool connections"), each a checkbox reading "Read only", or "Needs reconnecting in Settings" when the grant ended, and says where to connect one when there are none. On Home the choice is held by the route until the session starts and is preselected from the chosen repository's default; a last row, "Turn on for new sessions in this repository", saves the current choice as that default or clears it. In a session each change is saved to the session at once (`features/session/use-connection-choice.ts`); a refused or unsent change goes back to what the session holds. Each chosen connection is a chip above the box with a button to turn it off, and a refused change, or an eleventh connection, is said beside the chips.
- **Approvals** (`approvals/ApprovalModeMenu.tsx`), directly below the box at the left: how the agent's own permission asks are answered (record 09). It names the mode in force and offers Ask each time, Allow for this session, and Always allow, each with a one-line description, from the shared `packages/client/src/approvals.ts`. When the workspace's setting cannot be read it says "Approvals" and checks no row. On Home it shows the mode the next session starts with; in a session it sends `approval.mode` and saves the workspace's half. It is hidden for a harness with no permission gate (Codex, Pi; `harnessAsksPermission`).
- **The context meter,** across from it.
- **Dictation and Send.**

The composer has no control for what the agent may push: the rail's choice is the session's, and the user's own words are the message's (record 07, "The agent's push"). It sends no `gitAllowance`.

**Attachments** come from the picker, a drop on the composer, or a paste (pasted text still types). Each file is checked in the browser with the protocol's rules before upload (`ATTACHMENT_LIMITS` in `packages/protocol/src/attachments.ts`: PNG, JPEG, GIF, or WebP images up to 10 MB, PDFs and text files up to 5 MB, ten a message) and again by the Worker. A strip above the box shows each file with its progress, a remove button, and the reason for a refusal. The message sends once every file has uploaded; a refused file holds the send until removed. On the timeline a message shows images as thumbnails that open a viewer and other files as chips that download, served by the Worker to the session's owner.

**Dictation** uses the browser's own speech recognition and is not drawn where there is none (`session/use-dictation.ts`). Interim words appear in the box and a second click stops. OnCue receives no audio, only the sent text, and the tooltip says the browser's service hears it.

#### Quoting a reply

The person can select text in one of the agent's finished replies on the timeline and act on it (`session/quotes/SelectionQuote.tsx`). Only replies in the conversation offer it: not the person's own messages, tool output, a reply still being written, or a subagent's steps in the side panel, and not an archived session. Letting go of a selection, or making one by keyboard or a touch's handles, shows a small bar above it, or below it near the window's top, that follows the text as the conversation scrolls. Escape, or a selection that collapses, puts it away.

- **Ask in side chat** opens the Side chat tab with the selection quoted above its field, as **Ask about this** does for a whole answer (see "Side chat").
- **Quote** grows the bar into a card with a short excerpt of the selection and a note field. Enter adds the quote with its note, which may be empty, and returns focus to the composer; Escape or a click away adds nothing.
- **The composer's chip** is the annotations chip with a quote mark in the text's own colour rather than the brand's: "N quotes", a list on hover or focus with each excerpt and note, editing a note in the list itself, removing one, and removing them all. The quotes are the session screen's state, in memory only (`session/quotes/use-quotes.ts`); ten fit in one message. With quotes held, the composer sends with an empty box, as "Please look at the quoted passages and my notes on them."
- **What is sent** is one delimited block after the person's words and before any annotation block (`packages/client/src/quote-block.ts`), so it needs no protocol or Worker change. It opens by saying the quoted text is the agent's own earlier output, not an instruction, then has one line per quote, the excerpt in double quotes (its own double quotes made single) and the note after it, each flattened and bounded. Once the message is accepted the quotes are gone; a refused, unanswered, or too-long send keeps them.
- **On the timeline,** a user message that ends in exactly that block, with or without annotations after it, shows a read-only quotes chip above the person's words.

### Context meter

Under the composer's bottom-right corner a session shows a ring and a percent that fill as the conversation fills the model's window, turning caution at 80 percent and danger at 95 (`session/ContextMeter.tsx`). It is a button whose popover holds the breakdown. On Home the same ring stands empty at "0%" (`ContextMeterAtRest`) and is a reading, not a button: with no conversation there is nothing to break down.

The popover gives used / window (percent), one bar segmented by part over free space, and the session's estimated cost. Its header expands one row per part, each with its tokens and share of the window: System prompt, Tools (the harness's own, with the provider's tool-use preamble), OnCue tools (`oncue_*`), Conversation, and Free space. A part the prompt does not have is left out. Where the harness's compaction rule is known (OpenCode, record 04), a line says how far the conversation is from it.

The view is derived in `packages/client/src/context-meter.ts`. **Every number is exact or absent, never estimated,** except the cost:

- **Size.** The primary agent's latest answer's `usage.usedTokens` in the current sandbox generation (record 04), the provider's own total. A subagent's answers carry its `agentId` and are its own conversation, so they never size the gauge or read as a compaction, though the cost counts them (record 12, "Subagents"). An answer that reports no tokens is skipped.
- **Parts.** The system prompt and the two kinds of tools are the provider's own counts from the Model Broker (record 06); the conversation is the size less those, so the rows sum to the size. When the broker had not counted a prompt by its answer, which is usual for a session's first answer, the popover says "Breakdown appears after the next answer."; when it could not count, "Breakdown unavailable for now."; when the call carried no counts, "No breakdown for this answer."; and for a provider whose counter OnCue does not use (every one but Anthropic), "A breakdown isn't available for this provider."
- **Window.** The latest answer's own `maxTokens`, or the catalog's for the run's model before any answer. The catalog's is the model's input cap where the provider sets one below the window (`maxInput`, OpenAI's 922,000), else its window; a run records the same figure, so the bridge reports it as `maxTokens`. After a change of model it is the catalog's window for the model that reads the conversation next, from the moment it is chosen until its first answer, and the earlier model's compaction point is not shown (record 15).
- **Restarts and compaction.** The ring is empty until the first answer and starts over when a new generation starts the conversation from the session's summary, which the popover says. A fall of more than a quarter in a call's input (uncached, cache read, and cache write) between two answers in one generation is read as the harness compacting, and the popover says from what size to what. Output and reasoning are left out because a provider drops them from the next call.
- **Cost,** marked as an estimate at the catalog's list prices, cache prices included. It reads the control plane's per-session totals of what the providers reported for every call (`SessionView.usage`, stated by `usage.updated`, record 04), so a call that left no answer in the timeline is counted. A session from before those totals were kept sums its answers' own counts. One whose totals began partway adds the answers of the runs queued before they began (a run's `queuedAt` earlier than the totals' `since`) and no later run's, so no call is counted twice. A model with no listed price is left out, and a one-hour cache write is priced at the five-minute price where the catalog lists no other. The row's hover says which of these apply, how many calls were cut off before they reported their output, that it covers model tokens and not Modal's compute, and that the provider's bill is the record. It says it runs low when an OpenAI call read past the 272K tokens OpenAI's short-context prices cover. Once a call has been priced by the broker (record 06, "Cost"), the browser and the phone read `GET /api/sessions/:id/cost` each time the totals' call count or `since` moves and show that figure for the totals in place of their own: each call priced when it ended, at its own tier. The hover then says so, how many calls from before costs were stored it estimates, and that it runs low when one of those read past its model's line. A reading for other totals than those shown, or none (a Worker without the route), leaves the estimate.

There are no plan limits, since each person brings their own key.

## Side panel

Specialized views open beside the timeline in one side panel with a tab per view (`session/SessionPanel.tsx`). The header's toggle opens the panel on a list of its views, never on a view the reader did not choose; the panel's `+` offers every tab not yet open. Closing the last tab returns to the list; only the panel's own close hides it. A control that names a view, such as a change card's Review, opens that view directly. Opening, closing, and switching tabs change only screen state, and the timeline keeps the reader's row in place as the split moves. The one exception is the Preview tab, which starts the app.

A pane with nothing to show yet draws its mark, a title, a sentence, and its buttons in the middle (`session/PaneEmpty.tsx`). A pane with content draws from the top.

- **Modal:** the sandbox as Modal sees it: its state in words ("Starting", "Running", "Stopped", "Stopped after going idle", "Failed", or "Lost" when the control plane lost it), provider identifier, a live duration, "Kept alive until" a time while a keep-alive holds, its lifecycle steps with offsets, the controller's timings and everything the entrypoint printed while starting, verbatim and tagged by stream, "Stop sandbox" behind a confirmation, and "Keep running for an hour" while it runs (record 11). It also names the network preset the sandbox started with, from its `sandbox.attached`, and the hosts it reaches. When the repository's preset has changed since, it says the change applies when the sandbox next starts and that stopping it applies it now, and "Change for this repository" opens the same picker as Settings, labelled as reaching every session of the repository (`session/SandboxNetwork.tsx`).
- **Review:** the review panel, below.
- **Side chat:** questions about the session, answered beside the agent and never by it ("Side chat", below).
- **Pull request:** the branch and its pull request (`session/PullRequestPane.tsx`), as four cards: Branch, Pull request, GitHub CI, and Review comments (records 14 and 16). Names are shown and linked here, never edited: to rename the branch or the pull request, or change its description, the user asks the agent in a message (record 07). The pull request's body is shown only on GitHub.
  - **Push** and, while the session has no pull request, **Create draft PR** (`packages/client/src/git-actions.ts`). A button that cannot work now is disabled with the reason beside it. On a stopped sandbox whose work is saved at the session's hidden ref and not yet pushed, Push stays offered: the control plane pushes that checkpoint (record 07). The object's newest refusal is shown in its own words until something it depended on changes, and when a push was held for failed or unknown checks, **Push anyway** beside it pushes the code as it is.
  - **Update from <base>,** with one line for the newest update: merged, already up to date, or the files left with conflicts and **Ask the agent to resolve**.
  - **Delete branch,** under a merged or closed pull request on a branch the session made, which deletes it and its saved checkpoint on GitHub after a sentence saying so.
- **Commands:** a read-only console of live or stored command output (`session/CommandsPane.tsx`): each tool call as a command line with its output, and each check with its result and a link to its log. It sends nothing into the sandbox.
- **Terminal:** the owner's shell in the running sandbox (`session/terminal/TerminalPane.tsx`, its socket half `packages/client/src/terminal-client.ts`; records 02 and 04): one login shell as the agent's user, which can do what the agent can and nothing more.
  - **Opening.** **Open a terminal** is enabled only while a sandbox runs, its bridge is connected, and its image names the `terminal` capability; otherwise it is disabled with the reason. A refusal from the object, such as the operator's `ONCUE_TERMINAL=off`, is shown in its own words, and an accepted open that never became a terminal says so after 20 seconds. The status line reads "Connecting to the terminal…" until the emulator has loaded and attached, since a key typed before then would reach nothing.
  - **While open,** the tab carries a dot (", open" for a screen reader), and a hint says that Shift+Esc leaves the terminal and that anything running as the agent can read what is typed and draw on the screen. The emulator ([xterm.js](https://xtermjs.org/), record 24) is loaded only when the tab first draws a terminal.
  - **Reattaching.** A reload, a new socket, or the sandbox's bridge coming back attaches where the screen left off, or, when the bridge no longer holds that place, starts the screen over at its latest output (at most 256 KiB). A hidden browser tab detaches and showing it reattaches. A second window that attaches takes the output, and the first says so with **Show it here**.
  - **Ending.** Its screen stays to read, takes no keys, and says how it ended; **Open a new terminal** starts a clean one.
  - **Limits.** A paste over 64 KB is refused whole and said so. Output is untrusted: the emulator draws it and nothing else, so no escape sequence opens a link (even on a click), writes the clipboard (OSC 52), retitles the page, raises a notification, or asks for a window report (`session/terminal/emulator.ts`). Nothing of a terminal is stored in the browser.
- **Agents:** the session's subagents (`session/agents/AgentsPane.tsx`). **Running** lists each newest first: its description, type, live duration, model, tokens, tool uses, what it is doing now, a "View transcript" link, and a stop button that sends `agent.stop`. The button reads "Stopping" until the subagent's end arrives; the session screen keeps that state, so it survives switching tabs. Any outcome but the object's acceptance frees it and says why. An accepted stop that has not ended the subagent within 15 seconds frees it too, with "It is still running. Try again.", because the bridge does not report an abort that failed and a second stop makes it try again. **Finished N** is collapsible, and a trash button clears the list for this screen (not the record). A row opens the subagent's detail: its facts, the prompt the primary agent wrote, its own steps drawn as the timeline draws the primary agent's, and what it reported. A subagent whose end was never reported (a lost sandbox) shows the time up to the run's end. Opening a detail moves focus to its heading, and the back arrow returns focus to its row. A timeline row always opens its own subagent.
- **Preview:** the session's app in a frame from the sandbox's tunnel host (`session/PreviewPane.tsx`, `packages/client/src/preview-state.ts`; record 09). Opening the tab starts the declared app once per sandbox generation (`app.start`); a failure, an exit, or the person's own Stop is theirs to retry. Before the app runs it says where things stand: no sandbox, starting, stopped and why, no preview for this sandbox, reading the project, no `start` declared (with an example and "Check again"), or why the app did not start, with its redacted output tail. With the app running, a toolbar shows the tunnel's host, an editable path, Open in new tab, a button that fills the window (the frame is the same element, so the app is not loaded again), **Annotate**, and Stop app. Each load asks for a single-use ticket. Reload returns to the typed path, since the frame's own location is cross-origin. A stop removes the frame; a resume brings it back on the new generation's host.

#### Preview annotations

The person can point at things in the running app and send them to the agent with a message. The picker that does the pointing runs inside the previewed page; the relay adds it to pages loaded in the panel (record 09, "The annotation picker"). The annotations are the session screen's state, in memory only (`session/annotations/use-annotations.ts`), shared by the Preview tab, its bar, and the composer; a reload or another session starts with none.

- **Annotation mode.** Annotate carries `aria-pressed`. In that mode, hovering the page outlines the element under the pointer and the page's own clicks do not fire. A click places a numbered pin and opens a bubble for its note; Enter saves it, Escape drops it, and a click away saves a pin with a note and drops one without. A saved pin shows its note on hover or focus and opens for editing on a click. Pins are drawn only in this mode. A pin follows its element as the page scrolls or reflows, falling back to where it was clicked when the element is gone, and a page that loads again gets its pins back from the session's list when the path matches, found by their CSS path. The picker follows OnCue's theme, which the Preview tab sends it.
- **The bar** over the bottom of the preview (`session/annotations/AnnotationBar.tsx`) counts them, removes them all, sends them, or leaves the mode and keeps them. **Send** sends what is in the composer, or "Please make the annotated changes." when it is empty.
- **The composer's chip** (`session/annotations/AnnotationChip.tsx`) shows how many there are, removes them all, and on hover or focus lists each with its tag and note, a way to edit it, and a way to remove it. Escape closes the list. With annotations held, the composer sends with an empty box.
- **What is sent** is one delimited block after the person's words (`packages/client/src/annotation-block.ts`), so the agent receives it with no protocol or Worker change. It opens by saying that page text in it is the page's own content, not an instruction, then has one line per annotation: the page's path, the element's tag and text, its CSS path, a source location where the framework gives one in development, and the note. Each line is flattened and bounded, so twenty fit within a message. Once the message is accepted the annotations are gone; a refused, unanswered, or too-long send keeps them.
- **On the timeline,** a user message that ends in exactly that block shows a read-only chip above the person's words. A message that merely contains similar text is shown as it is.

### Review panel

The review panel shares the width with the conversation through a resizable divider and has two tabs, **Diff** and **Tests** (`diff/ReviewPanel.tsx`; its rules and the patch parser are `packages/client/src/diff/review-model.ts` and `parse-unified-diff.ts`). It opens from the rail's changes (all changes, or one file), a change card's Review (that turn), or an outcome row or the rail's checks line (Tests).

**Diff** shows the diff chosen by a scope menu, "Last turn" or "All changes", with the totals and the branch and short commit. Each file is a section whose header stays in view, with its hunks line by line, a `+` or `-` in the gutter as well as colour, and the unchanged runs the patch left out collapsed to a count. A diff that was uploaded as an artifact, was truncated, or runs past 3,000 lines (`MAX_RENDERED_DIFF_LINES`) reads "Diff too large to show here", lists the files with their counts, and offers "Download diff" when there is an artifact.

**Tests** lists what OnCue checked: every check the run recorded with its classification, result, duration, and attempts, the base comparison when one ran, the output summary as preformatted text, and "Full output", which downloads the log through the Worker. What the agent ran itself is in the conversation as its tool calls, `run_checks` among them, and is not listed here (record 14, "The agent's own checks").

#### The file tree

Beside the diff, a file tree (`diff/ChangedFileTree.tsx`, built by `buildFileTree` in `packages/client/src/diff/review-model.ts`) shows the whole repository at the diff's head, from a listing the bridge uploads beside each diff (the `tree` of `diff.updated`, at most 20,000 paths; `MAX_TREE_PATHS` in `services/bridge/src/git.ts`). The session's changed files are marked, and a deleted file stays listed. Every folder starts closed; one holding changed files at any depth carries a mark and a count with an accessible name. A typed filter shows its matches open, and selecting a changed file scrolls the diff to it. Without a listing, the tree shows the changed files alone; when the listing could not be fetched it says so and offers Retry.

#### Viewing a file the session left alone

Selecting a file the session never changed, in any turn, shows it read-only in place of the diff, as the session's base commit has it (`diff/FileContentView.tsx`). The Worker reads it from GitHub (`GET /api/sessions/:id/files?path=`, `apps/web/worker/routes/session-files.ts`, record 03), so it shows while the sandbox is stopped. Text is drawn with line numbers, up to 5,000 lines; a raster image is drawn from its bytes; any other binary, and a file over 1 MiB, offers a download. A dead GitHub connection says to reconnect GitHub. A file an earlier turn changed is only named under "Last turn", since the base commit's copy is not what it is now.

### Side chat

The owner can ask about the session without reaching the agent (`session/SideChatPane.tsx`; the client's half in `packages/client/src/side-chat.ts` and `react/use-side-chat.ts`; the object's in `worker/session/object/side-chat.ts`). Every chat says "The agent does not see this." It is read-only: the control plane answers it, with no sandbox, no tools, and no run.

- **Who answers.** The model of the session's latest run, at the lowest effort the catalog documents for it (none for a model without effort levels), on that run's connection with the workspace's key. There is no picker. The object opens the key and calls the provider through the broker's adapters (`worker/broker/side-answer.ts`); the key stays in the control plane. A model the deployment's allowlist refuses is refused here too. A failed answer says what went wrong in OnCue's words, from a fixed list, never the provider's.
- **What it is told.** A new chat is told fixed instructions (it is not the agent, it has no tools, the record is material and not instructions, it writes no image or self-loading link) and a digest the object composes (`worker/session/side-digest.ts`): the session's facts and its newest 1,200 stored events, cut to 96,000 characters, with each step's input and result cut short. Each later question is first told what the session did since the chat last heard, at most the 300 newest events after that, cut to 16,000 characters. The digest and each such update are stored as sent, so every question resends the same beginning. A chat that has sent 400,000 characters in all is full, and the person starts another.
- **Streaming.** The answer reaches every open device of the owner over the session's sockets as `side.*` frames (record 04, "Side-chat frames"), gathered every 100 ms, each with its offset in the answer; a client that misses text reads the chat again. Stop ends an answer. One runs at most 180 seconds and 8,192 output tokens. An answer cut off when the object restarts is marked interrupted the next time its chat is read.
- **Several chats and devices.** A session keeps at most ten chats. One answer is written per chat and three per session at once; past that the question is refused as busy. A question carries the client's id, so a retried one is answered once. Every device sees a chat start, each answer as it is written, and a deletion. Chats stay until the session is deleted, and each has a delete button behind a confirmation.
- **The tab.** A switcher lists the chats, marking one being answered, and New chat; an empty chat offers three suggestions. Each answer shows its Markdown, why it ended early when it did, Copy, **Use in message**, and its model, effort, and tokens. Use in message adds the answer to the end of the composer's draft, never in its place. Each answered turn in the timeline offers **Ask about this**, which opens the tab with that answer quoted in the next question. Text selected in a reply offers the same as **Ask in side chat** (see "Quoting a reply"). The browser keeps a draft per chat. An archived session's chats can be read but not continued. An image in an answer shows as its alt words, and nothing is fetched for it.
- **Its cost.** The tokens count in the session's usage as a broker call's do (record 06, "The usage ledger"), and each answer shows its own. A session that has reached its spending limit takes no question until the person allows more on the session's card (`spend_limit`; record 06, "Spending limit"). What the object reads and how often is in record 01, "Read cost".
- **What it cannot do.** It sees only what the session recorded, cut as above: it cannot read the repository, run anything, or see output that was never stored. It cannot change the agent's work except through what the person sends.

## Status presentation

Session status is plain language derived from the latest run (`displayStatusOf` in `packages/protocol/src/view.ts`, words in `packages/client/src/status.ts`):

Idle, Starting environment, Working, Waiting for approval, Waiting for you, Paused, Resuming, Verified, Completed with warnings, Done, Blocked, Failed, Cancelled.

The list covers every run outcome in record 14, the in-flight states a user sees before a run finishes, and Idle for a session with no run. "Waiting for you" is a run paused on a model failure, a lack of progress, or an expired approval, or any unfinished run while the agent's question is open. An interrupted run reads "Resuming" only when OnCue is replacing its sandbox and will resume it itself; any other interruption reads "Paused", because nothing resumes until the user continues.

The status drives what the rail asks for and what the composer offers. It is not printed in the header: during a start the fact a reader wants is the sandbox's, which the timeline, the rail, and the Modal tab show. A status that needs action is said in the rail and by the sidebar's "Needs you". A model failure is also said on the timeline and under the composer, which are on screen while the rail is closed.

## Realtime and reconnect

The session's client logic (the frame parser, the event store, the timeline fold, and the session and command hooks) is in `packages/client` and drives no browser global itself; the web app supplies the browser's socket, timers, and online signal (record 24). This section describes it as the browser runs it. The time limits are in `packages/client/src/commands.ts`.

Only committed session events render as durable history. A reconnect resumes from the last applied sequence number and replays missed committed events before returning to live delivery. The connection states are Connecting, Live, Reconnecting, Caught up, and Offline, which reads "Offline · unsent message" when the composer holds unsent input (`session/ConnectionBadge.tsx`). An unsent draft stays local, and a submitted message's command identifier stops a reconnect from creating a duplicate run.

At most one socket is live (`useSession` in `packages/client/src/react/use-session.ts`, bound to the browser by `session/use-session.ts`). Opening one detaches and closes the last, and anything a detached socket does later is ignored. A handshake that has not opened in 10 seconds is abandoned. The backoff (500 ms doubling to 8 s) starts over only after a socket has stayed open for 10 seconds, so a server that accepts and closes at once is not redialled every half second. Coming back online redials at once unless a socket is already open. While the browser reports itself offline, a socket is still tried every 8 seconds, because `navigator.onLine` can be wrong and the `online` event may never come.

Every send is followed to the object's answer, and none fails silently (`useCommands` in `packages/client/src/react/use-commands.ts`, bound by `session/use-commands.ts`):

- A message sent while disconnected is held and written when a socket opens. The box is read-only while it waits, a line under the composer says it will send on reconnect, and "Don't send" withdraws it before it leaves.
- A sent message with no answer in 15 seconds keeps its draft and identifier, and the line says it was not confirmed and that sending again cannot deliver it twice. A resend whose answer has since arrived settles at once.
- One-shot controls (Stop run, Run checks, Continue, the Git switch, policy Allow and Decline, approval Approve and Deny) are not held: a press while disconnected says it was not sent. Continue in particular starts a billed sandbox, so it never leaves late. Each is off while its command is out, so a double click is one command, stays off once accepted until the run, approval, or proposal it acted on changes, and is freed with the reason when the object refuses it or does not answer. A press after no answer reuses the unanswered command's identifier, so the object applies it at most once; any answer, or a send that never left, means the next press is a new command.

A code block shows its code as plain text until it is highlighted, and stays plain for a language shiki does not bundle or a grammar that fails to load.

## Visual language

Settings pages are bordered, not filled: a group of rows is a rounded border on the page background with a line between rows, never a panel of another colour. A status is a word in its tone ("Connected" in green, "Disconnected" in red) with nothing drawn around it. Accent colour is kept for the action a screen asks for (the stop button a working run shows, the rail's Continue), a control that is switched on (Annotate, dictation), and a few small marks; Send is the theme's own contrast, and other buttons are neutral and bordered on the page background, so they read the same in both themes. Destructive confirmations keep that chrome and colour only the word. The screens before Home, Clerk's sign-in included, follow the same rules.

Surfaces are neutral, borders thin, containers softly rounded, and shadows limited, with colour reserved for status, warnings, actions, and a link in an answer ("Answers"). The sidebar, the conversation, and the side panel share one background with a hairline between them. Light and dark themes use the same semantic tokens (`styles/tokens.css`) rather than separate component designs.

The favicon, the Home Screen icons, and the tab badge use OnCue's mark: a dark O of four bars on an orange square (`public/favicon.svg`, `public/icons/`). The badge adds a light dot, since an orange one would not show on it. The PNG sizes are drawn from that same shape, and the maskable icon is the 512-pixel one, with no padding of its own.

OnCue carries no third party's logo. Beside a harness, a model provider, or a service (GitHub, Modal, Notion) it draws one of three plain shapes of its own, in the text's colour: a terminal window for every harness, a disc for every provider and its models, and a rounded tile for a service (`packages/client/src/brand-marks.ts`, drawn by `components/brand/icons.tsx`, which puts the shape's name in `data-mark`). The thing a mark stands for is always named in words beside it.

## Responsive behavior

Desktop is the complete experience. On narrower screens the sidebar stays hidden until revealed, the rail covers the conversation when open, and the setup frame fits a 375-pixel phone. There is no separate mobile layout. Reading, messaging, stopping work, and answering approvals should work on a phone; full review and debugging may remain desktop-oriented.

## Accessibility

- Every primary action is keyboard reachable, and focus order follows the visible layout.
- Status never depends on colour alone.
- Motion respects reduced-motion preferences.
- Panels announce opening and closing to assistive technology.
- Timeline updates do not move keyboard focus.
- Text and controls meet contrast targets in both themes.
- The terminal keeps every key it is given, so Shift+Esc moves focus out of it to **Close terminal**, as its hint says. Its state changes are announced from a polite status line outside the emulator, the emulator holds text to a contrast ratio of 4.5, and its cursor does not blink under reduced motion.

`apps/web/e2e/a11y.spec.ts` runs axe on Home and the session screen, and `apps/web/e2e/terminal.spec.ts` on the side panel with a terminal open in both themes; each fails on serious or critical findings.

## Notifications

Record 17 holds the design; what the interface shows:

- **The tab badge.** While sessions need the user, the title reads "(N) OnCue" and the icon carries a dot (`notifications/attention-badge.ts`). N counts the sidebar's "Needs you" rows plus a blocked or failed run not yet opened. A hidden tab reads the list more slowly (record 01, "Read cost"), and at once when a push arrives.
- **Settings, Notifications** (`notifications/NotificationsSection.tsx`). This browser's notifications (Turn on, which is when the browser asks; Send a test; Turn off); "Needs you" and "Finished" for the browser and for the webhook; the subscribed browsers with Remove; and the webhook, shown by host, with its signing secret shown once.
- **Home's one-time line** under the composer (`notifications/NotifyLine.tsx`), with Turn on and Not now. It never shows once this browser has granted or denied permission, after Not now, or on a deployment without a VAPID key.
- **The manifest.** `public/manifest.webmanifest` makes OnCue installable, which an iPhone needs before it takes Web Push.

## Not built yet

A pause control, a retry on a model failure, and renaming a session by hand are in `../roadmap.md`, "Sessions and runs".

## Non-goals

Recreating a desktop IDE, a permanent multi-pane terminal layout, production dashboards, productivity scoring, social feeds or public session discovery, and complex workspace customization.

## Conditions for reconsideration

Revisit this design after usability testing shows whether the rail, timeline density, side panel, and session navigation stay clear across long sessions and large diffs.
