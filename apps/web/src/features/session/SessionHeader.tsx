import type { ConnectionState, SandboxPhase } from "@oncue/client";
import { List, PanelRight } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { ConnectionBadge } from "./ConnectionBadge";
import { PHASE_WORD } from "./SessionPanel";

const ICON_BUTTON =
  "flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-hover hover:text-text";

// The header shows the connection only when degraded, since that changes
// what a send will do (record 13).
const DEGRADED: ReadonlySet<ConnectionState> = new Set(["connecting", "reconnecting", "offline"]);

/** The sandbox states the side-panel button names: coming up, and up. */
const NAMED_PHASES: ReadonlySet<SandboxPhase> = new Set(["starting", "running"]);

/**
 * What the side-panel button is called: what a press does, then the sandbox's
 * state while it is coming up or up, then whether the owner's terminal is
 * open. The button carries no mark for the sandbox; the rail shows its state.
 */
export function panelToggleLabel(
  panelOpen: boolean,
  sandboxPhase: SandboxPhase,
  terminalOpen = false,
): string {
  const action = panelOpen ? "Close side panel" : "Open side panel";
  const label = NAMED_PHASES.has(sandboxPhase)
    ? `${action}. Sandbox ${PHASE_WORD[sandboxPhase].toLowerCase()}`
    : action;
  return terminalOpen ? `${label}. Terminal open` : label;
}

export function SessionHeader({
  connection,
  hasUnsentInput,
  railOpen,
  onToggleRail,
  panelOpen = false,
  onTogglePanel,
  menu = null,
  sandboxPhase = "none",
  terminalOpen = false,
}: {
  connection: ConnectionState;
  hasUnsentInput?: boolean;
  /** Whether the session rail is open; the list button opens and closes it. */
  railOpen: boolean;
  onToggleRail: () => void;
  /** Whether the side panel is open; the toggle mirrors the sidebar's on the left edge. */
  panelOpen?: boolean;
  onTogglePanel?: () => void;
  /** The session's name, which opens its options (archive, delete), at the header's left. */
  menu?: ReactNode;
  /** The sandbox's state, said in the toggle's name while it is coming up or up. */
  sandboxPhase?: SandboxPhase;
  /** Whether the owner's terminal is open, said in the toggle's name. */
  terminalOpen?: boolean;
}) {
  const toggleLabel = panelToggleLabel(panelOpen, sandboxPhase, terminalOpen);
  return (
    <header
      data-testid="session-header"
      // The rule under it runs the width of the session, and the rail's and the side panel's edges meet it.
      className="flex h-12 shrink-0 items-center justify-between gap-4 border-border border-b pr-3 pl-[52px]"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {menu}
        {DEGRADED.has(connection) ? (
          <ConnectionBadge state={connection} hasUnsentInput={hasUnsentInput ?? false} />
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          aria-label={railOpen ? "Close session details" : "Open session details"}
          title={railOpen ? "Close session details" : "Open session details"}
          aria-pressed={railOpen}
          onClick={onToggleRail}
          data-testid="rail-toggle"
          className={cn(ICON_BUTTON, railOpen ? "bg-hover text-text" : "")}
        >
          <List className="size-[18px]" aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label={toggleLabel}
          title={toggleLabel}
          aria-pressed={panelOpen}
          onClick={onTogglePanel}
          data-testid="panel-toggle"
          className={ICON_BUTTON}
        >
          <PanelRight className="size-[18px]" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
