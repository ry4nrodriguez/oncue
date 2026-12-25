/**
 * The session's task branch (record 07). A new branch has none until its
 * first push names it, or a rename the person asked for names it earlier;
 * before that `repository.status` reports the base branch. The latest push or
 * rename names it, else the session record's column, so a reloaded page
 * learns a name given while it was closed.
 */
import type { SessionView } from "@oncue/protocol";

export function namedBranch(view: SessionView, taskBranch: string | null): string | null {
  return view.git.namedBranch ?? taskBranch;
}
