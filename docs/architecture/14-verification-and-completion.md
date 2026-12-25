# Verification and completion

**Status:** Approved foundation

## Purpose

A confident agent message is not proof that a task is done. When the user asks, or before a push the user asked to have checked, the bridge runs the repository's checks in the sandbox and records what ran, how each attempt ended, and where its output is stored. The session object then decides whether those records support the outcome the sandbox claims.

## Key decisions

- Every run ends in one of six outcomes. Only `verified` claims the change works, and only the session object's own records can support it.
- OnCue's checks run in a checks run: when the user presses Run checks, and before a push when the user requires it and no checks run describes the code. A prompted run never runs them; it ends Done, saying whether it changed files.
- The check set comes from the repository (`.oncue/project.yaml` or `package.json` scripts; record 08), not from the model. A command in the project file may be any shell command, so any language can declare its checks.
- Failed, skipped, and inconclusive checks are disclosed in the timeline and the draft pull request, never hidden behind a later pass.
- The model cannot produce `verified` with text. This does not stop a compromised sandbox from reporting a false result; Unix-user separation inside the sandbox (record 02) bounds that risk.

## Outcome states

These are record 01's six run terminals (`RUN_OUTCOMES` in `packages/protocol/src/states.ts`).

### Verified

Every required check passed, in the sandbox that finished the run, at one revision, with its log stored. Event: `run.verified`.

### Completed with warnings

The change is prepared, but a check failed, was skipped, could not run, or was inconclusive, or there was no required check. Each warning names the check and a next action. Never shown as verified. Event: `run.completed_with_warnings`.

### Done

A prompted run that ended normally. It runs no checks and claims nothing about verification. Event: `run.completed`, displayed as "Done".

- With no `changes` field the run changed no files, and the last change's checks still describe the code. The timeline shows no row for it, and a screen reader hears "Run finished." A Done stored before prompted runs stopped running checks has no `changes` and reads this way.
- With `changes: "files"` the run changed files, and the row reads "Not checked by OnCue." With `changes: "unmeasured"` the bridge could not measure the turn, which counts as a change, because not knowing is not the same as nothing changing.

### Blocked, failed, cancelled

Blocked waits on the user, access, or a decision outside the agent's authority. Failed names its stage, for example `verification`, and keeps diagnostic output. Cancelled was stopped by the user or the control plane. None makes a completion claim; work so far stays in the session.

## When checks run

`services/bridge/src/agent.ts` decides when and `services/bridge/src/verify.ts` decides what, identically for every harness.

### Not after a prompted run

When the harness reports a run idle, the bridge measures the turn's diff for the change card and ends the run `run.completed` with no `verification.*` events. Only a measured turn with no files counts as unchanged (`changedNoFiles`, `changesOf`).

### Checks on request

Run checks sends `run.start` with `checksOnly`, queued with trigger `checks_requested`. The bridge prompts no one: it emits `run.started`, measures the tree, and verifies even when nothing changed. The agent's conversation continues on the next message, which carries what the checks found ("The agent's own checks"), and the work waiting to be pushed keeps its name. If the click resumes a stopped sandbox, the bridge keeps the resume's context summary for the next prompted run.

### Before a push (checks before publishing)

The rail's switch, "Require passing checks before a push", is a session setting, off until the user turns it on: `checks.set` from a client, kept in the one-row `check_preference` and committed as `verification.settings_updated`. The agent has no way to set it. Code comments call it by its older name, "Run checks before pushing".

`coverFor` in `apps/web/worker/session/publish-cover.ts` walks back from the newest run, at most 50 runs (`MAX_COVER_RUNS`), reading each run's row and its `run_result_fact` (the `changes` a Done run reported):

| Run, newest first | Decision |
| --- | --- |
| Done that changed no files | Look further back |
| Done that changed files, or could not be measured | Unchecked |
| Done on a checks-only run | Held: a checks-only run always verifies, so this claim is not believed |
| `verified`, `completed_with_warnings` | Covered: its check records go in the pull request |
| `failed` checks-only run | Failed: the checks found a new failure |
| `cancelled` | Unchecked |
| `cancelled` checks-only run | Held: checks the user stopped are not started again |
| Other `failed`, `blocked`, still open | Held |
| No run left, or 50 read | Unchecked |

A push (record 07) carries covered code. Unchecked code is pushed as it is when the setting is off; when it is on, a checks-only run goes first and the push is decided again when it ends. Code that run found to end with warnings is covered, so it is pushed; the setting stops a new failure, not a warning. Failed and held code is not pushed unless the user chooses Push anyway; the agent's ask never pushes it. A checks run never starts another, so a sandbox cannot loop the object through checks runs.

`checksCoverage` in `apps/web/worker/session/object/checks.ts` turns the same walk into what the push and the pull request show: `current` (the newest checks run describes the code), `failed`, `stale` (checks ran, then a run changed files), `held`, or `none`.

## Check set

`planChecks` in `verify.ts`, in run order:

| Check | Class | Effect |
| --- | --- | --- |
| `test`, `typecheck` | Required | All must pass for `verified` |
| `lint`, `build` | Recommended | Failure is a warning only |

`dev` is never a check, and no check installs anything: the repository's setup did that when the sandbox started (record 08). With no command declared nothing runs and the run ends `completed_with_warnings`; when the clone has no `package.json`, a marker file names the stack in the warning (`detectStack` in `repo-config.ts`). Each check records why it applies. When the setup failed in this sandbox, a run whose checks did not all pass adds a warning saying a failure may be the environment's.

A check that exits 126 or 127, a shell's "not executable" and "command not found", is `skipped` with `could_not_run`: the sandbox lacks the tool, which says nothing about the change. The image has npm and pnpm but not yarn, so a yarn command reads this way.

`skipRequiredChecks` on `run.start` or `run.follow_up` is still read, never from message text: required checks are then `skipped` with `user_requested`, and the run cannot be verified. No client offers it.

## Verification record

Each attempt emits `verification.started` and `verification.result`, and the run ends with one `verification.completed` rollup (`packages/protocol/src/families/verification.ts`). A result records the check's id, name, category, class, command, and reason; the revision and sandbox generation; attempt, duration, and exit code; the result (`passed`, `failed`, `skipped`, `inconclusive`) with its skip or inconclusive reason; the base comparison; the last 4,000 characters of output; and the log artifact as evidence.

The revision is the working-tree snapshot taken just before verification, not the clone's starting commit. Each attempt's full output uploads as a `log` artifact (record 03), cut at 25 MiB, and the result cites it only once the upload settled. A log whose upload grant does not arrive within two minutes (`LOG_GRANT_WAIT_MS`), or that would exceed the run's 100 MiB artifact budget, is no evidence, and the object then refuses `verified`. A check that could not start has no log. Pictures from the agent's browser (record 12, "The agent's browser") are the agent's own evidence of what it saw and are not a verification result: no check reads them, and they never make a run verified.

## Flaky and inconclusive checks

A check gets at most two attempts, and only a failed `test` check gets the second. A pass on the second attempt is `inconclusive` with reason `flaky`, never `passed`. A check that reaches thirty minutes (`CHECK_TIMEOUT_MS`) is `inconclusive` with reason `timeout`, and is neither retried nor compared with the base. Every attempt keeps its own events and log.

## Baseline failures

When a required check fails, the bridge checks the session's base revision out under `/var/lib/oncue/base/`, installs from the lockfile if any, and re-runs that check there once, all within five minutes (`BASE_COMPARISON_BUDGET_MS`). The project file's setup is not run there: its setup-only secrets are gone, and it may change the services' data. The checkout is reused for a second failing check. The base revision is the session's recorded base commit from the git grant (`readRepositoryBase`), so whatever moves the session's base moves the comparison with it.

- Fails on base too: `reproduced_on_base`. The run ends `completed_with_warnings`.
- Passes on base: `new_failure`. The run ends `failed` at stage `verification`.
- Base cannot be built, or the re-run times out or cannot start: `not_comparable`, which ends `completed_with_warnings`.
- No base recorded: `not_compared`, which ends `failed`.

The base tree is read from objects in the agent-owned work tree, so a comparison only chooses between failed and completed with warnings; it never makes a run verified.

## Bounds

- At most ten checks per run, thirty minutes per attempt, two attempts per check, five minutes per base comparison.
- Verification runs before the checks run's terminal event, while the run is still `running`, and the object does not arm its idle stop for a running run (record 11).
- A cancel, checkpoint, or shutdown during verification sends SIGTERM to the check's process group and SIGKILL five seconds later, keeps the committed records, and emits nothing more.

## Completion gate

The bridge proposes an outcome (`proposedOutcome` in `verify.ts`): every required check's latest attempt passed gives `verified`; a newly failing required check gives `failed`; anything else gives `completed_with_warnings`.

`judgeVerifiedClaim` in `apps/web/worker/session/completion.ts` is the control plane's half. It reads the object's own `verification_check` and `run_verification` tables, written in the same transaction as the events that carry them, never the bridge's summary text. A `run.verified` is accepted only when:

- The run has not already ended.
- A `verification.completed` rollup exists from the attached generation and lists no user skip.
- At least one required check was recorded, and no fewer than the rollup claims.
- Each required check's newest attempt ran in the attached generation, passed, and cites a log whose upload finished.
- All required checks ran at one revision.
- The session did not start without a required development secret or with an unreadable project file (record 08).

Otherwise the claim is never stored: the object commits `run.completed_with_warnings` with one warning per failed condition (`REFUSAL_WARNINGS`), unless the run had already ended. After more than three refused claims on one socket (`MAX_OUTCOME_REFUSALS`) the object closes it with code 4001.

## The agent's own checks

**The `run_checks` tool** (`CHECKS_TOOL_DEFINITION` in `services/bridge/src/tool-server.ts`, `runChecks` in `agent-io.ts`) runs the same plan with the same runner as a checks run: the root supervisor runs each command as the agent user and records its exit code. The answer names each check, its class, and its result, with the last 4,000 characters of output for any that did not pass. Each check has ten minutes (`AGENT_CHECK_TIMEOUT_MS`). A harness may give a tool call well under a minute, so one call waits twenty seconds (`AGENT_CHECKS_WAIT_MS`) and then answers that the run is still going; the next call waits on the same run and never starts a second. The description tells the agent to call it after it changes code and before `git_push`, and to fix what fails.

What the tool found is the agent's to act on. It is not a checks run: it emits no `verification.*` event, and the code stays "not checked by OnCue" until a checks run describes it.

**Its own shell.** Those are ordinary tool calls. OnCue does not read a shell command as one of the repository's checks, because the reading was wrong often enough to mislead. An older bridge put what it read on a tool event (`check`) and on `run.completed` (`summary.agentChecks`); the protocol still accepts both, because payloads are strict and stored events carry them, and nothing reads them.

**A checks run's results reach the agent.** The agent does not run a checks run, so the bridge keeps what it found, one line a check with the end of the output for any that did not pass, and prepends it once to the next prompt (`checksNote` in `agent.ts`), as OnCue's results and not a message from the user. It is kept in memory only: a sandbox that stops before the next message loses it. When the newest checks failed, the web's rail offers "Have the agent fix it", which sends an ordinary message.

| What | Who measured it | Shown as |
| --- | --- | --- |
| OnCue's checks | The bridge chose the command from the repository's configuration; the root supervisor ran it as the agent user and recorded its exit code; the object judged `verified` from its own rows. | The rail's Checks section and the Tests tab: passed, failed, skipped, inconclusive, or out of date. |
| `run_checks` | The same commands and the same runner, started by the agent inside its turn. | The tool call in the conversation. Never counts toward `verified` or a push's cover. |
| The agent's own commands | Nobody but the harness. | Ordinary tool calls. |
| What the agent says | Nothing; it is the model's text. | Its message, never parsed into a result. |

## Output bounds for the agent's commands

Record 04, "Streaming without overwhelming storage", has the inline limits and the `tool_output` artifact. That artifact holds the output as the harness returned it, so a harness that cut a command's output cuts it there too; OpenCode does, and the others are unmeasured. The object adds no bound of its own beyond the protocol's per-event limits.

## User-facing completion summary

Every terminal event carries a `completionSummary` (`packages/protocol/src/families/lifecycle.ts`): what changed, why, verification performed, limitations, and an optional next step, with evidence, branch, pull-request number, usage, and duration. Record 13 says where it is shown.

## Pull-request presentation

`verificationSection` in `apps/web/worker/github/pull-requests.ts` writes the draft pull request's section between `<!-- oncue:verification:start -->` and `<!-- oncue:verification:end -->`, from `readPublishEvidence` in `apps/web/worker/session/object/checks.ts`: one of five headlines (`COVERAGE_HEADLINES`), the revision OnCue checked or the branch's head when it checked none, each check by newest attempt with its result and attempt count, the covering run's warnings, and a link to the session. Results come from the object's rows; a held result reads as never checked.

Check names and warnings are the sandbox's words, so `apps/web/worker/github/agent-text.ts` cleans them before GitHub renders them: a name goes in a code span, cut at 80 characters; a warning becomes one line of at most 300 characters with URLs, mentions, and issue references in code spans, Markdown marks escaped, and angle brackets and invisible characters removed.

An update replaces everything from the first start marker through the last end marker, so a planted end marker cannot strand stale text. If a person removed the markers, the section is appended instead. Text outside the markers is kept.

Above the section is the agent's title and body, or OnCue's own summary (record 07, "Draft pull requests"). `cleanDescription` keeps the Markdown but removes HTML comment markers, shows raw HTML as text, and puts mentions, issue references, and GitHub links in code spans, so a description cannot forge a marker, notify anyone, or close an issue. Other links are left to GitHub's sanitizer; the agent already writes the diff, so its description is no new channel. An update rewrites the description only when the agent gave a new one, and never over a body whose markers were removed.

## GitHub's CI, beside OnCue's checks

GitHub's CI is recorded as GitHub's word and never as OnCue's verification (record 07, "GitHub's CI and review comments"). `ci.observed` reaches no `verification_check` or `run_verification` row, no run's outcome, and not the pull request's section. The Pull request tab and the Tests tab show it apart, headed "GitHub CI (not OnCue's checks)", each check's name as text and its state in words, an unknown state as "Unknown result (not a pass)", with a sentence saying OnCue did not run them. A combined "Verified, CI passed" is not shown: OnCue's checks run on the bridge's snapshot commit and CI on the pushed commit, and the object cannot tell that their trees are the same.

## Fixing what GitHub reported

Fix CI (`ci.fix`) and Address feedback (`review.address`, record 16) are buttons on the web's Pull request tab (the phone has the commands and no screen that sends them); nothing starts a fix on its own. The object judges the click before committing it and refuses it in words (`fixRefusal` in `worker/session/object/feedback-fix.ts`): a run that has not ended, a stop under way, a head that is not the newest GitHub reported or has no failed check, review items not open or not the session's, a closed pull request, the operator's hold on new runs, or, when the click would start a sandbox, a model connection no longer active. Otherwise it starts an ordinary run on the latest run's model (`startFixRun`), trigger `ci_fix` or `review_feedback`, resuming a stopped sandbox as a message does.

The instruction is OnCue's (`worker/session/untrusted-block.ts`). For CI it names the head and at most five failed checks with their annotations, read when the person clicks, and for a GitHub Actions job the tail of its log when the installation allows it. Everything GitHub wrote sits between `<<<untrusted-github n=NONCE>>>` and `<<<end untrusted-github n=NONCE>>>`, with a random nonce per instruction and every run of three or more angle brackets in GitHub's text replaced, so nothing in it can close the block. An instruction is bounded at about 24,000 characters (`UNTRUSTED_LIMITS`). Outside the blocks the words are OnCue's, built from fields it validated (a short sha, a login matched to GitHub's pattern, a plain path). The block is a label for the model, not a sandbox: what keeps a round in bounds is the stored push allowance, the checks, and the person's review. The timeline shows the exact text sent, as plain text, in the run's row.

A round's push comes only from what is stored; the model's text decides nothing. Its start writes the round's push ask (`run_push_ask`) and, when the person ticked "Let the agent push the fix", the run's allowance (`run_git_allowance`). Its end decides the ask as it decides the agent's own (record 07, "The agent's push"): pushed under the session's "Do it itself" or the click's allowance, and otherwise refused `not_allowed`, which tells the person to press Push.

## Limits

- When a push had nothing new, the section's head comes from the sandbox's own checkpoint report, so a lying sandbox can name a revision that was never pushed.
- Verification logs carry an `expires_at` 90 days out, and nothing enforces it yet (record 19). When expiry is built, the check rows that cite a log remain.
- A repository that declares trivial commands is verified by its own standard.

## Not built yet

See `../roadmap.md`, "Verification". Verification profiles for work other than coding are not planned.
