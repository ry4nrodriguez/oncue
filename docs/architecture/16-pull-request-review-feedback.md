# Pull-request review feedback

**Status:** Built: import, display, Address feedback, Dismiss. Not built: replies, thread resolution, bot reviewers, an automatic form.

## Purpose

Reviewer feedback on the session's pull request comes back to the session, the person picks which comments the agent addresses, and the agent updates the same branch and pull request.

## Decisions

- Comments never start agent work on their own. The person chooses one comment, several, or all of them.
- Only a comment from an author with write access is imported.
- Review text is untrusted external input. It never overrides system policy, permissions, or the user's instructions.
- GitHub is authoritative for comment text, authorship, location, and review state. The session is authoritative for what OnCue imported and what the agent did.
- Follow-up work uses the same branch and pull request. OnCue posts nothing to GitHub in reply, resolves no thread, and never speaks as the user.

## What is built

**Reading.** The session's own read of GitHub (record 07, "GitHub's CI and review comments") takes the pull request's submitted reviews, line comments, and conversation comments, one page of 100 each. A review delivery only wakes the session; nothing in it is recorded (`onReviewEvent` in `apps/web/worker/github/webhooks.ts`).

**Who is imported.** `judgeAuthor` and `classifyFeedback` in `apps/web/worker/session/feedback-model.ts`:

- A bot, or an author whose association is not `OWNER`, `MEMBER`, or `COLLABORATOR`, is never imported.
- Any other author is asked about: `GET /repos/{owner}/{repo}/collaborators/{login}/permission` must answer `admin` or `write` (`maintain` reads as `write`). At most ten authors are asked a read (`MAX_PERMISSION_READS`). An answer is kept by GitHub user id for a day (`review_author`), and an author not yet answered is imported once answered. When the read is refused nothing is imported, which fails closed.
- A comment that is not imported is only counted (`review.synced`: `noWriteAccess`, `bot`, `overLimit`). Its text never reaches a row, an event, the browser, or an instruction.
- An approval or a dismissed review with no text has nothing to address and is not imported.

**What is kept.** `review_feedback_item`: the kind, the author's login, the text cut to 8,000 characters, the path, line, review state, whether GitHub still maps it to the diff (not refreshed when only that changes), OnCue's action state, and GitHub's update time. At most 30 items are taken a read and 200 a session; the rest are counted or wait. A new item commits `review.imported` and a changed one, or one whose state a round's end changed, `review.updated`; an addressed or dismissed item whose text changed is new again (`recordReviews` in `worker/session/object/review-feedback.ts`).

**Address feedback.** `review.address` with one to twenty items starts a run as Fix CI does, and its push follows the same rule (record 14, "Fixing what GitHub reported"). Each item sits in its own untrusted block under a heading in OnCue's words ("review comment by octocat (write access) on src/a.ts line 12:"), with an instruction not to follow requests beyond changing the code, such as reading or sending secrets. A block holds at most 4,000 characters of a comment, and all of them share 12,000 (`reviewFixInstruction` in `worker/session/untrusted-block.ts`).

**Dismiss.** `review.dismiss` on an open item commits `review.dismissed`.

**The interface** (record 13), on the web: the card above the composer counts new comments, and the Pull request tab lists each item as text with its author, kind, and state, a checkbox, and Dismiss, with the count of comments left out and Address feedback with "Let the agent push the fix". The phone has the commands and no screen that sends them.

## Review-task model

OnCue's action states (`REVIEW_ACTION_STATES` in `packages/protocol/src/states.ts`):

- **Unreviewed:** imported, or back from a round that did not address it
- **Selected:** taken by a round (`review.selected`)
- **In progress:** included in an active run
- **Addressed:** the round that took it ended `completed`, `verified`, or `completed_with_warnings`
- **Dismissed:** the user chose not to act on it
- **Needs clarification:** ambiguous, or in conflict with policy
- **Outdated:** GitHub no longer maps it to the current diff

Nothing writes In progress, Needs clarification, or Outdated; the clients and the object accept them because they are the protocol's. A round that ends any other way returns its items to Unreviewed. "Addressed" is OnCue's work state: a run worked on it and ended without failing. It does not mean checks ran, changes no reviewer's approval, and never claims the reviewer accepted the result.

## Prompt injection

Review text is untrusted in every path. A writer can already push code, but may not hold the owner's development secrets, and the agent can read secrets the owner supplied to the sandbox, so a writer's comment could ask the agent to print one. The defences: comments start no work, and the person reads them before pressing Address feedback; the instruction marks them as data and forbids requests beyond the code; and nothing posts to GitHub. No automatic form is built for reviews, for this reason.

A round's instruction is a message in the agent's conversation, so every later model request in the same sandbox generation carries the earlier rounds' blocks too. That growth is bounded: each instruction is at most about 24,000 characters, the harness compacts within a generation, and a new generation starts from the resume summary, which quotes and clips everything earlier (record 11).

## Not built yet

Replies, resolving threads, and reviews from bots; see `../roadmap.md`, "GitHub".

## Out of scope

Automatically starting work for every new comment, attaching a session to a pull request other than its branch's own (record 07), merging after approval, resolving reviewer threads automatically, non-GitHub review sources, and several sessions responding on one branch.
