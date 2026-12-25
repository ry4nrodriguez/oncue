/**
 * What the agent's browser may reach (record 09, "The agent's browser").
 * Chromium sends every connection, loopback included, through the small proxy
 * here, which decides on the address a name resolves to and then connects to
 * that same address, so a redirect, a script, or a name that resolves to
 * loopback is judged like a typed address.
 *
 * Loopback is the session's own app, so it is allowed from port 1024 up,
 * except OnCue's own listeners. Private, link-local, and metadata addresses
 * are refused here as well as by Modal, and everything else is left to the
 * session's network policy, which Modal enforces on the whole container. The
 * gate stops pages, not a Chromium an exploit has taken over: that one could
 * open sockets itself, which is why the listeners check their callers too.
 */

import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { type AddressInfo, BlockList, connect, isIP, type Socket } from "node:net";
import { pipeline } from "node:stream";

export type GateRefusal =
  | "oncue_port"
  | "low_loopback_port"
  | "private_address"
  | "oncue_origin"
  | "unresolved";

export type GateDecision =
  | { readonly allow: true; readonly address: string }
  | { readonly allow: false; readonly reason: GateRefusal };

export interface GateRules {
  /** OnCue's fixed loopback ports and every port the bridge listens on, pushed as they change. */
  readonly oncuePorts: ReadonlySet<number>;
  /** Host names never reached, lower-cased: OnCue's own public origin. */
  readonly refusedHosts: ReadonlySet<string>;
}

/** The first port an app may use on loopback; below it are system services. */
export const FIRST_APP_PORT = 1024;

/**
 * On the gate's own refusal page for a plain `http` request, so the host can
 * tell a refused open from a page that answered 403 itself.
 */
export const GATE_REFUSED_HEADER = "x-oncue-browser-refused";

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");

/**
 * Never reached from the browser: private ranges, link-local (the metadata
 * address), and what is not an endpoint. One list per family, because a
 * `BlockList` also matches an IPv4 address against IPv6 rules such as `::/96`.
 */
const REFUSED_V4 = new BlockList();
const REFUSED_V6 = new BlockList();
for (const [network, prefix] of [
  // "This network": 0.0.0.0 reaches loopback on Linux.
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  REFUSED_V4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  // IPv4-compatible addresses (`::a.b.c.d`), unspecified included; `::1` is
  // checked as loopback first.
  ["::", 96],
  // A mapped address `unmapped` could not read, in a form nothing should send.
  ["::ffff:0:0", 96],
  ["::ffff:0:0:0", 96],
  ["100::", 64],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  // NAT64 and 6to4 embed an IPv4 address this list would otherwise not see.
  ["64:ff9b::", 96],
  ["2002::", 16],
] as const) {
  REFUSED_V6.addSubnet(network, prefix, "ipv6");
}

/** An IPv6 literal in its one compressed form, so every spelling meets the same rules. */
function canonical(address: string): string {
  const lower = address.toLowerCase();
  if (isIP(lower) !== 6 || lower.includes("%")) {
    return lower;
  }
  return new URL(`http://[${lower}]/`).hostname.replace(/^\[|\]$/g, "");
}

/** An IPv4-mapped IPv6 address as its IPv4 form, so it meets the IPv4 rules; any other literal in its canonical form. */
export function unmapped(address: string): string {
  // The canonical form spells a mapped address in hex, `::ffff:7f00:1`.
  const lower = canonical(address);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex !== null) {
    const high = Number.parseInt(hex[1] as string, 16);
    const low = Number.parseInt(hex[2] as string, 16);
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return lower;
}

export type AddressClass = "loopback" | "refused" | "public";

/** What an address literal is to the gate. Anything that is not an address is refused. */
export function addressClass(address: string): AddressClass {
  const plain = unmapped(address);
  const family = isIP(plain);
  // A zone names an interface, which only a link-local address has.
  if (family === 0 || plain.includes("%")) {
    return "refused";
  }
  if (family === 4) {
    if (LOOPBACK.check(plain, "ipv4")) {
      return "loopback";
    }
    return REFUSED_V4.check(plain, "ipv4") ? "refused" : "public";
  }
  if (plain === "::1") {
    return "loopback";
  }
  return REFUSED_V6.check(plain, "ipv6") ? "refused" : "public";
}

/**
 * The gate's decision for a connection to `host:port`, given every address the
 * name resolved to. Every one must pass, and the first is the one connected to.
 */
export function gateDecision(
  host: string,
  port: number,
  addresses: readonly string[],
  rules: GateRules,
): GateDecision {
  if (rules.refusedHosts.has(host.toLowerCase().replace(/\.$/, ""))) {
    return { allow: false, reason: "oncue_origin" };
  }
  if (addresses.length === 0) {
    return { allow: false, reason: "unresolved" };
  }
  for (const address of addresses) {
    const kind = addressClass(address);
    if (kind === "refused") {
      return { allow: false, reason: "private_address" };
    }
    if (kind === "loopback") {
      if (port < FIRST_APP_PORT) {
        return { allow: false, reason: "low_loopback_port" };
      }
      if (rules.oncuePorts.has(port)) {
        return { allow: false, reason: "oncue_port" };
      }
    }
  }
  return { allow: true, address: unmapped(addresses[0] as string) };
}

/** One sentence the tool hands the model about a refused host. */
export function refusalSentence(host: string, port: number, reason: GateRefusal): string {
  const where = `${host}:${port}`;
  switch (reason) {
    case "oncue_port":
      return `OnCue's browser does not open ${where}: that port is one of OnCue's own.`;
    case "low_loopback_port":
      return `OnCue's browser does not open ${where}: on this machine only ports from ${FIRST_APP_PORT} up are the app's.`;
    case "private_address":
      return `OnCue's browser does not open ${where}: it is a private, link-local, or reserved address.`;
    case "oncue_origin":
      return `OnCue's browser does not open ${host}: it is OnCue itself.`;
    case "unresolved":
      return `OnCue's browser could not find ${host}.`;
  }
}

/** Host names that mean this machine without a lookup. */
const LOOPBACK_NAMES = new Set(["localhost", "localhost."]);

/** Whether a URL's host is this machine by name or literal; such a page may be plain `http`. */
export function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    LOOPBACK_NAMES.has(bare) || bare.endsWith(".localhost") || addressClass(bare) === "loopback"
  );
}

export type BrowserTarget =
  | { readonly ok: true; readonly url: string; readonly upgraded: boolean }
  | { readonly ok: false; readonly why: string };

/**
 * The address a tool call may open. Only `http` and `https`; plain `http`
 * leaves the sandbox nowhere, so it is upgraded to `https` unless the host is
 * this machine.
 */
export function browserTarget(raw: string): BrowserTarget {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, why: "Not opened: give a full address, such as http://localhost:3000/." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      why: `Not opened: OnCue's browser opens only http and https addresses, not ${url.protocol}`,
    };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, why: "Not opened: an address may not carry a user name or password." };
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    url.protocol = "https:";
    return { ok: true, url: url.toString(), upgraded: true };
  }
  return { ok: true, url: url.toString(), upgraded: false };
}

export interface GateProxyDeps {
  /** The current rules; read on every connection, so a pushed change applies to the next one. */
  readonly rules: () => GateRules;
  /** Every address a name resolves to; a literal resolves to itself. */
  readonly resolve?: (host: string) => Promise<readonly string[]>;
  /** Called with each refusal, so the tool can say which host was refused and why. */
  readonly onRefusal?: (host: string, port: number, reason: GateRefusal) => void;
}

export interface GateProxy {
  readonly port: number;
  close(): Promise<void>;
}

/** A socket error needs a listener; the socket closes itself after one. */
function ignore(): void {}

/**
 * Every address the system gives for a name. IPv4 first: the proxy connects to
 * the first allowed one, and `localhost` resolves to `::1` first on macOS and
 * in some Linux images while most local servers listen on 127.0.0.1 alone.
 * Every address is still checked against the rules.
 */
async function systemResolve(host: string): Promise<readonly string[]> {
  try {
    const answers = await lookup(host.replace(/^\[|\]$/g, ""), { all: true, order: "ipv4first" });
    return answers.map((answer) => answer.address);
  } catch {
    return [];
  }
}

function splitHostPort(authority: string, defaultPort: number): { host: string; port: number } {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority);
  if (bracketed !== null) {
    return {
      host: bracketed[1] as string,
      port: bracketed[2] === undefined ? defaultPort : Number(bracketed[2]),
    };
  }
  const colon = authority.lastIndexOf(":");
  if (colon === -1) {
    return { host: authority, port: defaultPort };
  }
  return { host: authority.slice(0, colon), port: Number(authority.slice(colon + 1)) };
}

/**
 * The proxy Chromium is started with. It answers `CONNECT` for TLS and
 * WebSockets over TLS, absolute-form `http` requests, and plain WebSocket
 * upgrades; anything else, including a request a page sends to the proxy's
 * own port, is refused. Its own port is always one of OnCue's.
 */
export function startGateProxy(deps: GateProxyDeps): Promise<GateProxy> {
  const resolve = deps.resolve ?? systemResolve;
  let ownPort = 0;

  async function decide(host: string, port: number): Promise<GateDecision> {
    const rules = deps.rules();
    const withSelf: GateRules = {
      ...rules,
      oncuePorts: new Set([...rules.oncuePorts, ownPort]),
    };
    if (!Number.isInteger(port) || port < 1 || port > 65_535 || host === "") {
      return { allow: false, reason: "unresolved" };
    }
    const decision = gateDecision(host, port, await resolve(host), withSelf);
    if (!decision.allow) {
      deps.onRefusal?.(host, port, decision.reason);
    }
    return decision;
  }

  function absoluteTarget(
    request: IncomingMessage,
  ): { url: URL; host: string; port: number } | null {
    let url: URL;
    try {
      // A request the server parsed always has a target.
      url = new URL(request.url as string);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "ws:") {
      return null;
    }
    const port = url.port === "" ? 80 : Number(url.port);
    return { url, host: url.hostname.replace(/^\[|\]$/g, ""), port };
  }

  function refuse(socket: Socket, status: string): void {
    socket.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
  }

  const server = createServer((request, response) => {
    void (async () => {
      const target = absoluteTarget(request);
      if (target === null) {
        request.resume();
        response.writeHead(400).end();
        return;
      }
      const decision = await decide(target.host, target.port);
      if (!decision.allow) {
        request.resume();
        response.writeHead(403, {
          "content-type": "text/plain; charset=utf-8",
          [GATE_REFUSED_HEADER]: decision.reason,
        });
        response.end(refusalSentence(target.host, target.port, decision.reason));
        return;
      }
      const headers = { ...request.headers };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      const upstream = httpRequest(
        {
          host: decision.address,
          port: target.port,
          method: request.method,
          path: `${target.url.pathname}${target.url.search}`,
          headers,
        },
        (answer) => {
          // Once the page has the status, a later failure can only cut the
          // body short, and the pipeline ends the page's response with it.
          upstream.off("error", badGateway);
          upstream.on("error", ignore);
          // A response the client parsed always has a status.
          response.writeHead(answer.statusCode as number, answer.rawHeaders);
          pipeline(answer, response, ignore);
        },
      );
      const badGateway = (): void => {
        response.writeHead(502).end();
      };
      upstream.on("error", badGateway);
      request.pipe(upstream);
    })();
  });

  server.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
    client.on("error", ignore);
    void (async () => {
      const { host, port } = splitHostPort(request.url as string, 443);
      const decision = await decide(host, port);
      if (!decision.allow) {
        refuse(client, "403 Forbidden");
        return;
      }
      const upstream = connect(port, decision.address, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => refuse(client, "502 Bad Gateway"));
      client.on("close", () => upstream.destroy());
    })();
  });

  server.on("upgrade", (request: IncomingMessage, client: Socket, head: Buffer) => {
    client.on("error", ignore);
    void (async () => {
      const target = absoluteTarget(request);
      if (target === null) {
        refuse(client, "400 Bad Request");
        return;
      }
      const decision = await decide(target.host, target.port);
      if (!decision.allow) {
        refuse(client, "403 Forbidden");
        return;
      }
      const upstream = connect(target.port, decision.address, () => {
        const lines = [`${request.method} ${target.url.pathname}${target.url.search} HTTP/1.1`];
        for (let index = 0; index < request.rawHeaders.length; index += 2) {
          const name = request.rawHeaders[index] as string;
          if (!/^proxy-/i.test(name)) {
            lines.push(`${name}: ${request.rawHeaders[index + 1]}`);
          }
        }
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => refuse(client, "502 Bad Gateway"));
      client.on("close", () => upstream.destroy());
    })();
  });

  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      ownPort = (server.address() as AddressInfo).port;
      done({
        port: ownPort,
        close: () =>
          new Promise((closed) => {
            server.closeAllConnections();
            server.close(() => closed());
          }),
      });
    });
  });
}
