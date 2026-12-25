import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  addressClass,
  browserTarget,
  FIRST_APP_PORT,
  GATE_REFUSED_HEADER,
  type GateProxy,
  type GateRefusal,
  type GateRules,
  gateDecision,
  isLoopbackHost,
  refusalSentence,
  startGateProxy,
  unmapped,
} from "./browser-gate";

const NO_RULES: GateRules = { oncuePorts: new Set(), refusedHosts: new Set() };

describe("which addresses the browser may reach", () => {
  it.each([
    ["127.0.0.1", "loopback"],
    ["127.5.6.7", "loopback"],
    ["::1", "loopback"],
    ["0:0:0:0:0:0:0:1", "loopback"],
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:7f00:1", "loopback"],
    ["0:0:0:0:0:ffff:7f00:1", "loopback"],
    ["93.184.216.34", "public"],
    ["::ffff:93.184.216.34", "public"],
    ["2606:4700::1111", "public"],
    ["0.0.0.0", "refused"],
    ["10.1.2.3", "refused"],
    ["100.64.0.1", "refused"],
    ["169.254.169.254", "refused"],
    ["::ffff:169.254.169.254", "refused"],
    ["172.16.0.1", "refused"],
    ["172.31.255.255", "refused"],
    ["192.0.0.1", "refused"],
    ["192.168.1.1", "refused"],
    ["198.18.0.1", "refused"],
    ["224.0.0.1", "refused"],
    ["255.255.255.255", "refused"],
    ["::", "refused"],
    ["::7f00:1", "refused"],
    ["::ffff:0:7f00:1", "refused"],
    ["100::1", "refused"],
    ["fd00::1", "refused"],
    ["fe80::1", "refused"],
    ["fe80::1%eth0", "refused"],
    ["ff02::1", "refused"],
    ["64:ff9b::7f00:1", "refused"],
    ["2002:7f00:1::", "refused"],
    ["not-an-address", "refused"],
    ["2130706433", "refused"],
  ])("%s is %s", (address, kind) => {
    expect(addressClass(address)).toBe(kind);
  });

  it("reads a mapped address in either spelling as its IPv4 form, and leaves others canonical", () => {
    expect(unmapped("::FFFF:10.0.0.1")).toBe("10.0.0.1");
    expect(unmapped("::ffff:a00:1")).toBe("10.0.0.1");
    expect(unmapped("0:0:0:0:0:0:0:1")).toBe("::1");
    expect(unmapped("8.8.8.8")).toBe("8.8.8.8");
    expect(unmapped("fe80::1%eth0")).toBe("fe80::1%eth0");
  });

  it("allows the app on loopback from the first app port, and a public host on any port", () => {
    expect(gateDecision("localhost", 3000, ["127.0.0.1"], NO_RULES)).toEqual({
      allow: true,
      address: "127.0.0.1",
    });
    expect(gateDecision("localhost", FIRST_APP_PORT, ["::1"], NO_RULES)).toEqual({
      allow: true,
      address: "::1",
    });
    expect(gateDecision("example.com", 443, ["::ffff:93.184.216.34"], NO_RULES)).toEqual({
      allow: true,
      address: "93.184.216.34",
    });
  });

  it("refuses OnCue's own ports, low loopback ports, and private addresses", () => {
    const rules: GateRules = { oncuePorts: new Set([4096]), refusedHosts: new Set() };
    expect(gateDecision("127.0.0.1", 4096, ["127.0.0.1"], rules)).toEqual({
      allow: false,
      reason: "oncue_port",
    });
    expect(gateDecision("localhost", 22, ["127.0.0.1"], rules)).toEqual({
      allow: false,
      reason: "low_loopback_port",
    });
    expect(gateDecision("metadata", 80, ["169.254.169.254"], rules)).toEqual({
      allow: false,
      reason: "private_address",
    });
    // A public port number is no excuse for a private address.
    expect(gateDecision("intranet", 4096, ["10.0.0.5"], NO_RULES)).toEqual({
      allow: false,
      reason: "private_address",
    });
  });

  it("refuses a name when any of its addresses is refused, so a rebinding answer cannot slip one in", () => {
    expect(
      gateDecision("rebind.test", 443, ["93.184.216.34", "169.254.169.254"], NO_RULES),
    ).toEqual({ allow: false, reason: "private_address" });
    const rules: GateRules = { oncuePorts: new Set([5000]), refusedHosts: new Set() };
    expect(gateDecision("rebind.test", 5000, ["93.184.216.34", "127.0.0.1"], rules)).toEqual({
      allow: false,
      reason: "oncue_port",
    });
  });

  it("refuses OnCue's own origin by name, trailing dot or not, and a name that did not resolve", () => {
    const rules: GateRules = { oncuePorts: new Set(), refusedHosts: new Set(["oncue.example"]) };
    for (const host of ["oncue.example", "ONCUE.example", "oncue.example."]) {
      expect(gateDecision(host, 443, ["93.184.216.34"], rules)).toEqual({
        allow: false,
        reason: "oncue_origin",
      });
    }
    expect(gateDecision("nowhere.test", 443, [], NO_RULES)).toEqual({
      allow: false,
      reason: "unresolved",
    });
  });

  it.each<[GateRefusal, string]>([
    ["oncue_port", "one of OnCue's own"],
    ["low_loopback_port", `from ${FIRST_APP_PORT} up`],
    ["private_address", "private, link-local, or reserved"],
    ["oncue_origin", "OnCue itself"],
    ["unresolved", "could not find"],
  ])("says why in one sentence: %s", (reason, words) => {
    expect(refusalSentence("h", 1, reason)).toContain(words);
  });

  it.each([
    ["localhost", true],
    ["LOCALHOST.", true],
    ["app.localhost", true],
    ["127.0.0.1", true],
    ["[::1]", true],
    ["[::ffff:7f00:1]", true],
    ["example.com", false],
    ["10.0.0.1", false],
  ])("%s is this machine: %s", (host, loopback) => {
    expect(isLoopbackHost(host)).toBe(loopback);
  });
});

describe("which addresses a tool call may open", () => {
  it("keeps https and loopback http, and upgrades http elsewhere", () => {
    expect(browserTarget(" https://example.com/a?b=1 ")).toEqual({
      ok: true,
      url: "https://example.com/a?b=1",
      upgraded: false,
    });
    expect(browserTarget("http://localhost:3000/")).toEqual({
      ok: true,
      url: "http://localhost:3000/",
      upgraded: false,
    });
    expect(browserTarget("http://example.com/")).toEqual({
      ok: true,
      url: "https://example.com/",
      upgraded: true,
    });
  });

  it.each([
    ["not a url", "full address"],
    ["file:///etc/passwd", "only http and https"],
    ["javascript:alert(1)", "only http and https"],
    ["chrome://settings", "only http and https"],
    ["https://user:pass@example.com/", "user name or password"],
    ["https://user@example.com/", "user name or password"],
  ])("refuses %s", (raw, words) => {
    const target = browserTarget(raw);
    expect(target.ok).toBe(false);
    expect(target.ok === false && target.why).toContain(words);
  });
});

// The proxy, against real loopback servers. `resolve` names the addresses a
// test host resolves to, so no lookup leaves this machine.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function httpServer(handler: Parameters<typeof createHttpServer>[1]): Promise<Server> {
  const server = createHttpServer(handler);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  return server;
}

function portOf(server: { address(): unknown }): number {
  return (server.address() as AddressInfo).port;
}

async function proxy(
  rules: Partial<GateRules> = {},
  options: { readonly withRefusals?: boolean; readonly system?: boolean } = {},
): Promise<{ readonly gate: GateProxy; readonly refusals: string[] }> {
  const refusals: string[] = [];
  const names: Record<string, readonly string[]> = {
    "app.test": ["127.0.0.1"],
    "metadata.test": ["169.254.169.254"],
  };
  const gate = await startGateProxy({
    rules: () => ({ ...NO_RULES, ...rules }),
    ...(options.system === true
      ? {}
      : { resolve: async (host: string) => names[host] ?? (host === "127.0.0.1" ? [host] : []) }),
    ...(options.withRefusals === false
      ? {}
      : {
          onRefusal: (host: string, port: number, reason: GateRefusal) =>
            refusals.push(`${host}:${port} ${reason}`),
        }),
  });
  cleanups.push(() => gate.close());
  return { gate, refusals };
}

/** One request through the proxy as Chromium sends it, the whole answer as text. */
function raw(port: number, text: string, endAfter = false): Promise<string> {
  return new Promise((done) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(text);
      if (endAfter) {
        socket.end();
      }
    });
    let answer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      answer += chunk;
    });
    socket.on("close", () => done(answer));
    socket.on("error", () => done(answer));
  });
}

function proxied(
  gatePort: number,
  target: string,
  method = "GET",
  body?: string,
): Promise<{ status: number; body: string; refused?: string }> {
  return new Promise((done, fail) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: gatePort,
        method,
        path: target,
        headers: { "proxy-connection": "keep-alive", "proxy-authorization": "Basic x" },
      },
      (answer) => {
        let text = "";
        answer.setEncoding("utf8");
        answer.on("data", (chunk) => {
          text += chunk;
        });
        answer.on("end", () => {
          const refused = answer.headers[GATE_REFUSED_HEADER];
          done({
            status: answer.statusCode as number,
            body: text,
            ...(typeof refused === "string" ? { refused } : {}),
          });
        });
      },
    );
    request.on("error", fail);
    request.end(body);
  });
}

describe("the gate proxy", () => {
  it("forwards a plain request to the app on loopback, without the proxy's own headers", async () => {
    const seen: Record<string, unknown>[] = [];
    const app = await httpServer((request, response) => {
      seen.push({ ...request.headers, url: request.url, method: request.method });
      request.resume();
      request.on("end", () => response.end("hello from the app"));
    });
    const { gate } = await proxy();
    const answer = await proxied(
      gate.port,
      `http://app.test:${portOf(app)}/page?x=1`,
      "POST",
      "body",
    );
    // An app's own answer never carries the refusal mark.
    expect(answer).toEqual({ status: 200, body: "hello from the app" });
    expect(seen[0]).toMatchObject({ url: "/page?x=1", method: "POST" });
    expect(seen[0]?.["proxy-connection"]).toBeUndefined();
    expect(seen[0]?.["proxy-authorization"]).toBeUndefined();
  });

  it("refuses a private address, OnCue's ports, and its own port, and says why", async () => {
    const app = await httpServer((_request, response) => response.end("never"));
    const { gate, refusals } = await proxy({ oncuePorts: new Set([portOf(app)]) });
    const metadata = await proxied(gate.port, "http://metadata.test/latest/meta-data/");
    expect(metadata.status).toBe(403);
    expect(metadata.refused).toBe("private_address");
    expect(metadata.body).toContain("private, link-local, or reserved");
    expect((await proxied(gate.port, `http://app.test:${portOf(app)}/`)).status).toBe(403);
    expect((await proxied(gate.port, `http://127.0.0.1:${gate.port}/`)).status).toBe(403);
    expect(refusals).toEqual([
      "metadata.test:80 private_address",
      `app.test:${portOf(app)} oncue_port`,
      `127.0.0.1:${gate.port} oncue_port`,
    ]);
  });

  it("refuses a request that is not in absolute form, which only a caller other than Chromium sends", async () => {
    const { gate } = await proxy();
    expect((await proxied(gate.port, "/relative")).status).toBe(400);
    expect((await proxied(gate.port, "https://app.test/")).status).toBe(400);
  });

  it("answers 502 when the app is not there, and cuts a body short when the app goes away", async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const free = portOf(closed);
    await new Promise<void>((done) => closed.close(() => done()));
    const { gate } = await proxy({}, { withRefusals: false });
    expect((await proxied(gate.port, `http://app.test:${free}/`)).status).toBe(502);

    // The app answers at once and then drops the connection while the page is
    // still sending, so the failure comes after the status was passed on.
    const app = await httpServer((request, response) => {
      response.writeHead(200);
      response.write("partial");
      setTimeout(() => request.socket.destroy(), 20);
    });
    const answer = await new Promise<string>((done) => {
      const socket = connect(gate.port, "127.0.0.1", () => {
        socket.write(
          `POST http://app.test:${portOf(app)}/ HTTP/1.1\r\nhost: app.test\r\ntransfer-encoding: chunked\r\n\r\n5\r\nfirst\r\n`,
        );
      });
      let text = "";
      socket.setEncoding("utf8");
      const more = setInterval(() => socket.write("5\r\nmore!\r\n"), 25);
      socket.on("data", (chunk) => {
        text += chunk;
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        clearInterval(more);
        done(text);
      });
    });
    expect(answer).toContain("200 OK");
    expect(answer).toContain("partial");
  });

  it("tunnels CONNECT to an allowed address, with the bytes sent ahead of the tunnel", async () => {
    const echo = createServer((socket) => socket.pipe(socket));
    await new Promise<void>((done) => echo.listen(0, "127.0.0.1", done));
    cleanups.push(() => new Promise<void>((done) => echo.close(() => done())));
    const { gate } = await proxy();
    const answer = await new Promise<string>((done) => {
      const socket: Socket = connect(gate.port, "127.0.0.1", () => {
        socket.write(`CONNECT app.test:${portOf(echo)} HTTP/1.1\r\nhost: app.test\r\n\r\nearly`);
      });
      let text = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        text += chunk;
        if (text.includes("early")) {
          socket.end();
        }
      });
      socket.on("close", () => done(text));
    });
    expect(answer).toContain("200 Connection Established");
    expect(answer).toContain("early");
    const plain = await new Promise<string>((done) => {
      const socket: Socket = connect(gate.port, "127.0.0.1", () => {
        socket.write(`CONNECT 127.0.0.1:${portOf(echo)} HTTP/1.1\r\n\r\n`);
      });
      let text = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        text += chunk;
        if (text.endsWith("\r\n\r\n")) {
          socket.write("later");
        }
        if (text.includes("later")) {
          socket.end();
        }
      });
      socket.on("close", () => done(text));
    });
    expect(plain).toContain("later");
  });

  it.each([
    ["metadata.test:443", "403"],
    ["127.0.0.1:22", "403"],
    ["[::1]:22", "403"],
    ["[::1]", "403"],
    ["app.test", "403"],
    ["app.test:0", "403"],
    ["app.test:http", "403"],
    [":443", "403"],
  ])("refuses CONNECT %s", async (authority, status) => {
    const { gate } = await proxy();
    const answer = await raw(gate.port, `CONNECT ${authority} HTTP/1.1\r\nhost: x\r\n\r\n`);
    expect(answer.startsWith(`HTTP/1.1 ${status}`)).toBe(true);
  });

  it("answers 502 to CONNECT when nothing listens there", async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const free = portOf(closed);
    await new Promise<void>((done) => closed.close(() => done()));
    const { gate } = await proxy();
    const answer = await raw(gate.port, `CONNECT [::ffff:127.0.0.1]:${free} HTTP/1.1\r\n\r\n`);
    expect(answer.startsWith("HTTP/1.1 403")).toBe(true);
    const literal = await raw(gate.port, `CONNECT 127.0.0.1:${free} HTTP/1.1\r\n\r\n`);
    expect(literal.startsWith("HTTP/1.1 502")).toBe(true);
  });

  it.each([
    ["with bytes sent ahead", "head"],
    ["with none", ""],
  ])(
    "forwards a WebSocket upgrade to the app, without the proxy's headers, %s",
    async (_name, head) => {
      const lines: string[] = [];
      const app = createServer((socket) => {
        socket.once("data", (chunk) => {
          lines.push(chunk.toString("utf8"));
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\nhi",
          );
        });
      });
      await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
      cleanups.push(() => new Promise<void>((done) => app.close(() => done())));
      const { gate } = await proxy();
      const answer = await new Promise<string>((done) => {
        const socket = connect(gate.port, "127.0.0.1", () => {
          socket.write(
            `GET ws://app.test:${portOf(app)}/live?a=1 HTTP/1.1\r\nhost: app.test\r\nupgrade: websocket\r\nconnection: upgrade\r\nproxy-connection: keep-alive\r\n\r\n${head}`,
          );
        });
        let text = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk) => {
          text += chunk;
          if (text.includes("hi")) {
            socket.end();
          }
        });
        socket.on("close", () => done(text));
      });
      expect(answer).toContain("101 Switching Protocols");
      expect(lines[0]).toContain("GET /live?a=1 HTTP/1.1");
      expect(lines[0]).not.toMatch(/proxy-connection/i);
    },
  );

  it("refuses an upgrade that is not in absolute form, one to a refused address, and one with nothing there", async () => {
    const { gate } = await proxy();
    const upgrade = (target: string) =>
      raw(
        gate.port,
        `GET ${target} HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n`,
      );
    expect((await upgrade("/relative")).startsWith("HTTP/1.1 400")).toBe(true);
    expect((await upgrade("http://metadata.test/")).startsWith("HTTP/1.1 403")).toBe(true);
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const free = portOf(closed);
    await new Promise<void>((done) => closed.close(() => done()));
    expect((await upgrade(`http://app.test:${free}/`)).startsWith("HTTP/1.1 502")).toBe(true);
  });

  it("drops a client that goes away during an upgrade or a tunnel", async () => {
    const { gate } = await proxy();
    const socket = connect(gate.port, "127.0.0.1");
    await new Promise<void>((done) => socket.once("connect", () => done()));
    socket.write("CONNECT app.test:1 HTTP/1.1\r\n\r\n");
    socket.destroy();
    const again = connect(gate.port, "127.0.0.1");
    await new Promise<void>((done) => again.once("connect", () => done()));
    again.write(
      "GET http://app.test:1/ HTTP/1.1\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n",
    );
    again.resetAndDestroy();
    await new Promise((done) => setTimeout(done, 30));
  });

  it("looks names up on this machine when no resolver is given", async () => {
    const app = await httpServer((_request, response) => response.end("found"));
    const { gate } = await proxy({}, { system: true });
    expect(await proxied(gate.port, `http://localhost:${portOf(app)}/`)).toEqual({
      status: 200,
      body: "found",
    });
    const missing = await proxied(gate.port, "http://no-such-host.invalid/");
    expect(missing.status).toBe(403);
    expect(missing.body).toContain("could not find");
  });
});
