// Record 14: OnCue's own checks around a publish. Which checks run describes
// the code a publish would push (`checksCoverage`), whether the user wants
// checks first (`check_preference`), the checks run started before a publish,
// and what a pull request's verification section reads (`readPublishEvidence`).
// The publish flow and the pull request call these; nothing here pushes.

import type { ProtocolCommand } from "@oncue/protocol";
import type { SectionCheck } from "../../github/pull-requests";
import { chargedRunId } from "../dispatch";
import { CHECKS_BEFORE_PUBLISH_TEXT, coverFor, type RunForCover } from "../publish-cover";
import type { SessionHost } from "./host";
import { readRunsForCover, readRunWarnings, readSectionChecks } from "./store-git";
import { readRunModel } from "./store-session";
import type { SessionRow } from "./types";

/**
 * What OnCue's checks say about the code at `headRunId`:
 * - `current`: the newest checks run describes it, and passed or ended with warnings;
 * - `failed`: the newest checks run found a failure the base does not have;
 * - `stale`: checks ran, then a later run changed files;
 * - `held`: an open run, or a result the object does not believe;
 * - `none`: no checks run describes any of this session's code.
 */
export type ChecksCoverage =
  | {
      readonly kind: "current";
      readonly runId: string;
      readonly outcome: "verified" | "completed_with_warnings";
    }
  | { readonly kind: "failed"; readonly runId: string }
  | { readonly kind: "stale"; readonly runId: string }
  | { readonly kind: "held" }
  | { readonly kind: "none" };

/** The pure half of `checksCoverage`, over `readRunsForCover`'s rows. */
export function coverageOf(runs: readonly RunForCover[]): ChecksCoverage {
  const cover = coverFor(runs);
  switch (cover.kind) {
    case "covered":
      return { kind: "current", runId: cover.runId, outcome: cover.outcome };
    case "failed":
      return { kind: "failed", runId: cover.runId };
    case "held":
      return { kind: "held" };
    case "unchecked": {
      const older = runs.find(
        (run) =>
          run.outcome === "verified" ||
          run.outcome === "completed_with_warnings" ||
          (run.outcome === "failed" && run.trigger === "checks_requested"),
      );
      return older === undefined ? { kind: "none" } : { kind: "stale", runId: older.id };
    }
  }
}

/** Read when a publish or a pull request is decided, never per frame: at most `MAX_COVER_RUNS` run rows. */
export function checksCoverage(sql: SqlStorage, headRunId: string): ChecksCoverage {
  return coverageOf(readRunsForCover(sql, headRunId));
}

/** The user's before-publish choice (`checks.set`); off when never set. One row by key. */
export function wantsChecksBeforePublish(sql: SqlStorage): boolean {
  const row = sql
    .exec<{ before_publish: number }>("SELECT before_publish FROM check_preference WHERE id = 1")
    .toArray()[0];
  return row?.before_publish === 1;
}

export function writeChecksBeforePublish(sql: SqlStorage, beforePublish: boolean): void {
  sql.exec(
    "INSERT OR REPLACE INTO check_preference (id, before_publish) VALUES (1, ?)",
    beforePublish ? 1 : 0,
  );
}

/** What a pull request's verification section shows (records 07 and 14). Every string is sandbox text. */
export interface PublishEvidence {
  readonly coverage: ChecksCoverage;
  /** The revision the cited checks ran at, or null when no checks run is cited. */
  readonly checkedRevision: string | null;
  /** The cited checks run's checks, newest attempt each; empty with no checks run cited. */
  readonly checks: readonly SectionCheck[];
  /** The cited checks run's warnings. */
  readonly warnings: readonly string[];
}

/** Read only when a pull request is written: the cover walk, then the cited run's rows by key. */
export function readPublishEvidence(
  sql: SqlStorage,
  session: SessionRow,
  headRunId: string,
): PublishEvidence {
  const coverage = checksCoverage(sql, headRunId);
  if (!("runId" in coverage)) {
    return { coverage, checkedRevision: null, checks: [], warnings: [] };
  }
  const cited = coverage.runId;
  const revision = sql
    .exec<{ revision: string }>(
      "SELECT revision FROM verification_check WHERE run_id = ? ORDER BY check_id, attempt LIMIT 1",
      cited,
    )
    .toArray()[0]?.revision;
  return {
    coverage,
    checkedRevision: revision ?? null,
    checks: readSectionChecks(sql, cited),
    warnings: readRunWarnings(sql, session, cited),
  };
}

/**
 * A checks-only run on the continued run's model, because the code a publish
 * would carry is unchecked and the user wants checks first. When it ends,
 * `run_terminal` calls `maybePublish` again and finds the code covered, failed,
 * or held; a checks run never asks for another (`coverFor`).
 */
export async function startChecksBeforePublish(
  host: SessionHost,
  session: SessionRow,
  fromRunId: string,
): Promise<void> {
  const model = readRunModel(host.objectCtx.storage.sql, fromRunId);
  const now = new Date().toISOString();
  const runId = crypto.randomUUID();
  const command = {
    commandId: crypto.randomUUID(),
    sessionId: session.id,
    runId: null,
    issuedAt: now,
    issuedByUserId: session.ownerUserId,
    expected: { scope: "session", state: "active" },
    type: "run.start",
    payload: {
      instruction: {
        messageId: crypto.randomUUID(),
        text: CHECKS_BEFORE_PUBLISH_TEXT,
        attachments: [],
      },
      model,
      continuesRunId: fromRunId,
      checksOnly: true,
    },
    // Branded ids are minted here, as `planRunTerminal` mints its own.
  } as unknown as ProtocolCommand;
  // A run the object starts is still a new run: the "stop new runs" control
  // (record 22) holds it back like any other.
  const plan = host.planAndCommit(
    session,
    command,
    await host.decideAdmissionNow(),
    now,
    runId,
    null,
    null,
    true,
  );
  if (plan.kind !== "accept") {
    return;
  }
  // `maybePublish` gets here only with a bridge attached and no stop under way,
  // so the checks run on the current generation: nothing to resume.
  await host.dispatch({
    kind: "command_admitted",
    command,
    now,
    runId: chargedRunId(command, runId),
  });
}
