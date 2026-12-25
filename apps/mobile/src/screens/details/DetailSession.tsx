/**
 * What every session-details screen reads: the session's view, kept live by
 * the socket exactly as the session screen keeps it (the saved log first,
 * then the socket from where it ends), its commands bound to the send-once
 * ledger, the terminal's frames, and the session's list row for what the
 * view does not carry (its repository, branch mode, and archived state).
 * Each detail opens its own socket from the saved log's end, so a sheet over
 * the session asks the server only for what the log lacks.
 */
import type {
  ConnectionState,
  HeldEvent,
  SessionListRow,
  SideChannel,
  SocketFactory,
  TerminalChannel,
} from "@oncue/client";
import { useSession } from "@oncue/client/react";
import type { SessionView } from "@oncue/protocol";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { phoneIds } from "../../actions/ids";
import { type SessionActions, useSessionActions } from "../../actions/use-session-actions";
import { EmptyState } from "../../components/common";
import { phoneTimers } from "../../platform/ports";
import { type Services, useAuthState, useServices } from "../../services";
import { phoneSessionPlatform } from "../SessionScreen";

export type SessionDetail = {
  readonly sessionId: string;
  readonly view: SessionView;
  readonly connection: ConnectionState;
  readonly actions: SessionActions;
  readonly terminal: TerminalChannel;
  /** The side chats' frames on this socket. */
  readonly side: SideChannel;
  /** The session as the last list read had it; null when the list has not held it. */
  readonly row: SessionListRow | null;
};

type Saved = { readonly seed: readonly HeldEvent[]; readonly row: SessionListRow | null };

/** The saved log and list row; a store that cannot be read is an empty one. */
async function readSaved(services: Services, sessionId: string): Promise<Saved> {
  const [seed, rows] = await Promise.all([
    services.cache.readEvents(sessionId).catch(() => []),
    services.cache.readSessions().catch(() => null),
  ]);
  return { seed, row: rows?.find((row) => row.sessionId === sessionId) ?? null };
}

const ACTION_PLATFORM = { timers: phoneTimers, newId: phoneIds };

function Live(props: {
  readonly services: Services;
  readonly sessionId: string;
  readonly saved: Saved;
  readonly createSocket: SocketFactory | undefined;
  readonly children: (detail: SessionDetail) => ReactNode;
}) {
  const { services, sessionId, saved, createSocket } = props;
  const platform = useMemo(
    () => phoneSessionPlatform(services, sessionId, saved.seed, createSocket),
    [services, sessionId, saved.seed, createSocket],
  );
  const session = useSession(sessionId, platform);
  const actions = useSessionActions(session, ACTION_PLATFORM);
  if (session.denied) {
    return (
      <EmptyState
        title="This session isn't available"
        sentence="It may have been deleted, or it belongs to another account."
      />
    );
  }
  return props.children({
    sessionId,
    view: session.view,
    connection: session.connection,
    actions,
    terminal: session.terminal,
    side: session.side,
    row: saved.row,
  });
}

/** `createSocket` is for tests; the app dials React Native's WebSocket. */
export function DetailSession(props: {
  readonly sessionId: string;
  readonly createSocket?: SocketFactory;
  readonly children: (detail: SessionDetail) => ReactNode;
}) {
  const services = useServices();
  // As on the session screen, the saved log waits until sign-in is confirmed.
  const confirmed = useAuthState(services.auth) === "signed_in";
  const [saved, setSaved] = useState<Saved | null>(null);
  useEffect(() => {
    if (!confirmed) {
      return;
    }
    let current = true;
    setSaved(null);
    void readSaved(services, props.sessionId).then((next) => {
      if (current) {
        setSaved(next);
      }
    });
    return () => {
      current = false;
    };
  }, [services, props.sessionId, confirmed]);
  if (saved === null) {
    return null;
  }
  return (
    <Live
      services={services}
      sessionId={props.sessionId}
      saved={saved}
      createSocket={props.createSocket}
    >
      {props.children}
    </Live>
  );
}
