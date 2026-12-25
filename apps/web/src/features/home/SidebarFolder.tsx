/**
 * One repository's folder in the sidebar: its sessions, folded or open. A
 * folder is a view of the sessions in a repository, not a stored thing, so
 * archiving or deleting one acts on those sessions and never on the
 * repository. Folded, it wears one mark when something inside is working,
 * needs the owner, or finished unseen; open, each session wears its own.
 */

import type { SessionSummary, SidebarFolder } from "@oncue/client";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Ellipsis,
  ExternalLink,
  Folder,
  FolderOpen,
  Plus,
  Settings,
  Trash2,
} from "lucide-react";
import { type DragEvent, useState } from "react";
import { Link } from "react-router";
import { DANGER_ACTION, NEUTRAL_BUTTON, ROW_ACTION } from "@/components/ui/button-classes";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TONE_TEXT_CLASS } from "@/features/status-tone";
import { cn } from "@/lib/utils";
import { SessionRow } from "./SessionRow";
import { type SessionListActions, useSessionListActions } from "./session-list";
import { useSidebarMenu } from "./sidebar-menu";

/** How many sessions an open folder lists before "Show more". */
export const FOLDER_PAGE = 5;

/** Where a new session for this repository starts: Home, with the repository chosen. */
export function newSessionPath(repository: string | null): string {
  return repository === null ? "/" : `/?repository=${encodeURIComponent(repository)}`;
}

export const REPOSITORY_QUERY = "repository";

const MENU_ITEM = "flex items-center gap-2 px-2.5 py-1.5 text-[13px] data-[highlighted]:bg-hover";
const MENU_ICON = "size-[15px] text-muted-foreground";
const MENU_RULE = "mx-1 my-1 border-border-soft border-t";

export function deleteFolderCopy(count: number, name: string): string {
  return `This erases ${count === 1 ? "the 1 session" : `all ${count} sessions`} in ${name}: the conversations, diffs, logs, attachments, and artifacts stored in OnCue, and stops their sandboxes. It can't be undone. The repository, its GitHub branches, and any pull requests stay as they are.`;
}

export function archiveFolderCopy(count: number, name: string, running: number): string {
  const moved = `${count === 1 ? "The 1 session" : `All ${count} sessions`} in ${name} move${count === 1 ? "s" : ""} to Archived, where you can read ${count === 1 ? "it" : "them"} and restore ${count === 1 ? "it" : "them"}.`;
  if (running === 0) {
    return moved;
  }
  return `${moved} ${running === 1 ? "One is" : `${running} are`} still working: archiving cancels ${running === 1 ? "that run" : "those runs"}, saves the work with a checkpoint, and stops the sandbox.`;
}

type Bulk = "archive" | "delete";

/** Runs one action over every session, one at a time, and says how many could not be done. */
export async function runOverSessions(
  sessions: readonly SessionSummary[],
  kind: Bulk,
  actions: Pick<SessionListActions, "archive" | "remove">,
): Promise<number> {
  let failed = 0;
  for (const session of sessions) {
    if (kind === "delete") {
      failed += (await actions.remove(session.sessionId)) === null ? 0 : 1;
    } else {
      const outcome = await actions.archive(session.sessionId, true);
      failed += outcome.kind === "done" ? 0 : 1;
    }
  }
  return failed;
}

export interface FolderMoves {
  /** Whether the folder can step up or down in the list as shown. */
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMove: (direction: "up" | "down") => void;
  /** Dropped on another folder: before it, or after it. */
  readonly onDrop: (moved: string, after: boolean) => void;
}

/** The data a dragged folder carries, so a drop only answers to another folder. */
export const FOLDER_DRAG_TYPE = "application/x-oncue-folder";

export function FolderSection({
  folder,
  onToggle,
  onTogglePin,
  moves,
}: {
  folder: SidebarFolder;
  onToggle: () => void;
  onTogglePin?: ((sessionId: string) => void) | undefined;
  /** Absent where nothing can remember an order. */
  moves?: FolderMoves | undefined;
}) {
  const actions = useSessionListActions();
  const menu = useSidebarMenu();
  const [all, setAll] = useState(false);
  const [asking, setAsking] = useState<Bulk | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Where a dragged folder would land relative to this one.
  const [dropEdge, setDropEdge] = useState<"before" | "after" | null>(null);

  const open = !folder.collapsed;
  const shown = all ? folder.sessions : folder.sessions.slice(0, FOLDER_PAGE);
  const more = folder.sessions.length - shown.length;
  const running = folder.sessions.filter((session) => session.runOpen).length;
  const count = folder.sessions.length;

  function ask(kind: Bulk | null) {
    if (!busy) {
      setError(null);
      setAsking(kind);
    }
  }

  async function confirm(kind: Bulk) {
    setBusy(true);
    const failed = await runOverSessions(folder.sessions, kind, actions);
    setBusy(false);
    if (failed === 0) {
      setAsking(null);
    } else {
      setError(
        `OnCue couldn't ${kind === "delete" ? "delete" : "archive"} ${failed} of ${count}. The rest ${count - failed === 1 ? "is" : "are"} done. Try again in a moment.`,
      );
    }
  }

  const dragOver = (event: DragEvent<HTMLDivElement>) => {
    if (moves === undefined || !event.dataTransfer.types.includes(FOLDER_DRAG_TYPE)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const box = event.currentTarget.getBoundingClientRect();
    setDropEdge(event.clientY > box.top + box.height / 2 ? "after" : "before");
  };

  return (
    <div data-testid="sidebar-folder" data-folder={folder.key}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: dragging is a second way to reorder; "Move up" and "Move down" in the menu are the first. */}
      <div
        className={cn(
          "group/folder relative rounded-md",
          dropEdge === "before" && "shadow-[0_-2px_0_0_var(--color-accent)]",
          dropEdge === "after" && "shadow-[0_2px_0_0_var(--color-accent)]",
        )}
        draggable={moves !== undefined}
        onDragStart={(event) => {
          event.dataTransfer.setData(FOLDER_DRAG_TYPE, folder.key);
          event.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={dragOver}
        onDragLeave={() => setDropEdge(null)}
        onDrop={(event) => {
          const moved = event.dataTransfer.getData(FOLDER_DRAG_TYPE);
          const after = dropEdge === "after";
          setDropEdge(null);
          if (moves !== undefined && moved.length > 0) {
            event.preventDefault();
            moves.onDrop(moved, after);
          }
        }}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          title={folder.repository ?? folder.name}
          data-testid="folder-toggle"
          className="flex w-full min-w-0 items-center gap-2.5 rounded-md py-1.5 pr-14 pl-2 text-left text-[13px] text-text transition-colors hover:bg-hover"
        >
          {open ? (
            <FolderOpen className="size-[15px] shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <Folder className="size-[15px] shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 truncate">{folder.name}</span>
          {/* Folded, the folder says something inside wants a look; open, the session's own mark says it. */}
          {!open && folder.marked ? (
            // In the slot a session's harness mark takes on its own row, so the two line up down the edge.
            <span
              role="img"
              aria-label="Activity inside"
              data-testid="folder-mark"
              className="pointer-events-none absolute top-1/2 right-2 flex size-4 -translate-y-1/2 items-center justify-center group-focus-within/folder:hidden group-hover/folder:hidden"
            >
              <span className="size-2 rounded-full bg-finished" />
            </span>
          ) : null}
        </button>
        <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center opacity-0 focus-within:opacity-100 group-hover/folder:opacity-100 has-[[data-popup-open]]:opacity-100">
          <DropdownMenu {...menu.rootProps}>
            <DropdownMenuTrigger
              {...menu.triggerProps}
              aria-label={`Options for ${folder.name}`}
              data-testid="folder-menu"
              className="flex size-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover-strong hover:text-text"
            >
              <Ellipsis className="size-[15px]" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              {...menu.contentProps}
              align="start"
              className="w-[208px] border-border bg-popover p-1.5 shadow-xl"
            >
              {folder.repository === null ? null : (
                <>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    render={
                      <a
                        href={`https://github.com/${folder.repository}`}
                        target="_blank"
                        rel="noreferrer"
                      />
                    }
                  >
                    <ExternalLink className={MENU_ICON} aria-hidden="true" />
                    Open on GitHub
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    render={<Link to="/settings/repositories" />}
                  >
                    <Settings className={MENU_ICON} aria-hidden="true" />
                    Repository settings
                  </DropdownMenuItem>
                  <div aria-hidden="true" className={MENU_RULE} />
                </>
              )}
              {moves === undefined ? null : (
                <>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    disabled={!moves.canMoveUp}
                    onClick={() => moves.onMove("up")}
                  >
                    <ArrowUp className={MENU_ICON} aria-hidden="true" />
                    Move up
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    disabled={!moves.canMoveDown}
                    onClick={() => moves.onMove("down")}
                  >
                    <ArrowDown className={MENU_ICON} aria-hidden="true" />
                    Move down
                  </DropdownMenuItem>
                  <div aria-hidden="true" className={MENU_RULE} />
                </>
              )}
              <DropdownMenuItem className={MENU_ITEM} onClick={() => ask("archive")}>
                <Archive className={MENU_ICON} aria-hidden="true" />
                Archive chats
              </DropdownMenuItem>
              <DropdownMenuItem
                className={cn(MENU_ITEM, "text-danger")}
                onClick={() => ask("delete")}
              >
                <Trash2 className="size-[15px]" aria-hidden="true" />
                Delete chats
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Link
            to={newSessionPath(folder.repository)}
            aria-label={`New session in ${folder.name}`}
            title={`New session in ${folder.name}`}
            data-testid="folder-new-session"
            className="flex size-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover-strong hover:text-text"
          >
            <Plus className="size-[15px]" aria-hidden="true" />
          </Link>
        </div>
      </div>

      {open ? (
        <div className="mt-0.5 space-y-0.5">
          {shown.map((session) => (
            <SessionRow
              key={session.sessionId}
              session={session}
              onTogglePin={onTogglePin}
              indented
            />
          ))}
          {folder.sessions.length > FOLDER_PAGE ? (
            <button
              type="button"
              onClick={() => setAll((value) => !value)}
              data-testid="folder-more"
              className="flex w-full items-center gap-2.5 rounded-md py-1.5 pr-2 pl-7 text-left text-[13px] text-faint transition-colors hover:bg-hover hover:text-text"
            >
              {/* The width of a row's status slot, so the words start where the titles do. */}
              <span aria-hidden="true" className="size-2 shrink-0" />
              {more > 0 ? `Show ${more} more` : "Show less"}
            </button>
          ) : null}
        </div>
      ) : null}

      <Dialog open={asking !== null} onOpenChange={(next) => ask(next ? asking : null)}>
        <DialogContent
          className="max-w-md"
          data-testid={asking === "delete" ? "delete-folder-dialog" : "archive-folder-dialog"}
        >
          <DialogHeader>
            <DialogTitle className="font-semibold text-[15px] text-text">
              {asking === "delete"
                ? `Delete ${count === 1 ? "the session" : `${count} sessions`} in ${folder.name}?`
                : `Archive ${count === 1 ? "the session" : `${count} sessions`} in ${folder.name}?`}
            </DialogTitle>
            <DialogDescription className="text-[13px] text-muted-foreground leading-6">
              {asking === "delete"
                ? deleteFolderCopy(count, folder.name)
                : archiveFolderCopy(count, folder.name, running)}
            </DialogDescription>
          </DialogHeader>
          {error === null ? null : (
            <p className={cn("mt-3 text-[12px]", TONE_TEXT_CLASS.danger)} role="alert">
              {error}
            </p>
          )}
          <DialogFooter className="mt-4 flex justify-end gap-2">
            <DialogClose className={ROW_ACTION}>Keep them</DialogClose>
            <button
              type="button"
              disabled={busy}
              onClick={() => asking !== null && void confirm(asking)}
              data-testid="folder-confirm"
              className={cn(
                asking === "delete" ? DANGER_ACTION : NEUTRAL_BUTTON,
                "px-3 py-1.5 text-[12px]",
              )}
            >
              {asking === "delete"
                ? busy
                  ? "Deleting…"
                  : "Delete chats"
                : busy
                  ? "Archiving…"
                  : "Archive chats"}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
