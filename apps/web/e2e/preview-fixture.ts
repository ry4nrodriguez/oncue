// The live preview's fixture app (record 09): a repository's `start` that runs
// with nothing but Node, a page that counts WebSocket messages from its own
// server, and a second page. The WebSocket is written by hand here because the
// sandbox's work tree has no packages installed.

import { slotPorts } from "../../../scripts/dev-ports.mjs";

/** Inside the slot's own block of ports, so two stacks side by side never share it. */
const FIXTURE_APP_PORT = slotPorts().app + 20;

const SERVER = `import { createHash } from "node:crypto";
import { createServer } from "node:http";
const PAGE = '<!doctype html><title>Fixture</title><h1 id="title">Preview fixture</h1>' +
  '<p id="ticks">0</p><script>const s=new WebSocket((location.protocol==="https:"?"wss":"ws")+"://"+location.host+"/ticks");' +
  's.onmessage=(e)=>{document.getElementById("ticks").textContent=e.data};</script>';
const server = createServer((req, res) => {
  if (req.url === "/about") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<!doctype html><title>About</title><h1 id="title">About the fixture</h1>');
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(PAGE);
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  let n = 0;
  const timer = setInterval(() => {
    const text = Buffer.from(String(++n));
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
  }, 300);
  socket.on("data", () => {});
  socket.on("error", () => clearInterval(timer));
  socket.on("close", () => clearInterval(timer));
});
server.listen(${FIXTURE_APP_PORT}, "127.0.0.1");
`;

/** The files of a repository whose app the Preview tab can run. */
export const PREVIEW_REPOSITORY_FILES: Readonly<Record<string, string>> = {
  ".oncue/project.yaml": [
    "version: 1",
    "start:",
    "  command: node server.mjs",
    `  port: ${FIXTURE_APP_PORT}`,
    "  ready_path: /",
    "  ready_timeout_seconds: 30",
    "",
  ].join("\n"),
  "server.mjs": SERVER,
};
