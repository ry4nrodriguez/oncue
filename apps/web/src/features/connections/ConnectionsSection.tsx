/**
 * Settings, Connections: the outside tools a session may use. Each offered
 * provider is one row with its mark, its connection, and Connect or the
 * connection's own actions. Sign-in leaves for the vendor's
 * page and comes back here with the Worker's answer in the fragment, which
 * this screen clears from the address at once and then finishes.
 *
 * No session uses a connection until a person picks it for that session.
 */

import {
  readSignInReturn,
  reconnectByText,
  reconnectSoon,
  type StartToolConnectionResult,
  TOOL_CONNECTION_COPY,
  type ToolConnectionProvider,
  type ToolConnectionRow,
} from "@oncue/client";
import { Plug } from "lucide-react";
import { type ComponentType, useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { NotionMark } from "@/components/brand/icons";
import { DANGER_ACTION, GROUP, NEUTRAL_BUTTON, ROW_ACTION } from "@/components/ui/button-classes";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  disconnectToolConnection,
  finishToolConnection,
  listToolConnections,
  startToolConnection,
  testToolConnection,
} from "@/lib/api/tool-connections";
import { cn } from "@/lib/utils";

type LoadStatus = "loading" | "loaded" | "denied" | "unreachable";

interface Notice {
  readonly tone: "danger" | "plain";
  readonly text: string;
}

const PRIMARY = cn(NEUTRAL_BUTTON, "shrink-0 px-3 py-1.5 text-[12px]");

/** The mark beside a connection: OnCue's service tile for one it knows, a plug otherwise. */
const PROVIDER_MARK: Readonly<Record<string, ComponentType<{ className?: string }>>> = {
  notion: NotionMark,
};

function ProviderMark({ id }: { id: string }) {
  const Mark = PROVIDER_MARK[id] ?? Plug;
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border-soft bg-panel">
      <Mark className="size-[18px] text-text" />
    </span>
  );
}

const PENDING_KEY = "oncue.connections.pending";

/**
 * Which provider the person left to sign in to, so the page can name it when
 * they come back. A convenience only: storage may be blocked, and the page
 * then says "the service".
 */
function rememberPendingProvider(id: string): void {
  try {
    window.sessionStorage.setItem(PENDING_KEY, id);
  } catch {
    // Blocked storage costs only the name in one sentence.
  }
}

function takePendingProvider(): string | null {
  try {
    const id = window.sessionStorage.getItem(PENDING_KEY);
    window.sessionStorage.removeItem(PENDING_KEY);
    return id;
  } catch {
    return null;
  }
}

/** The provider's name, or the id when this build does not list it. */
function nameOf(providers: readonly ToolConnectionProvider[], id: string): string {
  return providers.find((provider) => provider.id === id)?.name ?? id;
}

function startFailureText(result: StartToolConnectionResult, name: string): string {
  if (result.kind === "denied") {
    return TOOL_CONNECTION_COPY.denied;
  }
  if (result.kind !== "failed") {
    return TOOL_CONNECTION_COPY.unreachable;
  }
  switch (result.reason) {
    case "not_offered":
      return TOOL_CONNECTION_COPY.notOffered(name);
    case "not_found":
    case "bad_return":
      return TOOL_CONNECTION_COPY.ended;
    case "vendor_unreachable":
      return TOOL_CONNECTION_COPY.vendorUnreachable(name);
    case "vendor_refused":
      return TOOL_CONNECTION_COPY.vendorRefused(name);
  }
}

export interface ConnectionsSectionProps {
  /** Leaves for the vendor's sign-in page; a test passes a spy. */
  readonly leaveFor?: (url: string) => void;
  /** The clock for "reconnect soon"; a test passes a fixed one. */
  readonly now?: () => Date;
}

export function ConnectionsSection({
  leaveFor = (url) => window.location.assign(url),
  now = () => new Date(),
}: ConnectionsSectionProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const [status, setStatus] = useState<LoadStatus>("loading");
  const [providers, setProviders] = useState<readonly ToolConnectionProvider[]>([]);
  const [connections, setConnections] = useState<readonly ToolConnectionRow[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState<ToolConnectionRow | null>(null);
  const [disconnectFailed, setDisconnectFailed] = useState(false);
  // The finish value is single-use; a second render must not spend it again.
  const handledReturn = useRef<string | null>(null);
  const latestLoad = useRef(0);

  /**
   * Reads the list and returns its providers, for naming one after a sign-in.
   * Only the newest read shows: an older one answering late would bring back
   * a row a later read had already seen removed.
   */
  const load = useCallback(async (): Promise<readonly ToolConnectionProvider[]> => {
    latestLoad.current += 1;
    const mine = latestLoad.current;
    const result = await listToolConnections();
    if (mine !== latestLoad.current) {
      return result.kind === "read" ? result.providers : [];
    }
    if (result.kind === "read") {
      setProviders(result.providers);
      setConnections(result.connections);
      setStatus("loaded");
      return result.providers;
    }
    setStatus(result.kind);
    return [];
  }, []);

  useEffect(() => {
    const hash = location.hash.replace(/^#/, "");
    const answer = readSignInReturn(new URLSearchParams(hash));
    if (answer === null) {
      void load();
      return;
    }
    if (handledReturn.current === hash) {
      return;
    }
    handledReturn.current = hash;
    // The finish value must not stay in the address bar or the history.
    navigate(location.pathname, { replace: true });
    const pendingId = takePendingProvider();
    const named = (list: readonly ToolConnectionProvider[], id: string | null) =>
      id === null ? "The service" : nameOf(list, id);
    if (answer.kind !== "finish") {
      void load().then((list) => {
        setNotice({
          tone: "danger",
          text:
            answer.kind === "declined"
              ? TOOL_CONNECTION_COPY.declined(named(list, pendingId))
              : TOOL_CONNECTION_COPY.ended,
        });
      });
      return;
    }
    void finishToolConnection(answer.flow, answer.finish).then(async (result) => {
      const list = await load();
      if (result.kind === "connected") {
        setNotice({ tone: "plain", text: `${named(list, result.connection.provider)} connected.` });
        return;
      }
      const name = named(list, pendingId);
      const text = {
        ended: TOOL_CONNECTION_COPY.ended,
        refused: TOOL_CONNECTION_COPY.refused(name),
        vendor_unreachable: TOOL_CONNECTION_COPY.vendorUnreachable(name),
        conflict: TOOL_CONNECTION_COPY.conflict(pendingId === null ? "service" : name),
        denied: TOOL_CONNECTION_COPY.denied,
        unreachable: TOOL_CONNECTION_COPY.unreachable,
      }[result.kind];
      setNotice({ tone: "danger", text });
    });
  }, [location.hash, location.pathname, navigate, load]);

  async function connect(provider: ToolConnectionProvider, reconnects: string | null) {
    setBusy(reconnects ?? provider.id);
    setNotice(null);
    const result = await startToolConnection(provider.id, reconnects);
    if (result.kind === "started") {
      rememberPendingProvider(provider.id);
      leaveFor(result.authorizeUrl);
      return;
    }
    setBusy(null);
    setNotice({ tone: "danger", text: startFailureText(result, provider.name) });
  }

  async function test(connection: ToolConnectionRow) {
    const name = nameOf(providers, connection.provider);
    setBusy(connection.connectionId);
    setNotice(null);
    const result = await testToolConnection(connection.connectionId);
    setBusy(null);
    if (result.kind === "ok") {
      setNotice({
        tone: result.missing.length === 0 ? "plain" : "danger",
        text:
          result.missing.length === 0
            ? TOOL_CONNECTION_COPY.testOk(name)
            : TOOL_CONNECTION_COPY.testMissing(name, result.missing),
      });
      return;
    }
    const text = {
      not_found: TOOL_CONNECTION_COPY.ended,
      reauth_required: TOOL_CONNECTION_COPY.reauth(name),
      vendor_unreachable: TOOL_CONNECTION_COPY.vendorUnreachable(name),
      denied: TOOL_CONNECTION_COPY.denied,
      unreachable: TOOL_CONNECTION_COPY.unreachable,
    }[result.kind];
    setNotice({ tone: "danger", text });
    await load();
  }

  async function confirmDisconnect() {
    if (disconnecting === null) {
      return;
    }
    const target = disconnecting;
    const provider = providers.find((item) => item.id === target.provider);
    const name = provider?.name ?? target.provider;
    setBusy(target.connectionId);
    setDisconnectFailed(false);
    const result = await disconnectToolConnection(target.connectionId);
    setBusy(null);
    if (result.kind === "disconnected" || result.kind === "not_found") {
      setDisconnecting(null);
      const words = TOOL_CONNECTION_COPY.disconnected;
      setNotice(
        result.kind === "not_found"
          ? { tone: "plain", text: "That connection was already removed." }
          : result.vendor === "unconfirmed"
            ? { tone: "danger", text: words.unconfirmed(name, provider?.removeAccessHint ?? "") }
            : { tone: "plain", text: words[result.vendor](name) },
      );
      await load();
      return;
    }
    setDisconnectFailed(true);
  }

  return (
    <div className="h-full overflow-y-auto px-8 pt-12 pb-10">
      <div className="mx-auto max-w-[720px]">
        <h1 className="font-semibold text-[20px] text-text tracking-tight">Connections</h1>

        {notice === null ? null : (
          <p
            role={notice.tone === "danger" ? "alert" : "status"}
            className={cn(
              "mt-4 text-[13px]",
              notice.tone === "danger" ? "text-danger" : "text-muted-foreground",
            )}
          >
            {notice.text}
          </p>
        )}

        {status === "loading" ? (
          <p className="mt-6 text-[13px] text-muted-foreground">Loading your connections…</p>
        ) : null}
        {status === "denied" ? (
          <p className="mt-6 text-[13px] text-danger">{TOOL_CONNECTION_COPY.denied}</p>
        ) : null}
        {status === "unreachable" ? (
          <p className="mt-6 text-[13px] text-danger">
            OnCue couldn't load your connections. Try again in a moment.
          </p>
        ) : null}

        {status === "loaded" && providers.length === 0 && connections.length === 0 ? (
          <p className="mt-6 text-[13px] text-muted-foreground">No connections are offered.</p>
        ) : null}

        {status === "loaded" && (providers.length > 0 || connections.length > 0) ? (
          <div className={cn(GROUP, "mt-6 divide-y divide-border")}>
            {providers.map((provider) => (
              <ProviderRows
                key={provider.id}
                provider={provider}
                connections={connections.filter((row) => row.provider === provider.id)}
                busy={busy}
                now={now()}
                onConnect={(reconnects) => void connect(provider, reconnects)}
                onTest={(row) => void test(row)}
                onDisconnect={(row) => {
                  setDisconnectFailed(false);
                  setDisconnecting(row);
                }}
              />
            ))}
            {connections
              .filter((row) => !providers.some((provider) => provider.id === row.provider))
              .map((row) => (
                <div key={row.connectionId} className="flex items-center gap-3 px-4 py-3">
                  <ProviderMark id={row.provider} />
                  <p className="min-w-0 flex-1 text-[13px] text-text">
                    {row.provider}: {TOOL_CONNECTION_COPY.unavailable(row.provider)}
                  </p>
                  <button
                    type="button"
                    className={ROW_ACTION}
                    onClick={() => {
                      setDisconnectFailed(false);
                      setDisconnecting(row);
                    }}
                  >
                    Disconnect
                  </button>
                </div>
              ))}
          </div>
        ) : null}
      </div>

      <Dialog
        open={disconnecting !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) {
            setDisconnecting(null);
          }
        }}
      >
        <DialogContent data-testid="disconnect-dialog" className="max-w-md border-border bg-canvas">
          <DialogTitle className="text-[16px] text-text">
            Disconnect {disconnecting === null ? "" : nameOf(providers, disconnecting.provider)}?
          </DialogTitle>
          <DialogDescription className="mt-2 text-[13px] text-muted-foreground leading-6">
            Sessions stop reaching it at once.
          </DialogDescription>
          {disconnectFailed ? (
            <p role="alert" className="mt-2 text-[13px] text-danger">
              That connection could not be disconnected. Try again in a moment.
            </p>
          ) : null}
          <DialogFooter className="mt-5">
            <button
              type="button"
              onClick={() => setDisconnecting(null)}
              disabled={busy !== null}
              className={ROW_ACTION}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void confirmDisconnect()}
              disabled={busy !== null}
              className={cn(DANGER_ACTION, "px-3 py-1.5 text-[12px]")}
            >
              {busy !== null ? "Disconnecting…" : "Disconnect"}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ProviderRows({
  provider,
  connections,
  busy,
  now,
  onConnect,
  onTest,
  onDisconnect,
}: {
  readonly provider: ToolConnectionProvider;
  readonly connections: readonly ToolConnectionRow[];
  readonly busy: string | null;
  readonly now: Date;
  readonly onConnect: (reconnects: string | null) => void;
  readonly onTest: (row: ToolConnectionRow) => void;
  readonly onDisconnect: (row: ToolConnectionRow) => void;
}) {
  if (connections.length === 0) {
    return (
      <section aria-label={provider.name} className="flex items-center gap-3 px-4 py-3">
        <ProviderMark id={provider.id} />
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] text-text">{provider.name}</h2>
          <p className="text-[12px] text-faint">Not connected</p>
        </div>
        <button
          type="button"
          className={PRIMARY}
          disabled={busy !== null}
          onClick={() => onConnect(null)}
        >
          {busy === provider.id ? "Opening…" : "Connect"}
        </button>
      </section>
    );
  }
  return (
    <section aria-label={provider.name} className="divide-y divide-border">
      {connections.map((row) => (
        <ConnectionRowView
          key={row.connectionId}
          id={provider.id}
          name={provider.name}
          row={row}
          busy={busy}
          now={now}
          onReconnect={() => onConnect(row.connectionId)}
          onTest={() => onTest(row)}
          onDisconnect={() => onDisconnect(row)}
        />
      ))}
    </section>
  );
}

function ConnectionRowView({
  id,
  name,
  row,
  busy,
  now,
  onReconnect,
  onTest,
  onDisconnect,
}: {
  readonly id: string;
  readonly name: string;
  readonly row: ToolConnectionRow;
  readonly busy: string | null;
  readonly now: Date;
  readonly onReconnect: () => void;
  readonly onTest: () => void;
  readonly onDisconnect: () => void;
}) {
  const label = row.outsideWorkspaceName ?? `${name} workspace`;
  const needsReconnect = row.status === "reauth_required";
  const soon = !needsReconnect && reconnectSoon(row.reconnectBy, now);
  const details = [
    label,
    row.reconnectBy === null ? null : reconnectByText(row.reconnectBy),
  ].filter((part): part is string => part !== null);
  const working = busy === row.connectionId;
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <ProviderMark id={id} />
      <div className="min-w-0 flex-1">
        <h2 className="text-[13px] text-text">{name}</h2>
        <p className="truncate text-[12px] text-faint">{details.join(" · ")}</p>
        {needsReconnect ? (
          <p className="text-[12px] text-danger">{TOOL_CONNECTION_COPY.reauth(name)}</p>
        ) : null}
        {soon ? (
          <p className="text-[12px] text-danger">Sign-in ends soon. Reconnect to keep it.</p>
        ) : null}
        {row.available ? null : (
          <p className="text-[12px] text-danger">{TOOL_CONNECTION_COPY.unavailable(name)}</p>
        )}
      </div>
      {row.available && !needsReconnect ? (
        <button
          type="button"
          className={ROW_ACTION}
          disabled={busy !== null}
          onClick={onTest}
          aria-label={`Test the ${name} connection ${label}`}
        >
          {working ? "Testing…" : "Test"}
        </button>
      ) : null}
      {row.available ? (
        <button
          type="button"
          className={needsReconnect ? PRIMARY : ROW_ACTION}
          disabled={busy !== null}
          onClick={onReconnect}
          aria-label={`Reconnect the ${name} connection ${label}`}
        >
          Reconnect
        </button>
      ) : null}
      <button
        type="button"
        className={ROW_ACTION}
        disabled={busy !== null}
        onClick={onDisconnect}
        aria-label={`Disconnect the ${name} connection ${label}`}
      >
        Disconnect
      </button>
    </div>
  );
}
