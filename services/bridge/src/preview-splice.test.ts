import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  holdPreviewPort,
  localAddresses,
  type PreviewBind,
  type PreviewHold,
  specificBindOutcome,
} from "./preview-splice";
import { PREVIEW_UNAVAILABLE_RESPONSE } from "./supervisor-protocol";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "oncue-splice-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "relay.sock");
}

/** A relay stand-in that echoes every byte back, prefixed once. */
function echoRelay(path: string): Promise<{ server: Server; seen: Buffer[] }> {
  const seen: Buffer[] = [];
  const server = createServer((socket) => {
    socket.write("relay:");
    socket.on("data", (chunk: Buffer) => {
      seen.push(chunk);
      socket.write(chunk);
    });
  });
  return new Promise((resolve) => {
    server.listen(path, () => {
      cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
      resolve({ server, seen });
    });
  });
}

async function hold(relaySocket: string, maxConnections?: number): Promise<PreviewHold> {
  const held = await holdPreviewPort({
    port: 0,
    required: "127.0.0.1",
    optional: ["::1"],
    relaySocket,
    ...(maxConnections === undefined ? {} : { maxConnections }),
  });
  cleanups.push(() => held.closeForTests());
  return held;
}

function dial(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => resolve(socket));
    socket.once("error", reject);
    cleanups.push(() => {
      socket.destroy();
    });
  });
}

function readUntil(socket: Socket, wanted: string): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    const onData = (chunk: Buffer): void => {
      text += chunk.toString("latin1");
      if (text.includes(wanted)) {
        socket.off("data", onData);
        resolve(text);
      }
    };
    socket.on("data", onData);
  });
}

function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    socket.once("close", () => resolve());
  });
}

describe("holdPreviewPort", () => {
  it("splices bytes both ways, unchanged, binary included", async () => {
    const path = scratch();
    const relay = await echoRelay(path);
    const held = await hold(path);
    const client = await dial(held.port);
    const payload = Buffer.from([0, 1, 2, 255, 13, 10, 0x81, 0x7e]);
    const echoed = readUntil(client, payload.toString("latin1"));
    client.write(payload);
    expect(await echoed).toBe(`relay:${payload.toString("latin1")}`);
    expect(Buffer.concat(relay.seen)).toEqual(payload);
    expect(held.connections()).toBe(1);
    client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.connections()).toBe(0);
  });

  it("answers a fixed 503 and closes when the relay is not listening", async () => {
    const held = await hold(scratch());
    const client = await dial(held.port);
    const answer = readUntil(client, "\r\n\r\n");
    client.write("GET /secret?ticket=abc HTTP/1.1\r\nHost: x\r\n\r\n");
    expect(await answer).toBe(PREVIEW_UNAVAILABLE_RESPONSE);
    await closed(client);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.connections()).toBe(0);
  });

  it("answers the same 503 when opening the relay throws", async () => {
    const held = await holdPreviewPort({
      port: 0,
      required: "127.0.0.1",
      optional: [],
      relaySocket: "/nowhere",
      connectRelay: () => {
        throw new Error("no");
      },
    });
    cleanups.push(() => held.closeForTests());
    const client = await dial(held.port);
    expect(await readUntil(client, "\r\n\r\n")).toBe(PREVIEW_UNAVAILABLE_RESPONSE);
    await closed(client);
  });

  it("drops a connection past the cap and serves again once one closes", async () => {
    const path = scratch();
    await echoRelay(path);
    const held = await hold(path, 1);
    const first = await dial(held.port);
    await readUntil(first, "relay:");
    const second = await dial(held.port);
    await closed(second);
    expect(held.connections()).toBe(1);
    first.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const third = await dial(held.port);
    expect(await readUntil(third, "relay:")).toBe("relay:");
  });

  it("closes the client when the relay side closes after joining", async () => {
    const path = scratch();
    let relaySide: Socket | null = null;
    const server = createServer((socket) => {
      relaySide = socket;
      socket.write("relay:");
    });
    await new Promise<void>((resolve) => server.listen(path, () => resolve()));
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
    const held = await hold(path);
    const client = await dial(held.port);
    await readUntil(client, "relay:");
    const ended = closed(client);
    (relaySide as Socket | null)?.destroy();
    await ended;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.connections()).toBe(0);
  });

  it("closes the client when the relay errors after joining, and the relay when the client resets", async () => {
    const path = scratch();
    await echoRelay(path);
    const relays: Socket[] = [];
    const held = await holdPreviewPort({
      port: 0,
      required: "127.0.0.1",
      optional: [],
      relaySocket: path,
      connectRelay: (target) => {
        const socket = connect(target);
        relays.push(socket);
        return socket;
      },
    });
    cleanups.push(() => held.closeForTests());
    const first = await dial(held.port);
    await readUntil(first, "relay:");
    const ended = closed(first);
    relays[0]?.destroy(new Error("relay broke"));
    await ended;

    const second = await dial(held.port);
    await readUntil(second, "relay:");
    const relayClosed = closed(relays[1] as Socket);
    second.resetAndDestroy();
    await relayClosed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.connections()).toBe(0);
  });

  it("refuses a second hold of the same port: the address stays taken", async () => {
    const held = await hold(scratch());
    await expect(
      holdPreviewPort({
        port: held.port,
        required: "127.0.0.1",
        optional: [],
        relaySocket: scratch(),
      }),
    ).rejects.toThrow(/EADDRINUSE/);
  });

  it("binds IPv6 when it can, and skips an address the machine lacks", async () => {
    const held = await holdPreviewPort({
      port: 0,
      required: "127.0.0.1",
      // A documentation address no machine has.
      optional: ["2001:db8::1"],
      relaySocket: scratch(),
    });
    cleanups.push(() => held.closeForTests());
    expect(held.addresses).toEqual(["127.0.0.1"]);
  });
});

function codeError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`bind failed: ${code}`), { code });
}

/** A real listen, as the hold's own bind does it. */
function listenReal(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

/**
 * A kernel's answers for the specific addresses, keyed by host: "bound"
 * listens for real on loopback (on a port of its own, recorded), and an error
 * code is the refusal. The wildcard stand-in always binds for real.
 */
function kernel(answers: Readonly<Record<string, "bound" | string>>): {
  bind: PreviewBind;
  tried: string[];
  boundPorts: Map<string, number>;
} {
  const tried: string[] = [];
  const boundPorts = new Map<string, number>();
  const bind: PreviewBind = async (server, host, port) => {
    tried.push(host);
    const answer = answers[host];
    if (answer === undefined) {
      return listenReal(server, host, port);
    }
    if (answer === "bound") {
      const own = await listenReal(server, "127.0.0.1", 0);
      boundPorts.set(host, own);
      return own;
    }
    throw codeError(answer);
  };
  return { bind, tried, boundPorts };
}

describe("specificBindOutcome", () => {
  it("counts a refusal as in use as covered by the wildcard", () => {
    expect(specificBindOutcome(codeError("EADDRINUSE"))).toBe("covered");
  });

  it.each([
    ["another code", codeError("EADDRNOTAVAIL")],
    ["an error with no code", new Error("no code")],
    ["null", null],
    ["a string", "EADDRINUSE"],
  ])("fails the hold on %s", (_label, error) => {
    expect(specificBindOutcome(error)).toBe("failed");
  });
});

describe("localAddresses", () => {
  it("lists IPv4 loopback first, then every interface address, a link-local one with its zone", () => {
    expect(
      localAddresses({
        lo: [
          {
            address: "127.0.0.1",
            netmask: "255.0.0.0",
            family: "IPv4",
            mac: "00:00:00:00:00:00",
            internal: true,
            cidr: "127.0.0.1/8",
          },
          {
            address: "::1",
            netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
            family: "IPv6",
            mac: "00:00:00:00:00:00",
            internal: true,
            cidr: "::1/128",
            scopeid: 0,
          },
        ],
        eth0: [
          {
            address: "10.1.2.3",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "02:00:00:00:00:01",
            internal: false,
            cidr: "10.1.2.3/24",
          },
          {
            address: "fe80::1",
            netmask: "ffff:ffff:ffff:ffff::",
            family: "IPv6",
            mac: "02:00:00:00:00:01",
            internal: false,
            cidr: "fe80::1/64",
            scopeid: 2,
          },
        ],
        gone: undefined,
      }),
    ).toEqual(["127.0.0.1", "::1", "10.1.2.3", "fe80::1%eth0"]);
  });

  it("still holds IPv4 loopback when the machine lists no interface", () => {
    expect(localAddresses({})).toEqual(["127.0.0.1"]);
  });
});

describe("holdPreviewPort on each specific address", () => {
  it("takes Linux's answer, in use beside the wildcard, as held", async () => {
    const { bind, tried } = kernel({ "10.1.2.3": "EADDRINUSE", "fe80::1%eth0": "EADDRINUSE" });
    const held = await holdPreviewPort({
      port: 0,
      required: "127.0.0.1",
      optional: [],
      specific: ["10.1.2.3", "fe80::1%eth0"],
      relaySocket: scratch(),
      bind,
    });
    cleanups.push(() => held.closeForTests());
    expect(tried).toEqual(["127.0.0.1", "10.1.2.3", "fe80::1%eth0"]);
    expect(held.addresses).toEqual(["127.0.0.1"]);
    expect(held.covered).toEqual(["10.1.2.3", "fe80::1%eth0"]);
  });

  it("listens where Modal's runtime lets the address be bound, and splices it to the relay", async () => {
    const relay = scratch();
    await echoRelay(relay);
    const { bind, boundPorts } = kernel({ "10.1.2.3": "bound", "fe80::1%eth0": "EADDRINUSE" });
    const held = await holdPreviewPort({
      port: 0,
      required: "127.0.0.1",
      optional: [],
      specific: ["10.1.2.3", "fe80::1%eth0"],
      relaySocket: relay,
      bind,
    });
    cleanups.push(() => held.closeForTests());
    expect(held.addresses).toEqual(["127.0.0.1", "10.1.2.3"]);
    expect(held.covered).toEqual(["fe80::1%eth0"]);
    const client = await dial(boundPorts.get("10.1.2.3") as number);
    const echoed = readUntil(client, "ping");
    client.write("ping");
    expect(await echoed).toBe("relay:ping");
  });

  it("fails the hold on any other refusal of a specific address", async () => {
    const { bind, tried } = kernel({ "10.1.2.3": "EADDRNOTAVAIL", "10.9.9.9": "EADDRINUSE" });
    await expect(
      holdPreviewPort({
        port: 0,
        required: "127.0.0.1",
        optional: [],
        specific: ["10.1.2.3", "10.9.9.9"],
        relaySocket: scratch(),
        bind,
      }),
    ).rejects.toThrow(/EADDRNOTAVAIL/);
    // It stops at the first failure: nothing after it is tried.
    expect(tried).toEqual(["127.0.0.1", "10.1.2.3"]);
  });

  it("with real sockets, holds the address and leaves no room for another listener on it", async () => {
    const relay = scratch();
    await echoRelay(relay);
    const held = await holdPreviewPort({
      port: 0,
      required: "127.0.0.1",
      optional: [],
      specific: ["127.0.0.1"],
      relaySocket: relay,
    });
    cleanups.push(() => held.closeForTests());
    // The same address twice is refused as in use on every kernel.
    expect(held.covered).toEqual(["127.0.0.1"]);
    const intruder = createServer();
    await expect(listenReal(intruder, "127.0.0.1", held.port)).rejects.toThrow(/EADDRINUSE/);
    const client = await dial(held.port);
    const echoed = readUntil(client, "ok");
    client.write("ok");
    expect(await echoed).toBe("relay:ok");
  });
});
