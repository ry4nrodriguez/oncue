/**
 * The composer's add control: attach files, the
 * "Skip required checks" toggle, sent as a flag on the run command so the
 * object never reads the message text to learn it, and the session's outside
 * connections, each off until picked (record 06).
 */
import { SESSION_CONNECTION_COPY } from "@oncue/client";
import { Paperclip, Plug, Plus, ShieldOff } from "lucide-react";
import { type ComponentType, type RefObject, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuGroupLabel,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MENU_ROW, MenuRow } from "./composer-menu";

export interface AddChoice {
  readonly id: string;
  readonly label: string;
  readonly icon: ComponentType<{ className?: string }>;
}

export const ADD_CHOICES: readonly AddChoice[] = [
  { id: "files", label: "Upload from your computer", icon: Paperclip },
];

/** One connection the person may pick, already named for them. */
export interface AddMenuConnection {
  readonly connectionId: string;
  readonly label: string;
  readonly needsReconnect: boolean;
}

export interface AddMenuConnections {
  readonly rows: readonly AddMenuConnection[];
  readonly chosen: ReadonlySet<string>;
  readonly onToggle: (connectionId: string, on: boolean) => void;
  /** Why the last change did not take, shown beside the chips; null when it did. */
  readonly notice?: string | null;
  /** Home only, with a repository picked: whether new sessions there start with this choice. */
  readonly repositoryDefault?: {
    readonly on: boolean;
    readonly onChange: (on: boolean) => void;
  };
}

export interface AddMenuProps {
  readonly disabled?: boolean;
  readonly onChoose?: (id: string) => void;
  /** What the panel lines up with: the whole composer, not the button. */
  readonly anchorRef?: RefObject<HTMLElement | null>;
  /** A row at the foot of the anchor that the open panel covers. */
  readonly coverRef?: RefObject<HTMLElement | null>;
  /**
   * The next run skips its required checks and cannot end verified. Shown only
   * when the caller passes a handler.
   */
  readonly skipRequiredChecks?: boolean;
  readonly onSkipRequiredChecksChange?: (skip: boolean) => void;
  /** The session's outside connections; absent hides the group. */
  readonly connections?: AddMenuConnections;
}

export function AddMenu({
  disabled = false,
  onChoose,
  anchorRef,
  coverRef,
  skipRequiredChecks,
  onSkipRequiredChecksChange,
  connections,
}: AddMenuProps) {
  // Measured when the menu opens, not during render.
  const [cover, setCover] = useState(0);

  return (
    <DropdownMenu
      onOpenChange={(next) => {
        if (next) {
          setCover(coverRef?.current?.offsetHeight ?? 0);
        }
      }}
    >
      <DropdownMenuTrigger
        disabled={disabled}
        aria-label="Add"
        className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-hover hover:text-text disabled:opacity-60"
      >
        <Plus className="size-[18px]" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        // Negative, so the panel covers the strip.
        sideOffset={-cover}
        {...(anchorRef === undefined ? {} : { anchor: anchorRef })}
        className="w-[var(--anchor-width)] min-w-[320px] border-border bg-popover p-1.5 shadow-xl"
      >
        {ADD_CHOICES.map((choice) => (
          <DropdownMenuItem
            key={choice.id}
            className={MENU_ROW}
            onClick={() => onChoose?.(choice.id)}
          >
            <MenuRow
              label={choice.label}
              leading={
                <choice.icon className="size-[15px] shrink-0 text-muted-foreground" aria-hidden />
              }
            />
          </DropdownMenuItem>
        ))}
        {onSkipRequiredChecksChange === undefined ? null : (
          <DropdownMenuCheckboxItem
            checked={skipRequiredChecks ?? false}
            onCheckedChange={(checked) => onSkipRequiredChecksChange(checked)}
            // Base UI keeps a menu open after a checkbox by default; closing
            // reveals the chip the toggle just added.
            closeOnClick
            className={MENU_ROW}
          >
            <MenuRow
              label="Skip required checks"
              description="For the next message only"
              leading={
                <ShieldOff className="size-[15px] shrink-0 text-muted-foreground" aria-hidden />
              }
              trailing={skipRequiredChecks === true ? "On" : undefined}
            />
          </DropdownMenuCheckboxItem>
        )}
        {connections === undefined ? null : <ConnectionsGroup connections={connections} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ConnectionsGroup({ connections }: { readonly connections: AddMenuConnections }) {
  const icon = <Plug className="size-[15px] shrink-0 text-muted-foreground" aria-hidden />;
  return (
    <DropdownMenuGroup>
      <DropdownMenuGroupLabel className="mt-1 border-border border-t px-2.5 pt-2 pb-1 text-[12px] text-muted-foreground">
        {SESSION_CONNECTION_COPY.menuLabel}
      </DropdownMenuGroupLabel>
      {connections.rows.length === 0 ? (
        <p className="px-2.5 py-1.5 text-[13px] text-muted-foreground">
          {SESSION_CONNECTION_COPY.none}
        </p>
      ) : (
        connections.rows.map((row) => {
          const on = connections.chosen.has(row.connectionId);
          return (
            <DropdownMenuCheckboxItem
              key={row.connectionId}
              checked={on}
              onCheckedChange={(checked) => connections.onToggle(row.connectionId, checked)}
              className={MENU_ROW}
            >
              <MenuRow
                label={row.label}
                description={
                  row.needsReconnect
                    ? SESSION_CONNECTION_COPY.needsReconnect
                    : SESSION_CONNECTION_COPY.readOnly
                }
                leading={icon}
                trailing={on ? "On" : undefined}
              />
            </DropdownMenuCheckboxItem>
          );
        })
      )}
      {connections.repositoryDefault === undefined || connections.rows.length === 0 ? null : (
        <DropdownMenuCheckboxItem
          checked={connections.repositoryDefault.on}
          onCheckedChange={(checked) => connections.repositoryDefault?.onChange(checked)}
          className={MENU_ROW}
        >
          <MenuRow
            label={SESSION_CONNECTION_COPY.repositoryDefault}
            trailing={connections.repositoryDefault.on ? "On" : undefined}
          />
        </DropdownMenuCheckboxItem>
      )}
    </DropdownMenuGroup>
  );
}
