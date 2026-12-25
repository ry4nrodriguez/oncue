/**
 * The sidebar's filter menu: which sections show, and how folders and the
 * sessions inside them are ordered. One setting per level applies to every
 * folder. Choices are saved to the owner's account (`sidebar-preferences.ts`).
 */

import type { FolderSort, SessionSort, SidebarPreferences } from "@oncue/client";
import { Check, ListFilter } from "lucide-react";
import { useId } from "react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuRadioItemIndicator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useSidebarMenu } from "./sidebar-menu";
import type { UpdateSidebarPreferences } from "./sidebar-preferences";

export const FOLDER_SORT_LABELS: Record<FolderSort, string> = {
  manual: "Your order",
  last_active: "Last active",
  name: "Name",
};

export const SESSION_SORT_LABELS: Record<SessionSort, string> = {
  last_active: "Last active",
  newest: "Newest first",
  name: "Name",
};

const ROW =
  "flex items-center gap-2 px-2.5 py-1.5 text-[13px] text-text data-[highlighted]:bg-hover";
const HEADING = "px-2.5 pt-1.5 pb-0.5 text-[11.5px] text-muted-foreground";
const RULE = "mx-1 my-1 border-border-soft border-t";

function Tick({ shown }: { shown: boolean }) {
  return (
    <span className="ml-auto flex size-3.5 shrink-0 items-center justify-center">
      {shown ? <Check className="size-3.5" aria-hidden="true" /> : null}
    </span>
  );
}

export function SidebarFilter({
  preferences,
  onChange,
}: {
  preferences: SidebarPreferences;
  onChange: UpdateSidebarPreferences;
}) {
  const menu = useSidebarMenu();
  const showId = useId();
  const foldersId = useId();
  const sessionsId = useId();
  return (
    <DropdownMenu {...menu.rootProps}>
      <DropdownMenuTrigger
        {...menu.triggerProps}
        aria-label="Filter and sort the sidebar"
        title="Filter and sort"
        data-testid="sidebar-filter"
        className="flex size-7 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-text data-[popup-open]:bg-hover data-[popup-open]:text-text"
      >
        <ListFilter className="size-[15px]" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        {...menu.contentProps}
        align="start"
        className="w-[208px] border-border bg-popover p-1.5 shadow-xl"
        data-testid="sidebar-filter-menu"
      >
        <p id={showId} className={HEADING}>
          Show
        </p>
        {/* Each stays open after a choice, so several can be set in one visit. */}
        <DropdownMenuCheckboxItem
          checked={preferences.showWorking}
          onCheckedChange={(checked) =>
            onChange((current) => ({ ...current, showWorking: checked }))
          }
          className={ROW}
          data-testid="filter-show-working"
        >
          Working
          <Tick shown={preferences.showWorking} />
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={preferences.showArchived}
          onCheckedChange={(checked) =>
            onChange((current) => ({ ...current, showArchived: checked }))
          }
          className={ROW}
          data-testid="filter-show-archived"
        >
          Archived
          <Tick shown={preferences.showArchived} />
        </DropdownMenuCheckboxItem>

        <div aria-hidden="true" className={RULE} />
        <p id={foldersId} className={HEADING}>
          Sort repositories by
        </p>
        <DropdownMenuRadioGroup
          aria-labelledby={foldersId}
          value={preferences.folderSort}
          onValueChange={(value) =>
            onChange((current) => ({ ...current, folderSort: value as FolderSort }))
          }
        >
          {(Object.keys(FOLDER_SORT_LABELS) as FolderSort[]).map((sort) => (
            <DropdownMenuRadioItem
              key={sort}
              value={sort}
              closeOnClick={false}
              className={ROW}
              data-testid={`filter-folder-sort-${sort}`}
            >
              {FOLDER_SORT_LABELS[sort]}
              <span className="ml-auto flex size-3.5 shrink-0 items-center justify-center">
                <DropdownMenuRadioItemIndicator>
                  <Check className="size-3.5" aria-hidden="true" />
                </DropdownMenuRadioItemIndicator>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>

        <div aria-hidden="true" className={RULE} />
        <p id={sessionsId} className={HEADING}>
          Sort sessions by
        </p>
        <DropdownMenuRadioGroup
          aria-labelledby={sessionsId}
          value={preferences.sessionSort}
          onValueChange={(value) =>
            onChange((current) => ({ ...current, sessionSort: value as SessionSort }))
          }
        >
          {(Object.keys(SESSION_SORT_LABELS) as SessionSort[]).map((sort) => (
            <DropdownMenuRadioItem
              key={sort}
              value={sort}
              closeOnClick={false}
              className={ROW}
              data-testid={`filter-session-sort-${sort}`}
            >
              {SESSION_SORT_LABELS[sort]}
              <span className="ml-auto flex size-3.5 shrink-0 items-center justify-center">
                <DropdownMenuRadioItemIndicator>
                  <Check className="size-3.5" aria-hidden="true" />
                </DropdownMenuRadioItemIndicator>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
