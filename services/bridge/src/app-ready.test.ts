import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { appAnswers } from "./agent-io";

const servers: Server[] = [];

async function serve(status: number): Promise<number> {
  const server = createServer((_request, response) => {
    response.writeHead(status);
    response.end("x");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("appAnswers", () => {
  it("counts 200 to 399 at the ready path, and any answer without one", async () => {
    expect(await appAnswers(await serve(200), "/health")).toBe(true);
    expect(await appAnswers(await serve(302), "/health")).toBe(true);
    expect(await appAnswers(await serve(503), "/health")).toBe(false);
    expect(await appAnswers(await serve(404), null)).toBe(true);
  });

  it("is not ready when nothing listens", async () => {
    const port = await serve(200);
    await new Promise((resolve) => servers.pop()?.close(resolve));
    expect(await appAnswers(port, null)).toBe(false);
  });
});
