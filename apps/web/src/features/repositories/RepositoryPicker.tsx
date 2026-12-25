/**
 * The composer's repository control, which also holds the branch. Closed, it
 * names the repository, and the branch only when it is not the usual one (a
 * new branch from the default); until one is chosen it says so, because a
 * session needs a repository. Open, it lists the repositories and, under a
 * chosen one, a single row for the branch that opens the branch choice in
 * place. The server never picks a repository for the user; the Worker still
 * refuses any repository that is not the caller's and verified, so this is
 * not a security boundary.
 *
 * A popover rather than a menu, because the branch choice holds a search
 * field. The repository rows keep a menu's roles and arrow keys.
 */

import type { ListBranchesResult, RepositorySummary } from "@oncue/client";
import { Check, ChevronLeft, ChevronRight, ChevronsUpDown, GitBranch } from "lucide-react";
import { useState } from "react";
import { GitHubMark } from "@/components/brand/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { MENU_ROW_PROPS, moveRowFocus } from "@/features/session/composer-menu";
import { cn } from "@/lib/utils";
import {
  type BranchChoice,
  BranchPanel,
  branchSummary,
  choiceLabel,
  isUsualBranch,
} from "./BranchPicker";

/** The branch choice the control holds, on Home, where a session has not started yet. */
export interface RepositoryBranch {
  readonly choice: BranchChoice;
  readonly onChange: (choice: BranchChoice) => void;
  /** The list read; tests pass their own. */
  readonly load?:
    | ((repositoryConnectionId: string, query: string) => Promise<ListBranchesResult>)
    | undefined;
}

export interface RepositoryPickerProps {
  readonly repositories: readonly RepositorySummary[];
  readonly selectedId: string | null;
  readonly onSelect: (repositoryConnectionId: string) => void;
  /** Present on Home: the branch is chosen inside this control. */
  readonly branch?: RepositoryBranch | undefined;
  readonly disabled?: boolean;
  /** Renders a static label: a session's repository cannot change once it exists (record 07). */
  readonly fixedLabel?: string | null;
}

/** What the control says when no repository is connected. */
const NO_REPOSITORY = "No repository";

/** What it says until one is chosen: a session needs a repository, and the user names it. */
export const NONE_SELECTED = "No repository selected";

/**
 * Below the control and nowhere else: a panel that grew, as it does when the
 * branch choice opens, stays where it was and scrolls rather than jumping above.
 */
const BELOW = { side: "none", align: "shift", fallbackAxisSide: "none" } as const;

/**
 * In the composer's bar the repository gives way first: it shrinks before the
 * branch does, down to a floor that still shows the start of its name.
 */
const CONTROL =
  "flex min-w-[min(5rem,27cqi)] shrink-[999] items-center gap-2 rounded-md px-2 py-1.5 text-[13px] transition-colors disabled:opacity-60 @max-[400px]/strip:gap-1.5 @max-[400px]/strip:px-1.5";

/** The owner and the repository's own name, split so a narrow bar can drop the owner. */
export function splitRepositoryName(fullName: string): readonly [owner: string, name: string] {
  const slash = fullName.lastIndexOf("/");
  return [fullName.slice(0, slash + 1), fullName.slice(slash + 1)];
}

/** The name, truncating; on a narrow bar the part after the slash alone. */
function RepositoryName({ fullName, className }: { fullName: string; className: string }) {
  const [owner, name] = splitRepositoryName(fullName);
  return (
    <span className={cn("min-w-0 truncate", className)}>
      <span className="@max-[560px]/strip:hidden">{owner}</span>
      {name}
    </span>
  );
}

const ROW =
  "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12.5px] text-text outline-none transition-colors hover:bg-hover focus-visible:bg-hover";

const HEADING = "px-2 pt-1 pb-0.5 text-[11.5px] text-muted-foreground";

function Tick({ shown }: { shown: boolean }) {
  return (
    <span className="flex size-3.5 shrink-0 items-center justify-center">
      {shown ? <Check className="size-3.5" aria-hidden="true" /> : null}
    </span>
  );
}

export function RepositoryPicker({
  repositories,
  selectedId,
  onSelect,
  branch,
  disabled = false,
  fixedLabel = null,
}: RepositoryPickerProps) {
  const [open, setOpen] = useState(false);
  // The branch choice replaces the list in place, and closing returns to the list.
  const [view, setView] = useState<"repositories" | "branch">("repositories");

  if (fixedLabel !== null) {
    return (
      // The title keeps the whole name within reach where the bar shows part of it.
      <span className={cn(CONTROL, "text-text")} title={fixedLabel}>
        <GitHubMark className="size-[15px] shrink-0 text-muted-foreground" />
        <RepositoryName fullName={fixedLabel} className="max-w-[260px]" />
      </span>
    );
  }

  // With nothing connected the control is inert rather than hidden, so it can
  // say why it is empty. The setup gate means only the dev harness reaches this.
  if (repositories.length === 0) {
    return (
      <span className={cn(CONTROL, "text-faint")}>
        <GitHubMark className="size-[15px] shrink-0" />
        <span className="min-w-0 truncate">{NO_REPOSITORY}</span>
      </span>
    );
  }

  const selected = repositories.find(
    (repository) => repository.repositoryConnectionId === selectedId,
  );
  // The branch is named on the closed control only when it is not the usual one.
  const unusual =
    selected !== undefined && branch !== undefined && !isUsualBranch(branch.choice)
      ? branch.choice
      : null;
  // However it closes, the next opening starts on the repository list.
  const openTo = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setView("repositories");
    }
  };
  const close = () => openTo(false);

  return (
    <Popover open={open} onOpenChange={openTo}>
      <PopoverTrigger
        disabled={disabled}
        data-testid="repository-picker"
        className={cn(
          CONTROL,
          "hover:bg-hover",
          selected === undefined ? "text-muted-foreground" : "text-text",
        )}
        aria-label={
          selected === undefined
            ? "Choose a repository"
            : unusual === null
              ? `Repository: ${selected.fullName}. Choose a different one`
              : `Repository: ${selected.fullName}. Branch: ${choiceLabel(unusual)}. Choose a different one`
        }
      >
        <GitHubMark className="size-[15px] shrink-0 text-muted-foreground" />
        {selected === undefined ? (
          <span className="min-w-0 truncate">{NONE_SELECTED}</span>
        ) : (
          <RepositoryName fullName={selected.fullName} className="max-w-[220px]" />
        )}
        {unusual === null ? null : (
          <span
            className="flex @max-[460px]/strip:hidden min-w-0 items-center gap-1 text-muted-foreground"
            data-testid="repository-picker-branch"
          >
            <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 max-w-[140px] truncate">
              {unusual.name ?? "pick a branch"}
            </span>
          </span>
        )}
        <ChevronsUpDown
          className="@max-[400px]/strip:hidden size-3.5 shrink-0 text-faint"
          aria-hidden="true"
        />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={8}
        collisionAvoidance={BELOW}
        // Capped to the room below, so on a short window the branch list scrolls inside it.
        className="flex max-h-[var(--available-height)] w-[272px] max-w-[calc(100vw-24px)] flex-col p-1"
        data-testid="repository-panel"
        onKeyDown={moveRowFocus}
      >
        {view === "branch" && selected !== undefined && branch !== undefined ? (
          <div className="flex min-h-0 flex-col p-0.5" data-testid="branch-picker-panel">
            <button
              type="button"
              onClick={() => setView("repositories")}
              data-testid="branch-back"
              className={cn(ROW, "mb-1 text-muted-foreground")}
            >
              <ChevronLeft className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">Branch for {selected.fullName}</span>
            </button>
            <BranchPanel
              repositoryConnectionId={selected.repositoryConnectionId}
              choice={branch.choice}
              onChange={branch.onChange}
              active={open}
              onPicked={close}
              load={branch.load}
            />
          </div>
        ) : (
          <>
            <p className={HEADING}>Repository</p>
            {/* A menu's roles: one choice, read out as one, with the arrow keys moving between rows. */}
            <div
              role="menu"
              aria-label="Repository"
              className="scroll-pill max-h-[228px] overflow-y-auto overscroll-contain"
            >
              {repositories.map((repository) => {
                const chosen =
                  repository.repositoryConnectionId === selected?.repositoryConnectionId;
                return (
                  <button
                    key={repository.repositoryConnectionId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={chosen}
                    onClick={() => {
                      onSelect(repository.repositoryConnectionId);
                      // With a branch to choose, the panel stays open on the row that offers it.
                      if (branch === undefined) {
                        close();
                      }
                    }}
                    className={ROW}
                    {...MENU_ROW_PROPS}
                  >
                    <GitHubMark className="size-[13px] shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{repository.fullName}</span>
                    <Tick shown={chosen} />
                  </button>
                );
              })}
            </div>
            {selected === undefined || branch === undefined ? null : (
              <div className="mt-1 border-border-soft border-t pt-1">
                <p className={HEADING}>Branch</p>
                <button
                  type="button"
                  onClick={() => setView("branch")}
                  data-testid="branch-picker"
                  aria-label={`Branch: ${choiceLabel(branch.choice)}. Choose a different one`}
                  className={ROW}
                  {...MENU_ROW_PROPS}
                >
                  <GitBranch
                    className="size-[13px] shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate" data-testid="branch-picker-label">
                    {branchSummary(branch.choice)}
                  </span>
                  <ChevronRight className="size-3.5 shrink-0 text-faint" aria-hidden="true" />
                </button>
              </div>
            )}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
