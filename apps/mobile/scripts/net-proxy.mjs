// A development-only TCP proxy for taking the phone's network away for real.
// The iOS Simulator shares the Mac's network, and `localhost` cannot be
// unplugged, so the app is pointed at this proxy (`ONCUE_MOBILE_ORIGIN`) and
// the proxy is paused and resumed from the command line. It forwards bytes
// only; it never reads, logs, or keeps what passes through.
//
//   node scripts/net-proxy.mjs serve            forward the slot's proxy port to its app port
//   node scripts/net-proxy.mjs pause            drop every connection (reset, no close frame)
//                                               and refuse new ones
//   node scripts/net-proxy.mjs pause --silent   stall instead: connections stay open and
//                                               nothing moves, as on a mobile network that
//                                               stops answering
//   node scripts/net-proxy.mjs resume           forward again
//   node scripts/net-proxy.mjs status
//
// Ports follow `ONCUE_PORT_SLOT`: the proxy listens on the app port + 1 and
// takes commands on the app port + 2, both on 127.0.0.1 and localhost only.
// `--listen`, `--target`, and `--control` override them.

import { createServer as createHttpServer, request } from "node:http";
import { connect, createServer } from "node:net";
import { slotPorts } from "../../../scripts/dev-ports.mjs";

/**
 * @param {readonly string[]} args
 * @param {string} name
 * @returns {number | null}
 */
function portArgument(args, name) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) {
    return null;
  }
  const value = Number(args[index + 1]);
  if (!Number.isInteger(value) || value <= 0 || value > 65535) {
    throw new Error(`--${name} needs a port number`);
  }
  return value;
}

/** @param {readonly string[]} args */
function portsFrom(args) {
  const app = slotPorts().app;
  return {
    listen: portArgument(args, "listen") ?? app + 1,
    target: portArgument(args, "target") ?? app,
    control: portArgument(args, "control") ?? app + 2,
  };
}

/**
 * @param {{ listen: number, target: number, control: number }} ports
 */
function serve(ports) {
  /** @type {"forwarding" | "dropped" | "stalled"} */
  let mode = "forwarding";
  /** @type {Set<import("node:net").Socket>} */
  const open = new Set();
  let listening = false;

  /** @param {import("node:net").Socket} incoming */
  const forward = (incoming) => {
    // `localhost`, as the dev server binds it, on whichever family answers.
    const outgoing = connect({ port: ports.target, host: "localhost", autoSelectFamily: true });
    const pair = [incoming, outgoing];
    for (const socket of pair) {
      open.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        open.delete(socket);
        for (const other of pair) {
          other.destroy();
        }
      });
    }
    incoming.pipe(outgoing);
    outgoing.pipe(incoming);
    if (mode === "stalled") {
      incoming.pause();
      outgoing.pause();
    }
  };
  // Both loopback families, so `localhost` reaches the proxy whichever the client tries first.
  const HOSTS = ["127.0.0.1", "::1"];
  /** @type {import("node:net").Server[]} */
  let proxies = [];

  function listen() {
    if (!listening) {
      proxies = HOSTS.map((host) =>
        createServer(forward)
          .on("error", () => undefined)
          .listen(ports.listen, host),
      );
      listening = true;
    }
  }

  /** @param {"drop" | "silent"} how */
  function pause(how) {
    if (how === "silent") {
      mode = "stalled";
      for (const socket of open) {
        socket.pause();
      }
      return;
    }
    mode = "dropped";
    if (listening) {
      for (const proxy of proxies) {
        proxy.close();
      }
      listening = false;
    }
    // A reset, so neither end gets a WebSocket close frame or even a FIN.
    for (const socket of open) {
      socket.resetAndDestroy();
    }
  }

  function resume() {
    mode = "forwarding";
    for (const socket of open) {
      socket.resume();
    }
    listen();
  }

  const control = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "POST" && url.pathname === "/pause") {
      pause(url.searchParams.get("mode") === "silent" ? "silent" : "drop");
    } else if (req.method === "POST" && url.pathname === "/resume") {
      resume();
    } else if (url.pathname !== "/status") {
      res.writeHead(404).end();
      return;
    }
    const status = { mode, connections: open.size / 2, ...ports };
    console.log(`[net-proxy] ${mode}, ${status.connections} connection(s)`);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(status));
  });
  control.listen(ports.control, "127.0.0.1");
  listen();
  console.log(
    `[net-proxy] forwarding localhost:${ports.listen} to localhost:${ports.target}; commands on 127.0.0.1:${ports.control}`,
  );
}

/**
 * @param {number} port
 * @param {string} path
 * @param {"GET" | "POST"} method
 */
function command(port, path, method) {
  const req = request({ host: "127.0.0.1", port, path, method }, (res) => {
    let body = "";
    res.on("data", (chunk) => {
      body += chunk;
    });
    res.on("end", () => console.log(body));
  });
  req.on("error", () => {
    console.error(`[net-proxy] nothing is listening for commands on 127.0.0.1:${port}`);
    process.exit(1);
  });
  req.end();
}

const [verb = "status", ...rest] = process.argv.slice(2);
const ports = portsFrom(rest);
switch (verb) {
  case "serve":
    serve(ports);
    break;
  case "pause":
    command(ports.control, rest.includes("--silent") ? "/pause?mode=silent" : "/pause", "POST");
    break;
  case "resume":
    command(ports.control, "/resume", "POST");
    break;
  case "status":
    command(ports.control, "/status", "GET");
    break;
  default:
    console.error("[net-proxy] use serve, pause [--silent], resume, or status");
    process.exit(1);
}
