// A new task branch's name (record 07), given at the first push from what the
// work turned out to be, or earlier when the person asks the agent to rename
// a branch nothing has been pushed to.

import { log } from "../../log";
import {
  BRANCH_NAME_ATTEMPTS,
  branchNameSource,
  fallbackBranchName,
  taskBranchName,
} from "../branch-naming";
import { hex4 } from "./credentials";
import type { SessionHost } from "./host";
import type { RepositoryBase, SessionRow } from "./types";

/**
 * Record 07: a new session's branch has no name until its first push, which
 * names it: a slug of the agent's pull request title, else of the session's
 * title, plus four hex digits of its id. A session working on an existing
 * branch, or created when names were given at creation, already has one. The
 * push webhook's incident rule reads `session_index.task_branch`, so the
 * projection is written and awaited before the name is recorded or a push
 * grant minted; otherwise the push would look foreign and lock down every
 * session of the repository. A name another session holds moves to the next
 * four hex digits; a failed write leaves the session unnamed and nothing is
 * pushed. One naming runs at a time, so two pushes during the same await
 * share a name.
 */
export function nameTaskBranch(
  host: SessionHost,
  session: SessionRow,
  repository: RepositoryBase,
): Promise<string | null> {
  if (host.branchNaming !== null) {
    return host.branchNaming;
  }
  if (repository.taskBranch !== null) {
    return Promise.resolve(repository.taskBranch);
  }
  host.branchNaming = mintTaskBranch(host, session).finally(() => {
    host.branchNaming = null;
  });
  return host.branchNaming;
}

/** The agent's pull request title, one keyed row read once at the first push. */
function describedTitle(sql: SqlStorage): string | null {
  const row = sql
    .exec<{ title: string | null }>("SELECT title FROM pull_request_description WHERE id = 1")
    .toArray()[0];
  return row?.title ?? null;
}

async function mintTaskBranch(host: SessionHost, session: SessionRow): Promise<string | null> {
  const sql = host.objectCtx.storage.sql;
  const claimed = await claimBranchName(
    host,
    session,
    branchNameSource(describedTitle(sql), session.title),
  );
  if (claimed.kind !== "named") {
    log({
      timestamp: new Date().toISOString(),
      severity: "error",
      service: "session-object",
      release: host.objectEnv.ONCUE_RELEASE,
      environment: host.objectEnv.ONCUE_ENV,
      operation: "session.branch_named",
      result: claimed.kind === "taken" ? "name_unavailable" : "index_write_failed",
      sessionId: session.id,
    });
    return null;
  }
  recordUnpushedName(sql, claimed.name);
  return claimed.name;
}

/** The object's own rows for a name no push has landed on yet. */
export function recordUnpushedName(sql: SqlStorage, name: string): void {
  sql.exec("UPDATE session_repository SET task_branch = ?", name);
  // Named, not yet pushed: no ref exists until the grant's push lands.
  sql.exec("INSERT OR REPLACE INTO task_branch_ref (id, pushed) VALUES (1, 0)");
}

export type ClaimOutcome =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "unchanged" }
  | { readonly kind: "taken" }
  | { readonly kind: "failed" };

/**
 * Takes record 07's name for `source` in `session_index`, trying each of the
 * id's four-hex endings in turn while another session holds the name. A name
 * equal to `current` is `unchanged`, and nothing is written. Only D1 is
 * written: the caller records the name in its own rows.
 */
export async function claimBranchName(
  host: SessionHost,
  session: SessionRow,
  source: string | null,
  current: string | null = null,
): Promise<ClaimOutcome> {
  for (let attempt = 0; attempt < BRANCH_NAME_ATTEMPTS; attempt += 1) {
    const name = taskBranchName(source, session.id, attempt) ?? fallbackBranchName(source, hex4());
    if (name === current) {
      return { kind: "unchanged" };
    }
    const written = await indexTaskBranch(host, session, name);
    if (written !== "taken") {
      return written === "written" ? { kind: "named", name } : { kind: "failed" };
    }
  }
  return { kind: "taken" };
}

/**
 * The name's projection with the uniqueness check in the same statement, so
 * two sessions of one GitHub repository, in any workspace, never share a ref
 * for the webhook and the pull request lookup to confuse; a session working
 * directly on an existing branch holds its name from creation.
 */
async function indexTaskBranch(
  host: SessionHost,
  session: SessionRow,
  name: string,
): Promise<"written" | "taken" | "failed"> {
  try {
    const result = await host.objectEnv.DB.prepare(
      `UPDATE session_index SET task_branch = ?1
          WHERE session_id = ?2
            AND NOT EXISTS (
              SELECT 1 FROM session_index AS other
                JOIN repository_connection AS rc
                  ON rc.repository_connection_id = other.repository_connection_id
               WHERE other.task_branch = ?1
                 AND other.session_id <> ?2
                 AND rc.github_repository_id = (
                   SELECT mine.github_repository_id FROM repository_connection AS mine
                    WHERE mine.repository_connection_id = session_index.repository_connection_id))`,
    )
      .bind(name, session.id)
      .run();
    if (result.meta.changes === 1) {
      return "written";
    }
    // Nothing changed: the name is another session's, or there is no index row.
    const row = await host.objectEnv.DB.prepare(
      "SELECT 1 AS present FROM session_index WHERE session_id = ?",
    )
      .bind(session.id)
      .first<{ present: number }>();
    return row === null ? "failed" : "taken";
  } catch {
    return "failed";
  }
}
