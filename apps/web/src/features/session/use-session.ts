import type { SessionConnection } from "@oncue/client";
import { useSession as useSessionWith } from "@oncue/client/react";
import { browserNetwork, browserSocket, browserTimers } from "@/lib/platform";

/** Opens the session's socket; a test passes a fake. */
export type SocketFactory = (url: string) => WebSocket;

/**
 * The session socket in the browser: the client package's hook with the
 * browser's WebSocket, timers, and online signal, against this page's origin
 * unless told another.
 */
export function useSession(
  sessionId: string | null,
  options: { createSocket?: SocketFactory; origin?: string } = {},
): SessionConnection {
  return useSessionWith(sessionId, {
    createSocket: options.createSocket ?? browserSocket,
    origin: options.origin ?? window.location.origin,
    timers: browserTimers,
    network: browserNetwork,
  });
}
