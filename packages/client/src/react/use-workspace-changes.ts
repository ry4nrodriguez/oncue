import { useCallback, useEffect, useRef, useState } from "react";
import {
  openWorkspaceSocket,
  type WorkspaceSocket,
  type WorkspaceSocketPlatform,
} from "../workspace-socket";

/**
 * Holds the session list's socket while `enabled`, and closes it otherwise and
 * on unmount, which is how signing out closes it. `key` names whose list it is;
 * a change opens a new socket. `live` says changes are being heard, so the
 * list's own timer can slow down.
 */
export function useWorkspaceChanges(input: {
  readonly key: string;
  readonly enabled: boolean;
  readonly platform: WorkspaceSocketPlatform;
  readonly onRead: () => void;
  readonly wantsSoon?: () => boolean;
}): { readonly live: boolean; readonly probe: () => void } {
  const { key, enabled } = input;
  // A ref, so an inline platform or callback does not reopen the socket on every render.
  const inputRef = useRef(input);
  inputRef.current = input;
  const socketRef = useRef<WorkspaceSocket | null>(null);
  const [live, setLive] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is a trigger, not an input.
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const socket = openWorkspaceSocket(inputRef.current.platform, {
      onLive: setLive,
      onRead: () => inputRef.current.onRead(),
      wantsSoon: () => inputRef.current.wantsSoon?.() ?? true,
    });
    socketRef.current = socket;
    return () => {
      socketRef.current = null;
      socket.close();
    };
  }, [key, enabled]);

  const probe = useCallback(() => socketRef.current?.probe(), []);
  return { live, probe };
}
