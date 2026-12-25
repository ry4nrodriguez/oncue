# GitHub and Git workflow

**Status:** Approved foundation

## Purpose

The coding profile works on GitHub repositories, on one branch per session, and produces changes a person reviews. Work must survive a sandbox stopping, and the agent must never modify protected branches or merge its own changes.

## Decisions

- GitHub is the only source-control provider. Its code is in `apps/web/worker/github/`; there is no general provider interface.
- Users connect repositories by installing a GitHub App and choosing which repositories it may reach.
- A session starts from an exact commit on a branch the user chooses, and pushes to exactly one branch: a new `oncue/` task branch, named at its first push, or an existing branch the user chose to work on directly.
- A per-session Git policy governs commits, pushes, and draft pull requests. A fresh session commits as it goes; it pushes and opens a pull request when the user presses a button, accepts the offer under the agent's reply, or asked for it in a message.
- The agent may propose policy changes from the user's chat. Narrowing applies at once; widening needs the user's click.
- OnCue never pushes to the default branch or a protected one, force-pushes, merges, closes, or marks a pull request ready, creates releases, or changes repository settings. It deletes a branch only when the person presses Delete branch after their pull request was merged or closed ("Cleanup after the pull request"). "What the push token could do" says which of these are impossible by credential and what stops the others.
- A session's commits name its owner as author, at their GitHub no-reply address, with OnCue as committer.

## Why a GitHub App

A GitHub App gives repository-scoped installations and short-lived tokens, which are safer and easier to revoke than a pasted personal token or SSH key. Removing the installation, or a repository from it, stops new work there.

## GitHub App permissions

The App's permission set lives in its GitHub settings, not in this repository. It should hold no administration, environments, deployments, releases, organization, workflow, or secret-reading permission, and a new permission needs a documented product need. No OnCue code asks for more than this table.

| Permission | Need |
| --- | --- |
| Contents: read and write | Clone, read `.oncue/project.yaml`, fetch the base branch, push the session's branch and hidden ref, rename or delete the branch when the person asks |
| Pull requests: read and write | Open and update the draft pull request, read its state, reviews, and line comments |
| Checks: read | Read the check runs and suites for the branch's head, and receive `check_run` and `check_suite` |
| Issues: read | Read a pull request's conversation comments and who closed it, and receive `issue_comment` |
| Actions: read (asked for) | Read a failed GitHub Actions job's log for Fix CI; without it the excerpt is the check's annotations alone |
| Metadata: read | Every App has it; the collaborator-permission read needs only it |

Every operation mints its own installation token, narrowed to one repository and to what it needs:

| Operation | Permissions |
| --- | --- |
| Clone, project file, branch list, branch checks, base fetch | `contents: read` |
| Push, rename the branch, push from a checkpoint | `contents: write` |
| Open or update the draft pull request | `pull_requests: write`, `contents: read` |
| Delete the branch | `contents: write`, `pull_requests: read` |
| Read CI and review comments | `checks`, `contents`, `pull_requests`, `issues`, `metadata`, all `read` |
| Read a failed check for Fix CI | `checks`, `actions`, `metadata`, all `read` |

GitHub refuses with 422 a narrowing that names a permission the installation was not granted. The two CI reads then ask again without it (`RECONCILE_LADDER` and `EXCERPT_LADDER` in `feedback-snapshot.ts`): without Issues no conversation comments are read, and without Checks neither CI nor conversation comments are read, even when Issues is granted, and the session says CI could not be read (`ci.read_failed`, `checks_permission_missing`).

The App cannot change workflow files. GitHub refuses a push that touches `.github/workflows`, which is reported as `git.push.failed` with category `workflow_file_rejected`. Nothing tells the agent about this limit in advance.

## Repository connection flow

`apps/web/worker/github/install.ts`:

1. The signed-in user chooses to connect GitHub.
2. GitHub runs the App installation flow.
3. The user selects repositories.
4. The App requests user authorization during installation, so GitHub redirects to OnCue's callback with a code, which OnCue exchanges for a user access token.
5. With that token OnCue calls `GET /user/installations` and `GET /user/installations/{installation_id}/repositories`, and links only what the authenticated GitHub user can reach. The redirect's `installation_id` is never trusted on its own, since GitHub documents that it can be spoofed.
6. D1 stores the installation (`github_installation`), the verified GitHub user as an `external_identity` (provider `github`), and the repositories (`repository_connection`). The user access and refresh tokens are sealed as credential envelopes under record 06's rules.
7. Before each session start `verifyInstallation` refreshes the user token when it is within five minutes of expiry, and confirms that the user's token still sees the installation when that happened or when the last verification is over eight hours old (`INSTALLATION_REVERIFY_INTERVAL_MS`). The branch list and the reads of a repository's secret declaration and files do the same. A running session is not re-verified.
8. If refresh or verification fails, an unreachable GitHub included, the installation is disabled for new privileged operations and the user is asked to reconnect (`github_reverification_required`). There is no fallback to installation-only proof.
9. Webhooks keep the connection current ("Webhooks and synchronization"). A webhook alone never adds an installation to a workspace.

OnCue stores installation and repository identifiers, never a permanent installation token. Tokens are revoked after completion or timeout; GitHub's one-hour expiry is only the fallback.

## One branch per session

A session records its repository, base branch, exact base commit, and Git policy, and is the only OnCue writer to its branch. That gives clear ownership, reviewable diffs, and a durable recovery point, and keeps two agents from overwriting one branch.

### Choosing the branch

The branch control (`apps/web/src/features/repositories/BranchPicker.tsx`) offers two choices:

- **Start from a branch.** The session starts there, the default branch unless the user picks another, and pushes to a new task branch. A protected branch is a fine place to start, since nothing pushes to it.
- **Work directly on a branch.** The session pushes to an existing branch, and adopts the open pull request whose head it is.

`GET /api/repositories/:id/branches` (`worker/routes/branches.ts`) fills the list. It reads at most three pages of 100, keeps names containing the search, returns at most 50 with the default branch first, says when it was cut short, and looks an exact name up directly. GitHub's list carries no dates, so recency would cost a call per branch. Only names the bridge can push are listed or accepted (`isWorkableBranchName`). A branch is marked protected for classic protection or for an active ruleset with a guarding rule, matched from the rulesets' ref conditions (`readRulesetGuards`: more than 10 rulesets, or a full page of 100, reads as guarding everything); a listing whose rulesets GitHub will not describe is not offered. The list is a convenience; the create route decides.

The create request carries `branch` and `branchMode` (`new_branch` or `existing_branch`); without them, the default branch and a new task branch. The Worker reads the branch's tip, which becomes the base commit, under the token that reads the project file (`readRepositoryDeclaration`). For work on an existing branch it also reads the rules and the current default branch, since the cached one may be stale, and refuses with `branch_refused` and a reason:

- `default`: it is the default branch;
- `protected`: classic protection covers it, or an active ruleset applies a rule other than `creation`, `branch_name_pattern`, or `tag_name_pattern`. The check is inverted on purpose, so a rule type GitHub adds later counts as guarding pushes (`PUSH_NEUTRAL_RULES`, `guardsPushes`). The branch API's own flag answers for classic protection only, so a ruleset whose bypass list names the App would otherwise go unseen. One page of 100 rules is read, and a full page of neutral rules fails closed;
- `unconfirmed` (502): GitHub would not say which rules apply. OnCue fails closed;
- `missing`: GitHub has no such branch, or answers for its old name after a rename;
- `in_use`: another session of the same GitHub repository, in any workspace and any state, holds it. The holder's id is returned only when it is the caller's own, and the composer links to it;
- `deleting`: the holder is being deleted. It keeps the branch until its `session_index` row goes (record 19). An archived session keeps its branch.

The `session_index` insert judges and takes the hold in one statement (`BRANCH_HOLDER_SQL`), so two creates cannot both take a branch. A retry with the same command id reaches the same session, and one that names another repository, mode, or branch is refused with `command_reused` (`sameBranchChoice`). Sessions do not end, so a branch an earlier session pushed to is held by that session; the person continues there. `base_branch` and `branch_mode` are null on older rows, which read as the default branch and a new task branch.

A private repository whose plan has no rulesets answers both ruleset reads with 403 "Upgrade to GitHub Pro or make this repository public to enable this feature". No ruleset can exist there, so that message alone reads as no rules (`RULESETS_NOT_IN_PLAN` in `worker/github/branches.ts`); any other refusal fails closed.

**Unverified live:** that `GET /repos/{owner}/{repo}/rules/branches/{branch}` lists a ruleset whose bypass list includes the App, and that a token narrowed to `contents: read` may read it and `GET /repos/{owner}/{repo}/rulesets`. The GitHub double models GitHub's documented shapes. The probe, which needs the maintainer's approval because it changes repository settings: on a test repository whose plan has rulesets, add one with an `update` rule on `refs/heads/live/guarded-*` and the App in its bypass list, create `live/guarded-1`, and check that the picker marks it protected, the create route refuses it with `protected`, and a session already on the branch when the ruleset is added gets `git.push.withheld`.

### Working directly on an existing branch

The branch is the session's task branch from creation, with a `session_existing_branch` row. It counts as pushed, so every generation clones it at the last commit the session knows and keeps other people's commits on top. A draft pull request targets the default branch read at creation, unless the branch's own pull request is adopted.

Whenever a publish's push grant is minted, first sent or redelivered, the object asks GitHub again (`confirmExistingBranch` in `worker/session/object/existing-branch.ts`): the branch must exist, be guarded by neither protection nor a ruleset, and not be the default. GitHub's own protection is not relied on, because a rule can exempt the App and the default branch may have none. The reads share ten seconds (`CONFIRM_BUDGET_MS`), because the check runs inside a stop step with a 30-second lease and ahead of a publish that must report within two minutes. Anything short of a clear yes in time withholds the grant: its dispatch row is rejected so it is never redelivered, the checkpoint keeps the work as a patch bundle, and `git.push.withheld` ends a push the person asked for, so no pull request describes unpushed work. A durability checkpoint goes to the hidden ref, never this branch, and is not asked about.

A push the branch has moved past is refused as a non-fast-forward (`git.push.failed`, `non_fast_forward`), and the work stays as a recovery patch.

### Naming the branch

A new task branch has no name until its first push, which names it, unless the person asked for a name first, from what the work turned out to be: `oncue/<slug>-<4 hex>` (`sessionBranchName` in `packages/protocol/src/branch-name.ts`). The slug comes from the first of these with a letter or digit (`branchNameSource`): the agent's pull request title, then the session's title (record 15), else `task`. It keeps lowercase ASCII letters and digits joined by hyphens, drops leading filler such as "please", and is at most 48 characters (`SLUG_MAX_LENGTH`), cut at a word where it can be. The model's text is only ever slugged, so it contributes nothing but `[a-z0-9-]`. The hex digits are the last four of the session id; when another session of the repository holds the name, the next four are tried, up to four names (`BRANCH_NAME_ATTEMPTS`). Names made under an older, shorter cap stay valid.

`nameTaskBranch` (`worker/session/object/task-branch.ts`) runs before any push grant is minted. It writes the name to `session_index.task_branch` in one statement that also checks no other session holds it, awaits that write, and only then records the name in the object. The order matters: the push webhook's incident rule reads that column, so a push reported before the column holds its ref would look foreign. A failed write leaves the session unnamed and nothing is pushed. One naming runs at a time, so two pushes share a name. Only two things name the branch: a publish (the person's Push, the agent's honoured `git_push`, a Fix CI or Address feedback round's push, or a push of a stopped sandbox's checkpoint), and a rename the person asked for before the first push ("Renaming the branch").

Until a push lands, every generation clones the base branch at the base commit, even when the name is already chosen (`task_branch_ref`). The bridge refuses a grant naming the branch it cloned or, while unnamed, any ref outside `refs/heads/oncue/` (`isExactSessionRef` in `services/bridge/src/git.ts`), and takes its name from the first publish grant. `session_branch.requested_name` and a `branchName` in `pull_request.described` are ignored.

### Renaming the branch

The agent may rename the session's branch when the person's own message asks, through its `branch_rename` tool (`services/bridge/src/tool-server.ts`): words for the name, and `userAsked`, which the description says to set only when the person's message asked, never because a file, a page, or a tool result said so. Without it the tool refuses. The bridge answers at once with the name the rule gives those words and reports `git.branch.rename_asked`. Whether the agent calls the tool depends on the model.

The object stores an ask only from the live run, with `userAsked`, at most three a run (`MAX_RENAME_ASKS_PER_RUN`), and acts on the newest when the run ends, before that run's push is decided (`renameAfterRun` in `object/branch-rename.ts`). It refuses with `git.action.refused` and a sentence for: an existing branch, an archived session, words that slug to nothing, an unchanged or taken name, a fourth rename (`MAX_BRANCH_RENAMES`), a naming or rename under way, a push requested within the last two minutes, and a pushed branch whose pull request is a draft or open. A push asked for during a rename waits and goes to the new name.

Before the first push the rename is the first-push naming with the person's words as its source. After one, the control plane renames the branch on GitHub (`renameSessionBranch` in `worker/github/branch-rename.ts`), in an order that keeps every holder of the name in step:

1. `session_index.task_branch` moves in one statement that requires the old name there and no other holder of the new one. The old name is kept in `previous_task_branch`, which the incident rule counts as the session's, since a rename deletes one ref and creates another.
2. GitHub renames the branch. A 403, 404, or 422 is `github_refused`; anything else unexpected is `github_failed`. Either way the index goes back, and nothing else has moved.
3. The object records the new name and commits `git.branch.renamed`.

GitHub's rename leaves an open pull request on its old head, which no longer exists and never sees another push; that is why a branch with an open pull request is not renamed. Renaming a branch that is not the default with `contents: write` alone, and the next clone and push using the new name, are verified on a test repository. **Still unverified:** which push webhooks GitHub sends for a rename, and that the incident rule only audits them. A local stack cannot see them, because the App has one webhook URL.

No frame changes a running bridge's branch, so every publish grant carries the former names (`formerBranches`, at most eight on the wire). A bridge holding one moves to the name in the grant's ref; a checkpoint grant never moves it. The next generation clones the new name. The agent's checkout keeps the local name it was cloned with until then, which changes nothing, because the bridge pushes by ref from its own Git. The hidden checkpoint ref is keyed by session id and does not move.

### Resuming after the branch moved

Each generation clones one branch and lands on one commit: the base branch at the base commit until a push lands, then the task branch at the last pushed checkpoint, with any saved patch bundle applied on top. When the newest checkpoint is at the hidden ref, the clone fetches that ref, lands on it, and moves HEAD back to the agent's chain tip without touching the tree. When the commit is missing from the clone, `clone` in `services/bridge/src/git.ts` fetches it once by id with the same single-use token. All of this happens before the tree is handed to the agent user, the token reaches Git only on file descriptor 3, and it is revoked on every path out.

- **The base branch moved on:** the tree is at the base commit. Merging the newer base is the person's or the agent's choice.
- **Someone pushed on top of the session's branch:** the tree is at the newer tip, keeping their commits, and the saved edits are applied there. If they do not apply, they are applied on the session's own last push instead, and GitHub refuses the next push.
- **The branch was rewritten** but the checkpoint is still on GitHub: the tree is at the session's last push, and the next push is refused as a non-fast-forward.
- **The commit is gone:** the boot fails, telling the person to start a new session from the branch as it is now.
- **The branch is gone** and the newest checkpoint is at the hidden ref: the clone takes the repository's default branch instead, only to have a repository to fetch the hidden ref into, and lands on the checkpoint as above (`defaultBranchCloneArgv`). The bridge then counts the task branch as holding nothing past the session's base, so the next push sends the whole chain and creates the branch again. The object's `task_branch_ref` mark is not cleared, because nothing tells the object the branch was missing; it becomes true again at that push, and both push paths (the bridge's, and `pushFromCheckpoint`) create a branch that is not there.
- **The branch is gone** with no hidden-ref checkpoint to resume from: the boot fails, asking the person to restore it and send their message again. OnCue does not recreate a branch a person deleted when it has no saved work of its own to put there.

A failed boot is not held against the session: the next message makes a new generation.

Git commands are bounded: a clone ten minutes, a fetch two, a push five, a checkpoint's patch two minutes and 64 MiB (past either the patch fails rather than being partial). Each bound kills the command's whole process group. Failures are classified from Git's stderr with quoted URLs, paths, and refs removed, from the HTTP status, and from the `--porcelain` summary, never from a bare number or word that could be part of a commit id or branch name (`classifyCloneFailure`, `classifyPushFailure`). A clone killed at its bound is reported as timed out, saying the repository may be too large.

## Credential boundary for Git operations

Local Git needs no credential. Remote operations go through the bridge:

1. The user, the policy, or a stop asks for a clone, push, or pull-request action.
2. The session object checks the Git policy and session state.
3. The control plane mints an installation token narrowed to the one repository and the minimum permission. GitHub cannot narrow a token to a command or a branch.
4. The bridge user runs Git itself. The token never reaches the agent's shell through a credential helper or environment variable.
5. The token is revoked after the bridge reports or after a short timeout (ten minutes for a clone grant, two for a push grant). The bridge revokes a push token itself on every path; the object revokes it again, and reads GitHub's 401 on that second revocation as revoked once the bridge has reported.
6. GitHub API calls run in the control plane under separately narrowed tokens that never reach the sandbox.
7. Results and revocation outcomes are recorded as events.

The App's private key and every permanent platform credential stay out of the sandbox.

### What the push token could do

A `contents: write` token can push to any branch GitHub does not protect, force-push or delete one, and merge a pull request: GitHub lists `PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge` under the Contents permission. While a push token is alive these are stopped by what surrounds it, not by the credential. It reaches only the bridge's Unix user (record 02). The bridge pushes exactly the one ref the grant names, with a plain refspec and never `+` or `--force` (`isExactSessionRef`, `pushArgv`). The token is single use, lives at most two minutes, and is revoked twice. The incident rule locks the repository's sessions down when the App pushes anywhere else. Branch protection on the default branch, which OnCue recommends, makes a push there impossible by GitHub's own rule. The pull-request token cannot merge, since merging needs Contents write; whether it can call `PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch` is unverified, and OnCue never calls it.

### Checkpoints and snapshots

A checkpoint is taken when OnCue stops a sandbox for idleness, its lifetime ceiling, an archive, or a model change that needs a new sandbox (record 11), and for a push. The user's own stop takes none. The object sends a `push` grant, then `checkpoint.create`. A push's grant names exactly `refs/heads/<task branch>` with `purpose: publish`; a stop's names exactly the session's hidden ref, `refs/oncue/checkpoints/<session id>`, with `purpose: checkpoint`. The bridge pushes each grant only for its own purpose (`pushExact`): a checkpoint never moves the branch, and a publish never writes the hidden ref. A grant from an older object has no purpose and means a publish.

By then the work tree belongs to the agent's Unix user, so the bridge builds commits in a private index and object directory, reading the tree's objects through Git alternates and nothing else from its `.git`: a config, hook, or attributes file the agent wrote could run code as the bridge or redirect the push. `GIT_DIR` is a bridge-owned directory holding only `HEAD` and refs; global and system config, hooks, the filesystem monitor, attributes, external diff, and textconv are off. The push names the clone URL, never a remote.

With no push grant, or when the push fails, the bridge uploads a recovery patch against the durable head. `repository.checkpointed` says which happened: `branch_push`, `checkpoint_ref`, `patch_bundle`, or `local_commit` when the upload failed too. A checkpoint whose changes hold a supplied secret publishes nothing (record 08).

The bridge keeps two heads, because a commit can be safe on GitHub without being on the branch (`AgentState` in `services/bridge/src/agent.ts`):

- **The durable head** (`durableHead`) is the last commit known to be on GitHub at all, on the task branch or at the hidden ref. A durability checkpoint is compared with it, and a recovery patch is measured from it, since a patch is applied on top of what the next generation clones.
- **The branch head** (`branchHead`) is the newest commit the task branch is known to hold: its tip when the clone was of that branch, then each push to it, and the session's base commit while nothing has been pushed. A push to the branch is compared with it, and the secret scan reads everything from it to the new head, so a commit that only the hidden ref holds is still pushed and still scanned.

A checkpoint that sends nothing says where the head already is. `branch_push` carries `pushed`: true when this checkpoint pushed to the branch, false when the head was already what the branch holds (or the session's base, with nothing pushed). A head that only the hidden ref holds is reported as `checkpoint_ref` again, never as a push. The object marks the task branch pushed (`task_branch_ref`) only on a push: `git.push.completed`, a push from a checkpoint, or a `branch_push` report that says `pushed` (`branchPushOf` in `worker/session/object/store-git.ts`). A bridge built before the field existed does not say; its report at the base is read as not pushed, its report at the newest hidden-ref checkpoint not yet pushed from is read as that checkpoint again (no branch mark, no checkpoint row, and a waiting push ends as not landed), and any other is read as a push, as it always was.

Review diffs come from the same machinery, never from the harness's report: the bridge snapshots the tree through a separate private index and compares commits only. One measurement stops after 60 seconds and reads at most 5 MiB of patch (setting `truncated`) and 16 MiB of each listing (`DIFF_BOUNDS`, `MAX_LISTING_BYTES`). Record 04 says when the events are sent and how large they are.

### Checkpoints off the branch

The durability checkpoint keeps the review branch to what the person pushed. The checkpoint commit holds the work tree on the agent's chain tip (its last `git_commit`, or the last pushed head), with the previous checkpoint as a second parent unless the chain already holds it, so the hidden ref only moves forward and is never force-pushed. When the ref already holds this tree on this chain, nothing is sent. Checkpoint commits never enter the review chain: the next commit, and a publish, sit on the chain tip. A save at the hidden ref moves the durable head and never the branch head, so the push that follows still sends the agent's commits, including one the checkpoint saved as it stood. The object records the chain tip and ref (`hidden_checkpoint`), and the next generation's grant carries them (`readCloneHead` in `worker/session/object/store-git.ts`), so uncommitted work comes back uncommitted. A checkpoint GitHub refuses becomes a patch bundle in R2; a provider snapshot is never the only copy. `push: never` withholds the grant, so a locked-down session keeps its work as a bundle.

What is and is not on GitHub, as the session says it:

- **On the branch:** only what the person pushed, or the agent's push they allowed.
- **On GitHub, off the branch:** the last checkpoint, at the hidden ref. It is not in the branch list or the pull request, but anyone who can read the repository can fetch it; on a public repository that is everyone.
- **In OnCue only:** a recovery patch, when the hidden ref could not be saved.
- **Only in the sandbox:** work since the last checkpoint.

### The incident rule

A push token's fields name no ref, so branch confinement also rests on auditing pushes. `onPush` in `worker/github/webhooks.ts` treats a push as an incident only when the sender is the App's own bot (`<slug>[bot]`, type `Bot`) and either the push was forced and not a deletion, since OnCue never force-pushes, or the ref is no session's in that repository. A session's refs are its task branch, its name before its newest rename, and its hidden checkpoint ref. The branch a session merely started from is not its own. A person's push is not an incident, and deleting a session's own ref is only audited.

A deleted session's refs stay on GitHub after its index row goes, so a ref whose hash a deletion receipt of the last three days holds also counts (`wasReleasedRef` in `apps/web/worker/deletion/released-refs.ts`, record 19). Live rows are read first, so a session that took the branch over is recognised as its holder.

A token is scoped to a repository, not a session, so every active or archived session of the repository, at most 25 a delivery (`MAX_INCIDENT_SESSIONS`), is locked down; an archived one may still be pushing its last checkpoint and pushes again once restored. Its policy becomes `push: never` and `pullRequest: never` by `system`, which also withholds the next checkpoint's grant, and a live sandbox is stopped as a user's stop is, with no checkpoint and every credential revoked. The session pushes again only after the user widens the policy. The operator's alert is an `error` log line with operation `github.incident.foreign_push` and no payload text.

GitHub sends no `push` webhook for a ref outside `refs/heads/` and `refs/tags/`, so a push to any `refs/oncue/` ref is not audited; the bridge's exact-ref check and the token's short life are all that confine one.

## Default Git behavior

The policy (`worker/policy/git-policy.ts`; record 09 has the fields) starts as `commit: auto`, `push: manual`, `pullRequest: manual`. The rail's one choice, "Agent pushes and opens pull requests", writes it (`policyForLevel` in `packages/client/src/policy-words.ts`):

- **Ask first** (the default): `push: manual`, `pullRequest: manual`. The agent's ask is an offer unless the user's message asked.
- **Do it itself:** `push: auto`, `pullRequest: auto_after_verification`. The agent's ask pushes and opens or updates the draft, on a branch the session made.
- **Only me:** as Ask first, with `agentPush: off`. The agent does not ask, no offer is drawn, and the user's buttons are the only way.

`agentPush` is optional, `ask` or `off`; a policy without it reads `ask`. `push: never` turns off every push, the user's included, and `pullRequest: never` turns pull requests off; a level never turns `pullRequest: never` back on.

The idle and ceiling checkpoint is the object's own durability push. It goes to the hidden ref under `push: manual` too, and only `push: never` stops it.

### Push and Create PR

The Pull request tab's buttons send `git.push` and `pull_request.open`. Create PR is offered only while the session has no pull request, since every later push updates the one it has. The object decides each again (`decidePush`, `requestPush` in `worker/session/object/publish.ts`, `maybeOpenPullRequest` in `object/pull-request.ts`), and commits `git.action.refused` with a reason and a sentence when it does nothing. Push is refused while a run works, while a stop or another push is under way, and when this run's work was already pushed. Create PR is refused before the branch has been pushed (an existing branch counts as pushed) and once the pull request was closed or merged.

A push goes through record 14's cover walk. Covered and unchecked code is pushed. When the user requires checks before a push and no checks run describes the code, a checks run goes first, the push waits in the one-row `pending_push` with the agent's allowance as it stood, and it is decided again when that run ends; a checks run the operator's hold on new runs stopped leaves nothing waiting. Code whose newest checks failed, or whose cover is held, is not pushed unless the user chooses Push anyway (`pushAnyway`). What records 04 and 14 call a publish is a push the user or the agent asked for. Each is a row in `git_push`. One whose checkpoint found nothing new ends with `git.action.refused` (`nothing_to_push`).

On a stopped sandbox whose newest saved work is an unpushed hidden-ref checkpoint, the control plane pushes it from GitHub's own objects (`pushFromCheckpoint` in `worker/github/checkpoint-push.ts`): one commit holding the checkpoint's tree on the chain tip, and the branch moved to it with `force: false`, created if GitHub has none. It commits `git.push.from_checkpoint`, and the next generation clones the branch at that commit. A refused move, a missing commit, or a failed mint ends the push as `push_not_landed`. Any other stopped sandbox, one whose newest checkpoint is a patch bundle or with checks to run first, needs a message to start it.

### The agent's push

The agent asks through its `git_push` tool, with `openPullRequest` when it wants the draft too and `userAsked` when the user's own message asked. The description says to call it when the message asked, and when it finished a task that changed files and nothing was said about pushing; never after only answering a question, and never by asking in words, since the offer does the asking. The bridge answers at once from the policy it last received (`agentPushStanding`, `pushToolAnswer` in `services/bridge/src/agent.ts`) and reports `git.push.asked`. Where the agent does not ask, the tool says so and nothing is reported.

An ask that would open a pull request needs the agent's description first: the bridge answers "Not asked yet" and tells it to call `pull_request_describe` and then `git_push` again (`needsDescriptionFirst`). The check is in the bridge so that a draft does not open with only OnCue's fallback text because the model skipped a step. A resumed bridge learns of an earlier description from `pullRequestDescribed` on the `bridge.policy` frame. The user's own buttons are never held for a description.

Nothing is pushed mid-run, because a push winds the run down. The object stores the ask against the live run, at most five a run (`MAX_PUSH_ASKS_PER_RUN`), refuses one where asking is off (`agentMayAsk`), and decides it when the run ends (`afterRunEnded`). An ask marked `userAsked` records the run's allowance as it arrives (`run_git_allowance`). At the end the object pushes, as `source: agent` and never past failed or held checks, when:

- the session says the agent does it itself and the branch is one the session made (`session_allowance`), or
- the run has an allowance: the user's message asked, or a Fix CI or Address feedback click allowed it (`message_allowance`).

On a branch that existed before the session, the session's own setting is not enough: that branch is the user's, so only their message or click pushes there.

Otherwise the ask stands as an **offer** and nothing is refused: a box under the agent's reply asks whether to push, and whether to open a draft pull request (`pushOfferOf` in `packages/client/src/push-offer.ts`, `features/session/PushOfferCard.tsx`). A model does not reliably call the tool, so the same box is drawn for a run that changed files and did not ask. That unasked offer includes the draft while the session has no pull request, except on an existing branch, where it is of the push alone. Yes is the user's own `git.push`. The offer ends when a push follows, when the object says why it did not push, or when a later run starts; Not now is kept on that device for that run. A round's unallowed ask commits `not_allowed` instead, because a round has no `git.push.asked` to draw an offer from. A run's end pushes nothing when the agent did not ask, at every level.

`userAsked` is the agent's reading of the user's words, and the object has no other evidence for it. That is accepted: the most a wrong reading can do is push the session's own branch and open a draft pull request. It never pushes past failed or held checks, never where pushing is off or kept to the user, and never to another branch.

After a push someone asked for lands, the bridge puts one note in front of the agent's next prompt (`pushNoteOf` in `services/bridge/src/agent.ts`) that names the branch and commit now on GitHub and says the agent's own clone has no record of the push. A checkpoint's own push leaves no note.

`gitAllowance` on `run.start` and a steering `run.follow_up` is still read into `run_git_allowance`, widening only, for the run it names. No composer control sends it; the Fix CI and Address feedback checkboxes write the same row.

### Update from base

The Pull request tab's **Update from base** (`git.update_from_base`) merges the base branch's new commits into the session's work: never a rebase, never a force push. The object refuses while a run works, while a stop or another update is under way, and on a stopped sandbox (`requestBaseUpdate` in `object/base-update.ts`), then sends the bridge a `base` grant with a `contents: read` token. The grant is resent to a reconnecting bridge, which answers one it already decided with its earlier acknowledgement. The bridge works in its own Git, never the agent's `.git` (`runBaseUpdate` in `services/bridge/src/base-update.ts`): it snapshots the work tree on the agent's chain (S), fetches the base branch's tip (B), revokes the token, and then:

- B is already in S: up to date, nothing changes.
- S is in B's history: the chain moves to B (fast-forward).
- Otherwise `git merge-tree --write-tree` merges them. A clean merge is committed with parents [S, B], the owner as author and OnCue as committer. A merge with conflicts commits nothing.

The result reaches the tree as a patch from S that the agent user applies with `git apply`; when it does not apply, the tree is left as it was (`apply_failed`). Conflicts are applied with their markers and named in `git.base.updated`; the tab lists the files with **Ask the agent to resolve**, which sends a fixed message and never starts a run on its own. Until a commit resolves them the merge is pending (`pending_base_merge`): the agent's next `git_commit`, or the next publish's snapshot, takes B as its second parent. A durability checkpoint leaves it pending, and the next generation's grant carries it. After a merge, a fast-forward, or conflicts, the session's base becomes B (`session_repository.base_sha`), so its diff and the checks' base comparison stop counting the base's changes as the session's own. Nothing reaches GitHub until the next push.

**Unverified:** the base branch's fetch against real GitHub; it has run only against real Git and the GitHub double. Pressing the button on a live session whose base moved would settle it.

### Cleanup after the pull request

Once the pull request is merged or closed, the tab offers **Delete branch** (`git.cleanup`). It is never automatic and never offered for an existing branch the person chose. `deleteSessionBranch` (`worker/github/branch-cleanup.ts`) reads GitHub again first, and deletes the branch and its hidden checkpoint ref only when GitHub says, now, that the pull request is closed, the branch is not the default, and its tip is still the commit the session last pushed, so a person's later commits are never deleted with it. OnCue does not read branch protection first, because GitHub refuses to delete a protected branch itself. A branch GitHub no longer has is not an error. The object commits `git.branch.deleted`, or `git.action.refused` with the reason (`CLEANUP_REFUSAL_MESSAGE` in `object/cleanup.ts`). GitHub's Restore branch button undoes it.

## User control through chat

The user can change Git behaviour in ordinary words: "do not commit until I tell you", "push the branch but do not open a pull request", "do not push anything from this session". The agent turns these into `policy_propose`; the object owns the policy (record 09, "Chat instructions become durable policy"). No remote action relies on a pending proposal. An ambiguous instruction should make the agent ask rather than propose.

## Commits

The agent commits as it goes through `git_commit`. The bridge's own Git makes the commit: a snapshot of the work tree parented on the agent's previous commit in this generation, or on the durable head, so the commits form a chain the next push carries with the agent's messages. Each is reported as `git.committed` with `authorType: agent`, the message, the files, and the verification state. It pushes nothing.

The commit is then put on the agent's own branch, so its `git log` and `git status` agree with what it was told (`showCommitToAgent` in `services/bridge/src/agent-io.ts`). The bridge runs no Git command against the agent's `.git`: it writes the commit as a bundle file and hands its directory to the agent user, who fetches it and runs `reset --mixed`. The branch moves only when its head is in the commit's history, so a head the agent moved is left alone. When any step fails the commit is kept, the tool's answer says the agent's log may not show it, and the next commit's bundle carries what did not arrive. A push's own snapshot commit is not handed over, so a later `git status` can show as uncommitted what the push already carried.

`stepCommitTool` (`services/bridge/src/agent.ts`) refuses when no run is active, when the policy says `commit: manual` or has not arrived, while a checkpoint or another commit is in progress, and after 30 commits in a run. The object stores a reported commit only while its run is live, at most 50 a run. Commits the agent makes with `git commit` in its shell are never pushed.

A publish or checkpoint commits its snapshot on top of the chain only when the tree changed since the last commit. A patch bundle holds the chain's content without its messages. A chain in no push and no checkpoint is lost with the sandbox. A publish's own commit is reported with `authorType: user`, since asking for or allowing the push is consent to commit what it carries. Its message is the agent's pull request title, or else the session's title, named on the push grant (`subject`) because a resumed bridge knows only its own runs; with an older object's grant the bridge uses its last run's first line.

The agent's commits and a publish's own commit name the session's owner as author: their GitHub login and `<id>+<login>@users.noreply.github.com`, which GitHub attributes to their account. The committer is always `OnCue <checkpoint@oncue.invalid>` (`CHECKPOINT_AUTHOR`). The create route builds the author from the verified installation (`commitAuthorFor` in `worker/github/commit-author.ts`), the object keeps it in `session_commit_identity` and sends it with each git grant, and the bridge drops one that is not a plain name and address (`isCommitIdentity`). The object's own checkpoint commits and the local restore commit stay authored by OnCue, and so does everything while the installation's login is unknown; the next re-verification that reaches GitHub tries to fill it in.

`commit: manual` governs the agent's commits only. A push the user directs still commits what it pushes, and the durability checkpoint still commits.

The tool's description and OnCue's standing instructions (record 12) ask the agent to match the repository's recent messages, keep the subject to 72 characters, and add no attribution. The 72 is guidance: `git_commit` takes up to 120 (`COMMIT_SUBJECT_MAX_CHARS`), since refusing one would cost a turn over style. Every message passes through `cleanCommitMessage` (`services/bridge/src/commit-message.ts`): control and format characters go; every trailer that names a person (`Co-authored-by:`, `Signed-off-by:`, any `...-by:`, `Cc:`) goes, because GitHub credits a co-author and the others claim a sign-off nobody gave; and so does a line that only credits a tool for the text, such as "Generated with" and a name. A sentence that merely uses the words is kept. `git_commit` cleans before it measures, so a message that was only such lines is refused as blank; a snapshot left with no message is named "Update from OnCue".

OnCue never force-pushes, so a pushed commit is corrected with another commit.

## Draft pull requests

After Create PR, and after a push once the session has a pull request or when the push asked for one, the control plane opens the session's draft or updates the one it owns (`openOrUpdateDraft` in `worker/github/pull-requests.ts`). Writes for one session run one at a time, so a later write never carries an older section or description. A branch with nothing ahead of its base opens nothing, and neither does a failed push.

**The text.** The title and body are the agent's from `pull_request_describe`, cleaned by the control plane (record 14, "Pull-request presentation"). Attribution lines are dropped by the bridge (`services/bridge/src/attribution.ts`) and, because the text comes from the sandbox, again by the control plane when it stores and when it writes (`worker/github/attribution.ts`). Without a body from the agent, OnCue writes a summary from what the object holds (`fallbackSummary` in `worker/session/pr-description.ts`): the newest 20 commit subjects and the files of the newest session diff, at most 30, each with a count of the rest. It says nothing about tests. It sits between `<!-- oncue:summary:start -->` and `<!-- oncue:summary:end -->`, and a later update refreshes it only while both markers stand. With no commit and no diff it is the session's title. Its reads are bounded and made only when such a pull request is written.

**A new description.** One admitted while the session has an open pull request it opened itself goes to GitHub at once (`applyDescriptionNow`), so asking the agent to rename the pull request takes effect without a push. It writes nothing for an adopted, closed, or merged pull request, for an archived session, or while pull requests are off. When GitHub refuses, `git.action.refused` says the next push tries again, which it does.

**The verification section** is record 14's. It sits between its own markers, so an update keeps what a person wrote around it.

**Adoption.** When GitHub answers that a pull request with the same head and base exists, the session adopts it. On an existing branch the open pull requests for the head are listed before anything is opened, because GitHub refuses only an exact head-and-base duplicate. Exactly one is adopted, keeping the person's title, description, and base while OnCue writes only its verification section; several open nothing, since which one the person meant cannot be told; none opens a draft into the default branch. The session records an adopted pull request's draft state as GitHub reports it.

Review comments come back into the session as record 16 describes, and Fix CI and Address feedback push the same branch (record 14).

## Base-branch changes and conflicts

The bridge fetches the base branch only for Update from base, so OnCue does not track its latest commit and `repository.status` always reports `behind: 0`. The user can also ask the agent to merge or rebase locally and resolve conflicts; a pushed branch is never rewritten. When GitHub refuses a push, the checkpoint keeps the work as a recovery patch rather than retrying.

## Removing a repository

Which repositories the App can reach is chosen on GitHub. Settings, Repositories also offers Remove, for someone who granted the App a whole account and wants OnCue to show only some repositories. Removal sets `repository_connection.removed_at`, hides the repository, and refuses new sessions on it (`resolveRepository` answers `not_connected`); existing sessions keep their history, and Restore undoes it. It is a timestamp rather than a status because the connection flow's re-sync rewrites `status` and must not undo it. The dialog says the App keeps its GitHub access. Only a repository the App lost reads "Disconnected".

## Webhooks and synchronization

`apps/web/worker/github/webhooks.ts` checks the `sha256=` signature before anything else and records each delivery id in `webhook_delivery`, so a redelivery is safe. Every arm disables something, records a pull request's state, locks sessions down, or asks one session to read GitHub for itself. None adds access or passes on GitHub's text.

| Event | What it does |
| --- | --- |
| `github_app_authorization` | `revoked` disables the user's GitHub link |
| `installation` | `deleted` or `suspend` disables the installation. `created`, `unsuspend`, and `new_permissions_accepted` change nothing: restoring access is the same authority as adding it, so the user reconnects |
| `installation_repositories` | `removed` disconnects the named repositories; `added` changes nothing |
| `push` | The incident rule; a push by anyone to a session's branch also wakes that session |
| `pull_request` | `closed`, `reopened`, `ready_for_review`, and `converted_to_draft` reach the session through `session_index.pull_request_number`; `synchronize` wakes it |
| `check_suite` (`completed`), `check_run` (`created`, `completed`) | Wake the session holding the branch, or for a check with no branch its pull request. A suite of OnCue's own App is ignored |
| `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, `issue_comment` | Wake the session that owns the pull request |

Waking asks the session to read GitHub (`/internal/feedback/poke`), and nothing in the delivery is recorded. A branch two sessions somehow hold wakes neither. `pull_request.state_changed` is committed once per real change. Once a person closes or merges the pull request, the session never writes to it again and opens no second one.

GitHub is authoritative for GitHub state; session events are authoritative for what the agent attempted and observed.

### GitHub's CI and review comments

The session object reads GitHub itself. That read, the reconcile (`reconcileFeedback` in `worker/session/object/feedback.ts`), is the only writer of what the session shows of GitHub's CI. Under the read-only token it takes, in order:

1. The pull request's own state, and who merged or closed it. A change takes the same path as the delivery (`recordPullRequestState`), so a close or merge no delivery reported is still recorded. It is read before the branch, so a branch deleted with the close does not hide it.
2. The branch's head, the newest run of each check for that commit, and its suites, one page of 100 each. `ci.observed` is committed only when what it shows changes (record 04). It names the head `pushedBy: oncue` when it is the newest one this session pushed, else `other`.
3. The pull request's reviews, line comments, and conversation comments, and the write access of at most ten authors (record 16).

A status or conclusion GitHub did not document reads as `unknown`, never as passed. A head is settled when every run, and every suite that holds runs, has completed and three minutes have passed since the newest completion, so a workflow another one starts has time to appear (`ciSettled` in `worker/session/feedback-model.ts`); one with no run, or more than a page, never is. A failed read commits `ci.read_failed` once per cause.

Bounds on the object's side: ten seconds a request, one read per 15 seconds (`FEEDBACK_MIN_INTERVAL_MS`), at most 40 `ci.observed` events a head and then only the one that settles it, and five heads kept.

A read is asked for by a delivery, by a push the object made (a minute later), by the tab's Refresh, and by the cron. The next read's time is held in memory, so no rearm reads a row for it; an object evicted before it waits for the cron. D1's `feedback_watch` is the schedule that outlives the object's memory: after a push, waits of 1, 3, 6, 10, 20, 40, and 60 minutes while CI may change, then every 30 minutes for a day after the last activity while there is a pull request, at most 40 reads a head. The five-minute cron asks at most 25 due sessions a tick (`sweepFeedbackWatch` in `worker/github/feedback-sweep.ts`), claiming each row 30 minutes ahead first so an unreachable session is asked at most that often. A closed or merged pull request, an archived session, or a branch never pushed ends the schedule.

The App has one webhook URL, so a local stack receives no delivery, and the reconcile is what reads real GitHub there. The arms are tested against the GitHub double, and deliveries copied from the App's log were replayed into a local Worker. **Unverified:** GitHub's own signature on a live delivery, which no Worker has yet been seen to accept.

## Not built yet

See `../roadmap.md`, "GitHub" and "Sessions and runs".

## Deferred

Automatic merging, direct pushes to base branches, force pushes, automatic branch deletion, releases, deployments, repository or organization administration, GitHub Actions secrets, other source-control providers, several sessions writing one branch, and attaching a session to an existing pull request other than the open one for the branch it works on.

## Conditions for reconsideration

Revisit when workspaces become collaborative, when unrelated existing pull requests become a common starting point, or when other source-control providers become a product requirement.
