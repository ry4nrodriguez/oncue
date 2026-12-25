import { defineFamily } from "../define";
import {
  array,
  artifactRef,
  bodyText,
  boolean,
  boundedList,
  checkpointId,
  commandId,
  counter,
  exactOptional,
  literal,
  maxLength,
  messageId,
  modelRecord,
  nullable,
  number,
  picklist,
  pipe,
  reviewItemId,
  runId,
  runtimeRecord,
  sha,
  shortText,
  strictObject,
  summaryText,
  timestamp,
  tokenUsage,
  untrustedText,
  userId,
  variant,
} from "../schema";
import { MODEL_FAILURE_CATEGORIES } from "../states";
import { agentCheckCategory, agentCheckExit, agentCheckResult } from "./tools";

export const modelFailureCategory = picklist(MODEL_FAILURE_CATEGORIES);

export const modelFailure = strictObject({
  category: modelFailureCategory,
  message: summaryText,
  retries: counter,
});

// Record 14: an older bridge's count of the agent's own test runs. The bridge
// does not send it and nothing reads it; the schema stays because payloads are
// strict and stored events carry it.
export const agentChecksRollup = strictObject({
  calls: counter,
  commands: boundedList(
    strictObject({
      category: agentCheckCategory,
      command: shortText,
      runs: counter,
      last: agentCheckResult,
      lastExitCode: nullable(number()),
    }),
  ),
  notRun: boundedList(agentCheckCategory),
  harness: shortText,
  exitReport: agentCheckExit,
});

// Record 14's user-facing completion summary, one field per bullet.
export const completionSummary = strictObject({
  whatChanged: summaryText,
  why: summaryText,
  verificationPerformed: summaryText,
  limitations: boundedList(summaryText),
  nextStep: nullable(summaryText),
  // Only on events stored by an older bridge.
  agentChecks: exactOptional(agentChecksRollup),
});

const outcomeTail = {
  evidence: boundedList(artifactRef),
  branch: nullable(shortText),
  pullRequestNumber: nullable(counter),
  usage: nullable(tokenUsage),
  durationMs: counter,
} as const;

export const LIFECYCLE_EVENTS = defineFamily("lifecycle", {
  "runtime.connected": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      bridgeVersion: shortText,
      runtimeName: shortText,
      runtimeVersion: shortText,
      protocolVersion: counter,
      capabilities: boundedList(shortText),
    }),
  },
  "runtime.ready": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    // The runtime names itself here rather than on `runtime.connected`: the
    // bridge connects before any runtime exists, and the version is known only
    // once the runtime answers a health check (record 04).
    payload: strictObject({
      runtimeName: shortText,
      runtimeVersion: shortText,
      healthChecks: boundedList(strictObject({ name: shortText, passed: boolean() })),
      startupMs: counter,
    }),
  },
  // Record 11: heartbeat proves the process is alive, not that work happens.
  "runtime.heartbeat": {
    scope: "session",
    origin: "sandbox",
    durability: "ephemeral",
    payload: strictObject({
      uptimeMs: counter,
      runtimeProcessAlive: boolean(),
      lastProgressAt: nullable(timestamp),
    }),
  },
  "run.queued": {
    scope: "run",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      commandId,
      instruction: strictObject({
        messageId,
        text: bodyText,
        attachments: boundedList(artifactRef),
      }),
      model: modelRecord,
      runtime: exactOptional(runtimeRecord),
      trigger: picklist([
        "initial",
        "follow_up",
        "queued_message",
        "review_feedback",
        "model_change",
        "retry",
        // Record 14: the person asked for the repository's checks against the
        // current code, with no prompt.
        "checks_requested",
        // Records 14 and 16: the person pressed Fix CI; the instruction is
        // OnCue's, with GitHub's text in an untrusted block.
        "ci_fix",
      ]),
      continuesRunId: nullable(runId),
      // Records 14 and 16: what a Fix CI or Address feedback run took up.
      // Absent on every other run, which is a person's own message.
      feedback: exactOptional(
        variant("kind", [
          strictObject({
            kind: literal("ci"),
            headSha: sha,
            // GitHub's names for the failed checks.
            checkNames: pipe(array(untrustedText), maxLength(10)),
          }),
          strictObject({
            kind: literal("review"),
            pullRequestNumber: counter,
            reviewItemIds: pipe(array(reviewItemId), maxLength(20)),
          }),
        ]),
      ),
    }),
  },
  "run.started": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      baseSha: sha,
      branch: shortText,
      resumedFrom: nullable(checkpointId),
    }),
  },
  "run.paused": {
    scope: "run",
    origin: "either",
    durability: "durable",
    payload: strictObject({
      reason: picklist([
        "user_requested",
        "idle_stop",
        "no_progress",
        "model_failure",
        "approval_expired",
        "lifetime_ceiling",
        "spending_limit",
      ]),
      detail: summaryText,
      modelFailure: exactOptional(modelFailure),
      checkpointId: nullable(checkpointId),
    }),
  },
  // Record 10: an unacknowledged external action is checked, never assumed failed.
  "run.interrupted": {
    scope: "run",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      reason: picklist([
        "sandbox_lost",
        "sandbox_failed",
        "sandbox_replaced",
        "bridge_timeout",
        "runtime_exited",
      ]),
      detail: summaryText,
      resumableFrom: nullable(checkpointId),
      externalActionsPending: boundedList(
        picklist(["push", "pull_request_update", "approved_action"]),
      ),
    }),
  },
  "run.verified": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({ summary: completionSummary, ...outcomeTail }),
  },
  // Also committed by the object in place of a `run.verified` it refuses for
  // want of passing required records (record 14's completion gate).
  "run.completed_with_warnings": {
    scope: "run",
    origin: "either",
    durability: "durable",
    payload: strictObject({
      summary: completionSummary,
      warnings: boundedList(strictObject({ text: summaryText, recommendedAction: summaryText })),
      ...outcomeTail,
    }),
  },
  // Record 14, "Done": the run ended without OnCue's checks and claims
  // nothing about verification. `changes` says the run changed files, or
  // that its turn could not be measured; absent means it changed none, which
  // is what every Done meant before prompted runs stopped running checks.
  "run.completed": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      summary: completionSummary,
      ...outcomeTail,
      changes: exactOptional(picklist(["files", "unmeasured"])),
    }),
  },
  "run.blocked": {
    scope: "run",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      summary: nullable(completionSummary),
      blockedOn: variant("kind", [
        strictObject({ kind: literal("question"), question: summaryText }),
        strictObject({ kind: literal("decision"), question: summaryText }),
        strictObject({ kind: literal("access"), resource: shortText }),
        strictObject({ kind: literal("dependency"), resource: shortText }),
        strictObject({ kind: literal("model_failure"), failure: modelFailure }),
      ]),
      ...outcomeTail,
    }),
  },
  "run.failed": {
    scope: "run",
    origin: "either",
    durability: "durable",
    payload: strictObject({
      stage: picklist([
        "provisioning",
        "execution",
        "implementation",
        "verification",
        "checkpoint",
        "external_action",
      ]),
      error: strictObject({ category: shortText, message: summaryText }),
      summary: nullable(completionSummary),
      ...outcomeTail,
    }),
  },
  "run.cancelled": {
    scope: "run",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      by: variant("kind", [
        strictObject({ kind: literal("user"), userId }),
        strictObject({ kind: literal("policy"), rule: shortText }),
        strictObject({ kind: literal("operator") }),
      ]),
      checkpointId: nullable(checkpointId),
      summary: nullable(completionSummary),
      ...outcomeTail,
    }),
  },
  "runtime.disconnected": {
    scope: "session",
    origin: "either",
    durability: "durable",
    payload: strictObject({
      reason: picklist([
        "runtime_exited",
        "runtime_crashed",
        "shutdown_requested",
        "connection_lost",
        "timeout",
        "generation_replaced",
        "boot_failed",
      ]),
      detail: summaryText,
      exitCode: nullable(number()),
      diagnostics: boundedList(artifactRef),
      expectReconnect: boolean(),
    }),
  },
});
