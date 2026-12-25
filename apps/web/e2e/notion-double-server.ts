/**
 * The Notion double over real HTTP, so the browser signs in through its
 * consent page and the local Worker calls its token endpoint and MCP server.
 * It reuses `worker/test/notion-double.ts`, so the unit tests and these tests
 * share one double and its fixtures, on the wall clock instead of a fixed one.
 *
 * Control endpoints exist only here, never in the Worker:
 *   GET  /__calls                what the double received: paths, MCP methods,
 *                                tool and argument names, never a token
 *   POST /__switches { switches } replaces the failure switches
 *   POST /__reset                clears the calls and the switches
 *
 * `/__calls` proves a test is talking to the double, so a misconfigured
 * origin cannot send a sign-in to the real Notion and still pass.
 */

import { createServer, type Server } from "node:http";
import { slotPorts } from "../../../scripts/dev-ports.mjs";
import {
  createNotionDouble,
  type NotionDoubleSwitch,
  type NotionRecordedCall,
} from "../worker/test/notion-double";
import { listenOrAttach, postJson } from "./double-port";

/** The port slot's Notion double (`scripts/dev-ports.mjs`). */
export const NOTION_DOUBLE_PORT = slotPorts().notion;
export const NOTION_DOUBLE_ORIGIN = `http://127.0.0.1:${NOTION_DOUBLE_PORT}`;

export interface RunningNotionDouble {
  readonly server: Server;
  setSwitches(switches: readonly NotionDoubleSwitch[]): Promise<void>;
  reset(): Promise<void>;
  calls(): Promise<NotionRecordedCall[]>;
  close(): Promise<void>;
}

function readBody(request: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export function startNotionDouble(port: number = NOTION_DOUBLE_PORT): Promise<RunningNotionDouble> {
  const origin = `http://127.0.0.1:${port}`;
  const double = createNotionDouble(origin, { now: () => Date.now() });

  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    const method = request.method ?? "GET";
    void readBody(request).then(async (body) => {
      if (path === "/__calls") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ calls: double.calls }));
        return;
      }
      if (path === "/__switches" && method === "POST") {
        const { switches } = JSON.parse(body) as { switches: NotionDoubleSwitch[] };
        double.switches.clear();
        for (const name of switches) {
          double.switches.add(name);
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ switches }));
        return;
      }
      if (path === "/__reset" && method === "POST") {
        double.reset();
        response.writeHead(204);
        response.end();
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string") {
          headers.set(name, value);
        }
      }
      const answer = await double.fetch(`${origin}${path}`, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : body,
      });
      const out: Record<string, string> = {};
      answer.headers.forEach((value, name) => {
        out[name] = value;
      });
      response.writeHead(answer.status, out);
      response.end(Buffer.from(await answer.arrayBuffer()));
    });
  });

  const remote = {
    setSwitches: (switches: readonly NotionDoubleSwitch[]) =>
      postJson(origin, "/__switches", { switches }),
    reset: () => postJson(origin, "/__reset", {}),
    async calls() {
      const answer = await fetch(`${origin}/__calls`);
      return ((await answer.json()) as { calls: NotionRecordedCall[] }).calls;
    },
  };

  return listenOrAttach(server, port, origin).then((outcome) => {
    if (outcome === "attached") {
      // `pnpm dev` is already serving this double; drive it over HTTP.
      return { server, ...remote, close: () => Promise.resolve() };
    }
    return {
      server,
      ...remote,
      close() {
        return new Promise<void>((done) => {
          server.close(() => done());
        });
      },
    };
  });
}
