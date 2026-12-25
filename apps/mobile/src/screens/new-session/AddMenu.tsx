/**
 * The new-session screen's Add (the shared sheet, `AddSheet.tsx`), as a
 * transparent route over the screen. Each pick is uploaded as it is added.
 *
 * Connections: the switches change what the start carries, and the
 * repository's default only when the person turns that switch.
 *
 * Pushes: a new session always starts at "Ask first" (record 07). The start
 * request carries no push level, so the row says what the session starts
 * with; the level is changed from the session once it runs.
 */
import type { ApprovalMode } from "@oncue/protocol";
import { ATTACHMENT_LIMITS } from "@oncue/protocol";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useWindowDimensions } from "react-native";
import { useInsets } from "../../ui/TopBar";
import { AddSheet } from "./AddSheet";
import { harnessAsksPermission } from "./choices";
import { useNewSessionState } from "./NewSessionContext";
import type { PickResult } from "./pickers";
import { TOO_MANY_TEXT } from "./use-attachments";

export function AddMenu() {
  const state = useNewSessionState();
  const router = useRouter();
  const insets = useInsets();
  const { height } = useWindowDimensions();
  const [picking, setPicking] = useState(false);
  const close = () => router.back();
  // Just above the composer, as the design draws it; the bottom of the screen without a measure.
  const bottom =
    state.composerTop === null
      ? insets.bottom + 180
      : Math.max(insets.bottom + 80, height - state.composerTop + 8);
  const asks = harnessAsksPermission(state.harness?.id ?? null);

  const pick = (from: (room: number) => Promise<PickResult>) => async () => {
    if (picking) {
      return;
    }
    const room = ATTACHMENT_LIMITS.perMessage - state.attachments.items.length;
    if (room <= 0) {
      state.setNotice({ text: TOO_MANY_TEXT });
      close();
      return;
    }
    setPicking(true);
    // The picker opens over this menu; the menu closes once it answers.
    const result = await from(room);
    setPicking(false);
    close();
    if (result.kind === "picked") {
      state.attachments.add(result.files);
    } else if (result.kind === "failed") {
      state.setNotice({ text: result.message });
    }
  };

  const choose = (mode: ApprovalMode) => {
    state.changeApprovalMode(mode);
    close();
  };

  return (
    <AddSheet
      bottom={bottom}
      onClose={close}
      onCamera={pick(() => state.pickers.camera())}
      onPhotos={pick(state.pickers.photos)}
      onFiles={pick(state.pickers.files)}
      {...(asks ? { approvals: { mode: state.approvalMode, onChoose: choose } } : {})}
      pushes={{
        level: "ask",
        hint: "Every session starts here. Change it from the session once it runs.",
      }}
      connections={state.connections}
    />
  );
}
