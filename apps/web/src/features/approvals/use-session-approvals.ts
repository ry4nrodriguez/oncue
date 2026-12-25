/**
 * A session screen's agent permissions (record 09): the mode its picker
 * shows, the permission card waiting above the composer, and what answers
 * them. The object decides every ask; this only sends. A choice in the picker
 * sends `approval.mode` for the session's half and saves the workspace's half
 * through `/api/approval-settings`, whose answer is what is in force, so the
 * picker never shows a mode that is not. A card's answer covers only its own
 * kind of request and never changes the mode (the shared rule in
 * `@oncue/client`).
 */

import {
  type ApprovalSettingsResult,
  approvalModeCommand,
  type CommandOutcome,
  type OutgoingCommand,
  permissionAnswerCommand,
  workspaceDefaultFor,
} from "@oncue/client";
import type { ApprovalMode, RunView, SessionView } from "@oncue/protocol";
import { useCallback, useMemo } from "react";
import { effectiveMode, openPermissionApproval } from "./approval-modes";
import type { PermissionAnswer } from "./PermissionCard";
import { type DefaultMode, useApprovalSettings } from "./use-approval-settings";

export interface SessionApprovals {
  /** Null when the workspace's default cannot be read. */
  readonly mode: ApprovalMode | null;
  readonly open: ReturnType<typeof openPermissionApproval>;
  readonly changeMode: (mode: ApprovalMode) => void;
  /** Resolves on the object's answer, or says why none came. */
  readonly answer: (answer: PermissionAnswer) => Promise<CommandOutcome>;
}

/** The screen's one way to send a control: one command id per action until it is answered. */
export type IssueAction = (
  action: string,
  build: (commandId: string) => OutgoingCommand | null,
) => Promise<CommandOutcome | null>;

export function useSessionApprovals(
  view: SessionView,
  run: RunView | null,
  issueAction: IssueAction,
  /** How the workspace's settings are read and saved; tests pass their own. */
  read?: () => Promise<ApprovalSettingsResult>,
  save?: (mode: DefaultMode) => Promise<ApprovalSettingsResult>,
): SessionApprovals {
  const settings = useApprovalSettings(read, save);
  const saveDefault = settings.save;
  const mode = effectiveMode(view.approvalMode, settings.defaultMode);
  const open = useMemo(() => openPermissionApproval(view), [view]);

  const changeMode = useCallback(
    (next: ApprovalMode) => {
      void issueAction(`approval-mode:${next}`, (commandId) =>
        approvalModeCommand(next, commandId),
      );
      saveDefault(workspaceDefaultFor(next));
    },
    [issueAction, saveDefault],
  );

  const answer = useCallback(
    async (reply: PermissionAnswer): Promise<CommandOutcome> => {
      const approval = open?.approvalId === reply.approvalId ? open : null;
      if (run === null || approval === null) {
        return { kind: "not_sent" };
      }
      const outcome = await issueAction(
        `permission:${reply.approvalId}:${reply.decision}:${reply.scope ?? ""}`,
        (commandId) =>
          permissionAnswerCommand(run, approval, reply.decision, reply.scope, commandId),
      );
      return outcome ?? { kind: "not_sent" };
    },
    [run, open, issueAction],
  );

  return { mode, open, changeMode, answer };
}
