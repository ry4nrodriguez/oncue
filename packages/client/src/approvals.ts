/**
 * The one rule both clients follow for the agent's own permission asks
 * (record 09, "Agent permissions"), and the words they show for it. The
 * session object decides every ask; this only says what a choice does and
 * builds what a click sends.
 *
 * A card's answer covers that card's own category and nothing else. Only the
 * picker changes the session's mode, and only the Settings page forgets saved
 * "Always allow" rules.
 */

import {
  type ApprovalMode,
  type ApprovalScope,
  type ApprovalView,
  type CommandId,
  isRuntimeId,
  PERMISSION_CATEGORIES,
  type PermissionCategory,
  RUNTIME_CATALOG,
  type RunView,
  type SessionView,
} from "@oncue/protocol";
import type { OutgoingCommand } from "./commands";
import { inputRecord, summarizeTool, textField } from "./tool-summary";

export function isPermissionCategory(value: string): value is PermissionCategory {
  return (PERMISSION_CATEGORIES as readonly string[]).includes(value);
}

export interface ModeChoice {
  readonly mode: ApprovalMode;
  readonly name: string;
  readonly description: string;
  /** The short word the picker shows while this mode is in force. */
  readonly chip: string;
}

/**
 * The picker's three rows, in its order; `ask` is the default. "Ask each
 * time" is not a card's button ("Allow once") or a push level ("Ask first").
 */
export const MODE_CHOICES: readonly ModeChoice[] = [
  {
    mode: "ask",
    name: "Ask each time",
    description: "Ask me each time the agent needs something outside the usual.",
    chip: "Ask each time",
  },
  {
    mode: "session",
    name: "Allow for this session",
    description: "Don't ask again in this session.",
    chip: "This session",
  },
  {
    mode: "always",
    name: "Always allow",
    description: "Don't ask in any session. You can change this in Settings.",
    chip: "Always allow",
  },
];

export function modeChoice(mode: ApprovalMode): ModeChoice {
  return MODE_CHOICES.find((choice) => choice.mode === mode) ?? (MODE_CHOICES[0] as ModeChoice);
}

/** What a workspace may default to; "Allow for this session" belongs to one session. */
export type WorkspaceDefaultMode = "ask" | "always";

/** Settings' two defaults, with what each does. */
export const DEFAULT_CHOICES: readonly {
  readonly mode: WorkspaceDefaultMode;
  readonly name: string;
  readonly description: string;
}[] = [
  {
    mode: "ask",
    name: "Ask each time",
    description: "A card lets you allow it once, for the session, or always.",
  },
  {
    mode: "always",
    name: "Always allow",
    description: "No card in any session. The agent goes ahead.",
  },
];

/** Settings' plain sentence: saved rules outlive a change of default until forgotten there. */
/** What never asks, whatever the default: the agent's shell could do it anyway. */
export const QUIET_ASKS_SENTENCE =
  "Files outside the project never ask, since the agent's shell can read them anyway. A run can repeat the same action ten times before it asks.";

export const SAVED_RULES_SENTENCE =
  "Kinds of request you chose “Always allow” for on a card stay allowed, whatever the default, until you forget them here.";

/**
 * The picker's workspace half: "Always allow" is the workspace's default,
 * and either other choice sets the default back to asking. Saved rules stay.
 */
export function workspaceDefaultFor(mode: ApprovalMode): WorkspaceDefaultMode {
  return mode === "always" ? "always" : "ask";
}

/**
 * What a session's asks are answered by now. The workspace's `always` wins,
 * since it is the person's choice for every session; otherwise this session's
 * own latest choice, and asking when there is none. Null when the workspace's
 * default is not known, since either answer could then be wrong.
 */
export function effectiveMode(
  sessionChoice: ApprovalMode | null,
  workspaceDefault: WorkspaceDefaultMode | null,
): ApprovalMode | null {
  if (workspaceDefault === null) {
    return null;
  }
  if (workspaceDefault === "always") {
    return "always";
  }
  return sessionChoice === "session" ? "session" : "ask";
}

/** A card's category line, and Settings' rule names. */
export const CATEGORY_LABEL: Readonly<Record<PermissionCategory, string>> = {
  outside_project: "Files outside the project",
  secret_file: "Secret files",
  repeated_action: "Repeating an action",
  start_subagent: "Starting a subagent",
  other_request: "Other requests",
};

/** The answers a card offers. Secret files are never saved, so only once or no. */
export function cardScopes(category: PermissionCategory): readonly ApprovalScope[] {
  return category === "secret_file" ? ["once"] : ["once", "session", "always"];
}

export const SCOPE_BUTTON: Readonly<Record<ApprovalScope, string>> = {
  once: "Allow once",
  session: "Allow for this session",
  always: "Always allow",
};

/** What each answer covers, in words that name only the card's own kind of request. */
export function scopeDescription(scope: ApprovalScope, category: PermissionCategory): string {
  const kind = CATEGORY_LABEL[category].toLowerCase();
  switch (scope) {
    case "once":
      return "Just this request.";
    case "session":
      return `Don't ask again in this session about ${kind}.`;
    case "always":
      return `Don't ask again in any session about ${kind}.`;
  }
}

/** One line under a card's wider answers: they reach only this kind of request. */
export function widerAnswersReach(category: PermissionCategory): string {
  return `“Allow for this session” and “Always allow” cover only ${CATEGORY_LABEL[category].toLowerCase()}.`;
}

/** The card's last answer, under the allows. */
export const DENY_DESCRIPTION = "The agent carries on without it.";

/**
 * The answer to one permission card: allow with a scope, or deny. A scope
 * the card does not offer, or a deny with a scope, builds nothing, so a
 * secret file can never be allowed past this one request. It never changes
 * the session's mode.
 */
export function permissionAnswerCommand(
  run: Pick<RunView, "runId">,
  approval: Pick<ApprovalView, "approvalId" | "category">,
  decision: "approved" | "rejected",
  scope: ApprovalScope | undefined,
  commandId: string,
): OutgoingCommand<"approval.resolve"> | null {
  if (!isPermissionCategory(approval.category)) {
    return null;
  }
  if (scope !== undefined) {
    if (decision === "rejected" || !cardScopes(approval.category).includes(scope)) {
      return null;
    }
  }
  return {
    type: "approval.resolve",
    commandId: commandId as CommandId,
    runId: run.runId,
    expected: { scope: "run", state: "waiting_for_approval" },
    payload: {
      approvalId: approval.approvalId,
      decision,
      ...(scope === undefined ? {} : { scope }),
    },
  } as OutgoingCommand<"approval.resolve">;
}

/** The picker's choice for the session's half. */
export function approvalModeCommand(
  mode: ApprovalMode,
  commandId: string,
): OutgoingCommand<"approval.mode"> {
  return {
    type: "approval.mode",
    commandId: commandId as CommandId,
    runId: null,
    expected: { scope: "session", state: "active" },
    payload: { mode },
  } as OutgoingCommand<"approval.mode">;
}

/**
 * What the ask is about, whole: a command as it would run, else the path or
 * thing it names. Never cut, so an allow is never given on part of it.
 */
export function askedDetail(
  view: SessionView,
  approval: ApprovalView,
): { readonly text: string; readonly command: boolean } {
  const tool = approval.toolCallId === null ? undefined : view.tools.get(approval.toolCallId);
  if (tool !== undefined && summarizeTool(tool).kind === "command") {
    const command =
      textField(inputRecord(tool.input), "command", "cmd") ?? summarizeTool(tool).target;
    return { text: command, command: true };
  }
  const text = approval.resource.length > 0 ? approval.resource : approval.intendedAction;
  return { text, command: false };
}

/** The open permission card, if one is waiting; secrets and pushes keep their own cards. */
export function openPermissionApproval(view: SessionView): ApprovalView | null {
  for (const id of view.openApprovalIds) {
    const approval = view.approvals.get(id);
    if (
      approval !== undefined &&
      approval.state === "requested" &&
      isPermissionCategory(approval.category)
    ) {
      return approval;
    }
  }
  return null;
}

/** What a harness asks through the mode, from the shared catalog; no choice is OpenCode, the default. */
export function harnessPermissionAsks(
  runtimeId: string | null,
): "actions" | "subagent_starts" | "none" {
  if (runtimeId === null) {
    return RUNTIME_CATALOG.opencode.permissionAsks;
  }
  return isRuntimeId(runtimeId) ? RUNTIME_CATALOG[runtimeId].permissionAsks : "none";
}

/** Whether the picker means anything for a harness. */
export function harnessAsksPermission(runtimeId: string | null): boolean {
  return harnessPermissionAsks(runtimeId) !== "none";
}

/**
 * The honest line beside the choice for a harness the mode does not fully
 * govern, or null when it governs every ask.
 */
export function harnessAskLine(runtimeId: string | null): string | null {
  const id = runtimeId !== null && isRuntimeId(runtimeId) ? runtimeId : null;
  const name = id === null ? null : RUNTIME_CATALOG[id].name;
  switch (harnessPermissionAsks(runtimeId)) {
    case "actions":
      return null;
    case "subagent_starts":
      return `${name ?? "This harness"} asks only before starting a subagent; its other actions go ahead.`;
    case "none":
      return `${name ?? "This harness"} doesn't ask about its actions, so this choice changes nothing for it.`;
  }
}

/** Settings' lines, one per harness the mode does not fully govern, in catalog order. */
export function harnessAskLines(): readonly string[] {
  return Object.keys(RUNTIME_CATALOG).flatMap((id) => {
    const line = harnessAskLine(id);
    return line === null ? [] : [line];
  });
}
