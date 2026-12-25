/**
 * Root's half of the live preview (record 02, "The preview port"). The
 * supervisor binds the tunnel's port before anything else runs and keeps it
 * for the sandbox's life, on the wildcards and on every specific local
 * address the kernel lets it bind beside them, so the agent can never listen
 * where Modal's tunnel delivers. Each connection is spliced, byte for byte, to the bridge's relay
 * on a Unix socket in the bridge's 0700 home. Root reads no byte as anything,
 * logs nothing about a connection, and keeps nothing per connection but its
 * two sockets. Node cannot pass a descriptor over a plain Unix socket, and a
 * listening socket held by two processes is accepted from by both, which is
 * why root splices instead of handing the port over.
 */

import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { PREVIEW_MAX_CONNECTIONS, PREVIEW_UNAVAILABLE_RESPONSE } from "./supervisor-protocol";

export interface PreviewHoldOptions {
  readonly port: number;
  /** The address the hold must bind; failing it fails the hold. */
  readonly required: string;
  /** Further addresses bound when the sandbox has them (IPv6), each IPv6-only. */
  readonly optional: readonly string[];
  /**
   * Each specific local address, tried after the wildcards: listened on when
   * the kernel lets it be bound beside them, counted as covered when it
   * refuses as in use, and any other failure fails the hold.
   */
  readonly specific?: readonly string[];
  /** Binds and listens on one address; a test passes its own to play another kernel. */
  readonly bind?: PreviewBind;
  readonly relaySocket: string;
  readonly maxConnections?: number;
  /** Opens the relay's socket; a test passes its own. */
  readonly connectRelay?: (path: string) => Socket;
}

export interface PreviewHold {
  /** The port actually bound, for a hold made on port 0 in a test. */
  readonly port: number;
  /** The addresses listened on, required one first. */
  readonly addresses: readonly string[];
  /** The specific addresses the kernel refused as already covered by a wildcard. */
  readonly covered: readonly string[];
  /** Connections spliced right now. */
  connections(): number;
  /** Tests only. The supervisor never closes its hold; the process's exit does. */
  closeForTests(): Promise<void>;
}

export type PreviewBind = (
  server: Server,
  host: string,
  port: number,
  ipv6Only: boolean,
) => Promise<number>;

// Node sets SO_REUSEADDR on every TCP listener and has no option to clear it,
// and Linux has no exclusive-bind option, so `exclusive` here only keeps a
// cluster from sharing the socket. Holding each specific address is what
// keeps another listener off them.
function listenOn(server: Server, host: string, port: number, ipv6Only: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    const failed = (error: Error): void => reject(error);
    server.once("error", failed);
    server.listen({ host, port, ipv6Only, exclusive: true }, () => {
      server.off("error", failed);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/**
 * What a failed bind on one specific address means once the wildcards are
 * held. Linux refuses it as in use, because the wildcard covers it. Modal's
 * runtime lets a socket with SO_REUSEADDR bind it beside the wildcard, which
 * the agent could do too; that bind succeeds and is listened on, so it never
 * reaches here. Anything else is a hold that cannot be trusted.
 */
export function specificBindOutcome(error: unknown): "covered" | "failed" {
  return typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === "EADDRINUSE"
    ? "covered"
    : "failed";
}

/**
 * Every address this machine answers on, as a listen host: IPv4 loopback
 * always, then each interface's addresses, a link-local IPv6 one with its
 * interface as the zone. Read once at start; an address added later is not held.
 */
export function localAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): readonly string[] {
  const found = new Set<string>(["127.0.0.1"]);
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      found.add(
        entry.family === "IPv6" && entry.scopeid !== 0 ? `${entry.address}%${name}` : entry.address,
      );
    }
  }
  return [...found];
}

/** How long a refused client may take to close after the 503. */
export const REFUSED_CLOSE_MS = 5_000;

/** Fixed bytes, then the rest of the request is read and dropped until the client closes. */
function refuse(client: Socket): void {
  client.end(PREVIEW_UNAVAILABLE_RESPONSE);
  client.resume();
  client.setTimeout(REFUSED_CLOSE_MS, () => client.destroy());
}

/**
 * One connection from the tunnel, joined to the relay. When the relay's
 * socket is absent or refuses, the client gets a fixed 503 and is closed.
 */
export function spliceToRelay(
  client: Socket,
  relaySocket: string,
  connectRelay: (path: string) => Socket,
  done: () => void,
): void {
  let relay: Socket;
  try {
    relay = connectRelay(relaySocket);
  } catch {
    client.on("error", () => {});
    client.once("close", done);
    refuse(client);
    return;
  }
  let joined = false;
  client.on("error", () => relay.destroy());
  client.once("close", () => {
    relay.destroy();
    done();
  });
  relay.once("connect", () => {
    joined = true;
    client.pipe(relay);
    relay.pipe(client);
  });
  // An error after the join is followed by `close`, which ends the client.
  relay.on("error", () => {
    if (!joined) {
      refuse(client);
    }
  });
  relay.once("close", () => {
    if (joined) {
      client.destroy();
    }
  });
}

export async function holdPreviewPort(options: PreviewHoldOptions): Promise<PreviewHold> {
  const max = options.maxConnections ?? PREVIEW_MAX_CONNECTIONS;
  const connectRelay = options.connectRelay ?? ((path: string) => connect(path));
  const bind = options.bind ?? listenOn;
  let open = 0;
  const onConnection = (client: Socket): void => {
    if (open >= max) {
      client.destroy();
      return;
    }
    open += 1;
    spliceToRelay(client, options.relaySocket, connectRelay, () => {
      open -= 1;
    });
  };
  const servers: Server[] = [];
  const required = createServer(onConnection);
  const port = await bind(required, options.required, options.port, false);
  servers.push(required);
  const addresses = [options.required];
  for (const host of options.optional) {
    const server = createServer(onConnection);
    try {
      await bind(server, host, port, true);
      servers.push(server);
      addresses.push(host);
    } catch {
      // The sandbox has no such address (no IPv6); the required bind covers IPv4.
      server.close();
    }
  }
  // A failure here leaves what is already bound held: no agent process starts
  // after a failed hold, and the port is never given back.
  const covered: string[] = [];
  for (const host of options.specific ?? []) {
    const server = createServer(onConnection);
    try {
      await bind(server, host, port, false);
      servers.push(server);
      addresses.push(host);
    } catch (error) {
      server.close();
      if (specificBindOutcome(error) === "failed") {
        throw error;
      }
      covered.push(host);
    }
  }
  return {
    port,
    addresses,
    covered,
    connections: () => open,
    closeForTests: () =>
      Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
            }),
        ),
      ).then(() => undefined),
  };
}
