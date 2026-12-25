import { branchName } from "../branch-name";
import { defineFamily } from "../define";
import {
  approvalId,
  boolean,
  boundedList,
  check,
  counter,
  exactOptional,
  fileChange,
  maxLength,
  nullable,
  picklist,
  pipe,
  pushId,
  sha,
  shortText,
  strictObject,
  string,
  summaryText,
  timestamp,
  untrustedText,
} from "../schema";

// A reference into the session's policy history, not a copy, so a later
// policy change does not rewrite what an old event claims.
export const policyDecisionRef = strictObject({
  policyVersion: counter,
  rule: picklist([
    "auto_commit",
    "auto_push",
    "auto_pull_request",
    "user_instruction",
    "explicit_approval",
    // Record 07: the agent pushed because the session's setting or the
    // message's toggle let it.
    "session_allowance",
    "message_allowance",
  ]),
  approvalId: nullable(approvalId),
});

/** GitHub's own title limit is 256; one line, not blank. */
export const PULL_REQUEST_TITLE_MAX_CHARS = 200;
/** Well under GitHub's 65,536, leaving room for OnCue's footer and verification section. */
export const PULL_REQUEST_BODY_MAX_CHARS = 16 * 1024;

export const pullRequestTitle = pipe(
  string(),
  maxLength(PULL_REQUEST_TITLE_MAX_CHARS),
  check(
    (value) => value.trim() !== "" && !/[\r\n]/.test(value),
    "a pull request title is one line that is not blank",
  ),
);
export const pullRequestBody = pipe(
  string(),
  maxLength(PULL_REQUEST_BODY_MAX_CHARS),
  check((value) => value.trim() !== "", "a pull request body is not blank"),
);

export const pullRequestState = picklist(["draft", "open", "closed", "merged"]);

export const GIT_EVENTS = defineFamily("git", {
  "git.committed": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      commitSha: sha,
      parentSha: nullable(sha),
      branch: shortText,
      message: summaryText,
      authorType: picklist(["agent", "user", "system"]),
      authorName: shortText,
      committedAt: timestamp,
      files: boundedList(fileChange),
      additions: counter,
      deletions: counter,
      // Record 07: "verification state at the time of commit".
      verificationState: picklist(["none", "partial", "passing", "failing"]),
      policy: policyDecisionRef,
    }),
  },
  "git.push.requested": {
    scope: "run",
    origin: "control",
    durability: "durable",
    // `headSha` is null when the object asks before the commit exists: the
    // bridge builds the commit (record 07), and the object learns its sha
    // from `git.committed` and `git.push.completed`.
    payload: strictObject({
      pushId,
      branch: shortText,
      headSha: nullable(sha),
      commitCount: counter,
      policy: policyDecisionRef,
    }),
  },
  "git.push.completed": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      pushId,
      branch: shortText,
      headSha: sha,
      remoteSha: sha,
    }),
  },
  // Record 07: the person's Push on a stopped sandbox, made by the control
  // plane from GitHub's own objects: one commit holding the hidden-ref
  // checkpoint's tree on the agent's chain, and the branch moved to it
  // without force.
  "git.push.from_checkpoint": {
    scope: "run",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      pushId,
      branch: shortText,
      headSha: sha,
      checkpointSha: sha,
    }),
  },
  // Record 07 requires the workflow-file case to be reported specifically and
  // treats a push to any other ref as a session-terminating incident.
  "git.push.failed": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      pushId,
      branch: shortText,
      headSha: sha,
      category: picklist([
        "workflow_file_rejected",
        "wrong_ref",
        "protected_branch",
        "non_fast_forward",
        "authentication",
        "repository_access_removed",
        "network",
        // Nothing was published, push or bundle, because the changes hold a
        // supplied development secret or could not be checked for one.
        "secret_in_changes",
        "unknown",
      ]),
      message: summaryText,
      retryable: boolean(),
    }),
  },
  // The object kept a push the person asked for from reaching GitHub: the
  // existing branch the session works on is no longer one it may push to
  // (record 07), or GitHub could not confirm that it is. Nothing was pushed;
  // the checkpoint keeps the work as a recovery patch.
  "git.push.withheld": {
    scope: "run",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      pushId,
      branch: shortText,
      reason: picklist(["missing", "protected", "default", "unconfirmed"]),
      message: summaryText,
    }),
  },
  // The agent's `git_push` tool (record 07): it asks OnCue to push the branch,
  // and to open a draft pull request, when the run ends. A request only: the
  // object pushes it if the session's setting lets the agent, or if the agent
  // says the person's own message asked for it (`userAsked`); otherwise the
  // ask stands as an offer the person answers under the reply.
  "git.push.asked": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({ openPullRequest: boolean(), userAsked: exactOptional(boolean()) }),
  },
  // Record 07: a push or a pull request the user or the agent asked for that
  // the object did not do, and why, in a sentence for the timeline.
  "git.action.refused": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      action: picklist(["push", "pull_request", "cleanup", "update", "rename"]),
      source: picklist(["user", "agent"]),
      reason: picklist([
        "no_repository",
        "pushing_off",
        "pull_requests_off",
        "run_running",
        "no_sandbox",
        "stopping",
        "push_in_progress",
        "nothing_to_push",
        "checks_failed",
        "checks_held",
        "not_allowed",
        "not_pushed",
        "pull_request_finished",
        "github_unconfigured",
        "github_failed",
        // A push whose checkpoint reported its work kept as a local commit or
        // a patch bundle, with no push result from the bridge.
        "push_not_landed",
        // Cleanup (record 07): only a branch the session made, once GitHub
        // says its pull request is merged or closed, and still where the
        // session last pushed it; never the default branch.
        "not_session_branch",
        "pull_request_open",
        "branch_moved",
        "default_branch",
        // Update from base: one at a time, with the sandbox up and no run working.
        "update_in_progress",
        // A branch rename the agent asked for on the user's word (record 07):
        // never a branch the person chose to work on, never on an archived
        // session, one at a time, to a name that slugs to something, is new,
        // and no other session holds, at most a few times a session; GitHub's
        // own refusal is `github_refused`.
        "existing_branch",
        "archived",
        "rename_in_progress",
        "name_unusable",
        "name_unchanged",
        "name_taken",
        "too_many_renames",
        "github_refused",
        // The new name could not be recorded where the push webhook reads it.
        "rename_failed",
      ]),
      message: summaryText,
      // The push this settles, for `nothing_to_push` after the bridge found
      // nothing new: the view ends that push instead of leaving it requested.
      pushId: exactOptional(pushId),
    }),
  },
  // Record 07: the person's cleanup after the pull request was merged or
  // closed: the session's branch and its hidden checkpoint ref deleted on
  // GitHub by the control plane. `branchDeleted` is false when GitHub no
  // longer had the branch.
  "git.branch.deleted": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      branch: shortText,
      branchDeleted: boolean(),
      checkpointRefDeleted: boolean(),
    }),
  },
  // The agent's `branch_rename` tool (record 07), called when the person's own
  // message asked for a new branch name: their words, which the object slugs
  // and decides on when the run ends. A request only, never a name: the
  // object makes the name and may refuse.
  "git.branch.rename_asked": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({ words: shortText, userAsked: boolean() }),
  },
  // Record 07: the object renamed the session's branch. `onGitHub` is false
  // when nothing had been pushed yet, so only OnCue's record of the name
  // moved; true when GitHub renamed the branch, and an open pull request's
  // head with it. `from` is null when the branch had no name yet.
  "git.branch.renamed": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      from: nullable(branchName),
      to: branchName,
      onGitHub: boolean(),
    }),
  },
  // Record 07: the bridge's update from base, a merge made in its own Git and
  // applied to the work tree; nothing is pushed. `headSha` is the new chain
  // tip; `files` the paths left with conflict markers for the agent or the
  // person to resolve.
  "git.base.updated": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      baseBranch: shortText,
      baseSha: nullable(sha),
      headSha: nullable(sha),
      outcome: picklist(["merged", "fast_forwarded", "up_to_date", "conflicts", "failed"]),
      files: boundedList(shortText),
      failure: nullable(
        picklist(["fetch_failed", "merge_failed", "apply_failed", "busy", "unknown"]),
      ),
    }),
  },
  // The agent's proposed pull request title, body, and branch name, from its
  // `pull_request_describe` tool (record 07). Text only, never authority: it
  // opens and pushes nothing. The object keeps the latest value of each
  // field; the control plane cleans title and body before GitHub renders them.
  "pull_request.described": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      title: nullable(pullRequestTitle),
      body: nullable(pullRequestBody),
      branchName: nullable(branchName),
    }),
  },
  "pull_request.created": {
    scope: "run",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      number: counter,
      url: shortText,
      title: shortText,
      draft: boolean(),
      baseBranch: shortText,
      headBranch: shortText,
      headSha: sha,
      verificationSectionVersion: counter,
    }),
  },
  "pull_request.updated": {
    scope: "run",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      number: counter,
      headSha: sha,
      verificationSectionVersion: counter,
      changed: boundedList(picklist(["title", "body", "verification_section", "head"])),
      // The title the pull request now has, when this update changed it.
      // Absent on older events and on updates that left the title alone.
      title: exactOptional(shortText),
    }),
  },
  // Session-scoped: a reviewer can merge or close while no run exists.
  "pull_request.state_changed": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      number: counter,
      from: pullRequestState,
      to: pullRequestState,
      actor: untrustedText,
      mergedSha: nullable(sha),
      changedAt: timestamp,
    }),
  },
});
