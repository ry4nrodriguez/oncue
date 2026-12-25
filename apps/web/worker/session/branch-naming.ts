// Pure branch-naming rules (record 07). A new branch is named at its first
// push, from what the work turned out to be and the session's id; nothing on
// GitHub exists until that push creates it.
import { BRANCH_PREFIX, branchSlugOf, deriveBranchSlug } from "@oncue/protocol";

/** The task branch a git grant carries. Older dispatch rows lack `taskBranch`; their `branch` is the task branch. */
export function grantTaskBranch(need: {
  readonly branch: string;
  readonly taskBranch?: string | null;
}): string | null {
  return need.taskBranch === undefined ? need.branch : need.taskBranch;
}

/** The branch the sandbox clones: the task branch once named, the base branch before. */
export function cloneBranch(taskBranch: string | null, baseBranch: string): string {
  return taskBranch ?? baseBranch;
}

/**
 * The session's base branch. Older objects have no `session_branch` row, but
 * their task branch was named at creation, so nothing clones by this "".
 */
export function baseBranchOf(row: { readonly base_branch: string } | undefined): string {
  return row?.base_branch ?? "";
}

export { BRANCH_NAME_ATTEMPTS, sessionBranchName as taskBranchName } from "@oncue/protocol";

/**
 * The same rule for a session whose id is not a UUID, with four random hex
 * digits instead of the id's.
 */
export function fallbackBranchName(text: string | null, suffix: string): string {
  return `${BRANCH_PREFIX}${deriveBranchSlug(text ?? "")}-${suffix}`;
}

/**
 * What a new branch is named from at its first push (record 07): the title
 * the agent gave its pull request description, else the session's title (by
 * then usually the generated session name), else nothing, which slugs to
 * `task`. A source that gives no letters or digits is passed over.
 */
export function branchNameSource(
  descriptionTitle: string | null,
  sessionTitle: string | null,
): string | null {
  for (const source of [descriptionTitle, sessionTitle]) {
    if (source !== null && branchSlugOf(source).length > 0) {
      return source;
    }
  }
  return null;
}
