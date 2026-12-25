/**
 * A session row's own actions, held under a long press: Pin or Unpin,
 * Archive or Unarchive, and Delete, with the browser's confirmations as the
 * system's alerts. Archiving a session whose run is open asks first, and so
 * does the Worker's `run_open` answer; deleting always asks. Each tap sends
 * one request; a refusal is said in words and nothing is retried by itself.
 */
import type { SessionSummary, SidebarPreferences } from "@oncue/client";
import { useCallback, useRef, useState } from "react";
import { Alert, useWindowDimensions } from "react-native";
import { requestOutcome } from "../../actions/use-request";
import type { Api } from "../../api/request";
import { archiveSession, deleteSession, unarchiveSession } from "../../api/sessions";
import { saveSidebarPreferences, withPin } from "../../api/settings";
import { SPACE } from "../../theme/tokens";
import { type MenuEntry, PopoverMenu } from "../../ui/PopoverMenu";
import { useInsets, useTopBarInset } from "../../ui/TopBar";

export const DELETE_COPY =
  "This erases the conversation, diffs, logs, attachments, and artifacts stored in OnCue, and stops its sandbox. It can't be undone. The GitHub branch and any pull request stay on GitHub.";

export const ARCHIVE_RUN_OPEN_COPY =
  "A run is still working. Archiving cancels it, saves the sandbox's work with a checkpoint, and stops the sandbox. The session moves to Archived, where you can read it and restore it.";

export type ConfirmInput = {
  readonly title: string;
  readonly message: string;
  readonly cancel: string;
  readonly confirm: string;
  readonly destructive?: boolean;
};

/** Asks a yes or no; a dismissal is a no. */
export type Confirm = (input: ConfirmInput) => Promise<boolean>;

/** Says something went wrong; nothing waits on it. */
export type Tell = (title: string, message: string) => void;

export const alertConfirm: Confirm = (input) =>
  new Promise((resolve) => {
    Alert.alert(
      input.title,
      input.message,
      [
        { text: input.cancel, style: "cancel", onPress: () => resolve(false) },
        {
          text: input.confirm,
          style: input.destructive ? "destructive" : "default",
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });

export const alertTell: Tell = (title, message) => Alert.alert(title, message);

export type RowActionDeps = {
  readonly api: Api;
  readonly preferences: SidebarPreferences;
  /** After a change the list should show: an archive, a restore, a delete, or a pin. */
  readonly onChanged: (preferences?: SidebarPreferences) => void;
  readonly confirm?: Confirm;
  readonly tell?: Tell;
  /**
   * How long to let the menu close before an alert opens: iOS will not show an
   * alert over a sheet that is still going away.
   */
  readonly afterMenuMs?: number;
};

/** Pins or unpins through the account's sidebar preferences; the saved ones, or null after telling why not. */
export async function togglePin(
  deps: RowActionDeps,
  session: SessionSummary,
): Promise<SidebarPreferences | null> {
  const tell = deps.tell ?? alertTell;
  const result = await saveSidebarPreferences(
    deps.api,
    withPin(deps.preferences, session.sessionId, !session.pinned),
  );
  if (result.kind === "read") {
    return result.preferences;
  }
  tell(
    session.pinned ? "Couldn't unpin this session" : "Couldn't pin this session",
    "OnCue couldn't save that. Try again.",
  );
  return null;
}

/** Archives, asking first while a run is open; true once the session moved. */
export async function archive(deps: RowActionDeps, session: SessionSummary): Promise<boolean> {
  const confirm = deps.confirm ?? alertConfirm;
  const tell = deps.tell ?? alertTell;
  const ask = () =>
    confirm({
      title: "Archive while a run is working?",
      message: ARCHIVE_RUN_OPEN_COPY,
      cancel: "Keep working",
      confirm: "Cancel the run and archive",
    });
  let cancelOpenRun = false;
  if (session.runOpen) {
    if (!(await ask())) {
      return false;
    }
    cancelOpenRun = true;
  }
  let result = await archiveSession(deps.api, session.sessionId, cancelOpenRun);
  // The list can be behind the Worker, which has the last word on an open run.
  if (result.kind === "run_open" && !cancelOpenRun) {
    if (!(await ask())) {
      return false;
    }
    result = await archiveSession(deps.api, session.sessionId, true);
  }
  if (result.kind === "changed") {
    return true;
  }
  tell("Couldn't archive this session", requestOutcome(result).problem ?? "Try again.");
  return false;
}

export async function unarchive(deps: RowActionDeps, session: SessionSummary): Promise<boolean> {
  const result = await unarchiveSession(deps.api, session.sessionId);
  if (result.kind === "changed") {
    return true;
  }
  (deps.tell ?? alertTell)(
    "Couldn't restore this session",
    requestOutcome(result).problem ?? "Try again.",
  );
  return false;
}

/** Deletes after the person confirms; true once the Worker took it. */
export async function remove(deps: RowActionDeps, session: SessionSummary): Promise<boolean> {
  const confirmed = await (deps.confirm ?? alertConfirm)({
    title: `Delete “${session.title}”?`,
    message: DELETE_COPY,
    cancel: "Keep it",
    confirm: "Delete session",
    destructive: true,
  });
  if (!confirmed) {
    return false;
  }
  const result = await deleteSession(deps.api, session.sessionId);
  if (result.kind === "deleted") {
    return true;
  }
  (deps.tell ?? alertTell)(
    "Couldn't delete this session",
    result.kind === "failed"
      ? "OnCue couldn't delete it just now. Try again."
      : (requestOutcome(result).problem ?? "Try again."),
  );
  return false;
}

/** The menu's rows for a session. */
export function rowEntries(
  session: SessionSummary,
  run: (action: "pin" | "archive" | "unarchive" | "delete") => void,
): readonly MenuEntry[] {
  return [
    ...(session.archived
      ? []
      : [
          {
            label: session.pinned ? "Unpin" : "Pin",
            icon: "pin" as const,
            onPress: () => run("pin"),
          },
        ]),
    session.archived
      ? { label: "Unarchive", icon: "archive" as const, onPress: () => run("unarchive") }
      : { label: "Archive", icon: "archive" as const, onPress: () => run("archive") },
    { kind: "separator" as const },
    { label: "Delete", icon: "trash" as const, danger: true, onPress: () => run("delete") },
  ];
}

/** How tall the menu is, to keep it on screen near the bottom edge. */
const MENU_HEIGHT = 180;

/** The long-press menu for a list: `open` it on a row, and draw `menu` once beside the list. */
export function useRowActions(deps: RowActionDeps) {
  const latest = useRef(deps);
  latest.current = deps;
  const busy = useRef(false);
  const [held, setHeld] = useState<{
    readonly session: SessionSummary;
    readonly top: number;
  } | null>(null);
  const window = useWindowDimensions();
  const insets = useInsets();
  const barInset = useTopBarInset();

  const open = useCallback(
    (session: SessionSummary, pageY: number | null) => {
      const lowest = window.height - insets.bottom - MENU_HEIGHT - SPACE.lg;
      const wanted = pageY === null ? window.height / 3 : pageY + SPACE.sm;
      setHeld({ session, top: Math.max(barInset, Math.min(wanted, lowest)) });
    },
    [window.height, insets.bottom, barInset],
  );

  const run = useCallback(
    (session: SessionSummary, action: "pin" | "archive" | "unarchive" | "delete") => {
      if (busy.current) {
        return;
      }
      busy.current = true;
      const current = latest.current;
      void (async () => {
        try {
          const wait = current.afterMenuMs ?? 350;
          if (wait > 0 && action !== "pin" && action !== "unarchive") {
            await new Promise<void>((resolve) => setTimeout(resolve, wait));
          }
          if (action === "pin") {
            const saved = await togglePin(current, session);
            if (saved !== null) {
              current.onChanged(saved);
            }
            return;
          }
          const done =
            action === "archive"
              ? await archive(current, session)
              : action === "unarchive"
                ? await unarchive(current, session)
                : await remove(current, session);
          if (done) {
            current.onChanged();
          }
        } finally {
          busy.current = false;
        }
      })();
    },
    [],
  );

  const menu = (
    <PopoverMenu
      visible={held !== null}
      onClose={() => setHeld(null)}
      anchor={{ top: held?.top ?? 0, right: SPACE.lg }}
      label={held === null ? "Session actions" : `Actions for ${held.session.title}`}
      entries={
        held === null
          ? []
          : rowEntries(held.session, (action) => {
              run(held.session, action);
            })
      }
    />
  );
  return { open, menu };
}
