import { useCommands as useCommandsWith } from "@oncue/client/react";
import type { SessionView } from "@oncue/protocol";
import { browserIds, browserTimers } from "@/lib/platform";

const BROWSER = { timers: browserTimers, newId: browserIds };

/** The client package's command follower with the browser's timers and ids. */
export function useCommands(
  commands: SessionView["commands"],
  sendCommand: Parameters<typeof useCommandsWith>[1],
  cancelQueued: (commandId: string) => boolean,
) {
  return useCommandsWith(commands, sendCommand, cancelQueued, BROWSER);
}
