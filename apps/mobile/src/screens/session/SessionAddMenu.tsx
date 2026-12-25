/**
 * A running session's Add: the new-session screen's sheet (`AddSheet.tsx`)
 * over the session, opened by the composer's +. Picks join this message's
 * attachments; the Approvals and Pushes rows change this session, as the
 * web's composer and rail do.
 *
 * Approvals (record 09): the session's half goes as `approval.mode`, and the
 * workspace's half is saved through `/api/approval-settings`, whose answer is
 * what is in force, so the row never names a mode that is not.
 * Pushes (record 07): the session's Git policy at the version the screen
 * showed, so a stale choice changes nothing.
 * Connections: the session's own choice, read while the sheet is open; each
 * switch sends the whole list, and the Worker's answer is what shows.
 */
import {
  AGENT_LEVEL_HINTS,
  type AgentLevel,
  agentLevelOf,
  DEFAULT_POLICY,
  effectiveMode,
  harnessAsksPermission,
  type WorkspaceDefaultMode,
  workspaceDefaultFor,
} from "@oncue/client";
import type { ApprovalMode, SessionView } from "@oncue/protocol";
import { useCallback, useEffect, useState } from "react";
import { Modal, useWindowDimensions } from "react-native";
import { agentLevelAction, approvalModeAction } from "../../actions/session-commands";
import type { SessionActions } from "../../actions/use-session-actions";
import type { PhoneApi } from "../../api/request";
import { readApprovalSettings, setApprovalDefault } from "../../api/settings";
import { AddSheet } from "../new-session/AddSheet";
import { useSessionConnections } from "../new-session/connection-choice";
import type { Pickers, PickResult } from "../new-session/pickers";
import type { Attachments } from "./Attachments";

type DefaultMode = WorkspaceDefaultMode;

/** What is in force, as the web reads it: the shared rule (`effectiveMode`). */
export function sessionApprovalMode(
  sessionChoice: ApprovalMode | null,
  workspaceDefault: DefaultMode | null,
): ApprovalMode | null {
  return effectiveMode(sessionChoice, workspaceDefault);
}

/** The session's approvals mode and the one way to change it. */
export function useSessionApprovalMode(
  api: PhoneApi,
  view: SessionView,
  actions: SessionActions,
): { readonly mode: ApprovalMode | null; readonly change: (mode: ApprovalMode) => void } {
  const [workspaceDefault, setWorkspaceDefault] = useState<DefaultMode | null>(null);
  useEffect(() => {
    let live = true;
    void readApprovalSettings(api).then((result) => {
      if (live && result.kind === "read") {
        setWorkspaceDefault(result.settings.defaultMode);
      }
    });
    return () => {
      live = false;
    };
  }, [api]);
  const change = useCallback(
    (next: ApprovalMode) => {
      actions.send(approvalModeAction(next));
      void setApprovalDefault(api, workspaceDefaultFor(next)).then((result) => {
        if (result.kind === "read") {
          setWorkspaceDefault(result.settings.defaultMode);
        }
      });
    },
    [api, actions],
  );
  return { mode: sessionApprovalMode(view.approvalMode, workspaceDefault), change };
}

export function SessionAddMenu(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  /** The composer's top on screen, so the sheet opens just above it; null before it is measured. */
  readonly composerTop: number | null;
  readonly sessionId: string;
  readonly view: SessionView;
  readonly actions: SessionActions;
  readonly api: PhoneApi;
  /** The session's harness, from the session list; null while it is not known. */
  readonly runtime: string | null;
  readonly attachments: Attachments;
  readonly pickers: Pickers;
  /** Says why a pick failed, as the new-session screen's notice does. */
  readonly onProblem: (message: string) => void;
}) {
  const { open, onClose, view, actions, attachments, pickers, onProblem } = props;
  const { height } = useWindowDimensions();
  const approvals = useSessionApprovalMode(props.api, view, actions);
  const connections = useSessionConnections(props.api, props.sessionId, open);
  const [picking, setPicking] = useState(false);
  const bottom = props.composerTop === null ? 120 : height - props.composerTop + 8;
  // A new session has no policy event yet; it runs at the default, which the web writes from too.
  const policy = view.policy.current ?? DEFAULT_POLICY;

  const pick = (from: (room: number) => Promise<PickResult>) => async () => {
    if (picking || attachments.room <= 0) {
      onClose();
      return;
    }
    setPicking(true);
    const result = await from(attachments.room);
    setPicking(false);
    onClose();
    if (result.kind === "picked") {
      attachments.add(result.files);
    } else if (result.kind === "failed") {
      onProblem(result.message);
    }
  };

  const choosePush = (level: AgentLevel) => {
    actions.send(agentLevelAction(policy, level));
    onClose();
  };

  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose}>
      <AddSheet
        bottom={bottom}
        onClose={onClose}
        onCamera={pick(() => pickers.camera())}
        onPhotos={pick(pickers.photos)}
        onFiles={pick(pickers.files)}
        {...(harnessAsksPermission(props.runtime)
          ? {
              approvals: {
                mode: approvals.mode,
                onChoose: (mode: ApprovalMode) => {
                  approvals.change(mode);
                  onClose();
                },
              },
            }
          : {})}
        pushes={{
          level: agentLevelOf(policy),
          hint: AGENT_LEVEL_HINTS[agentLevelOf(policy)],
          onChoose: choosePush,
        }}
        connections={connections}
      />
    </Modal>
  );
}
