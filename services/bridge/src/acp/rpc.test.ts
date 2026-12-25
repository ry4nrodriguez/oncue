import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRpcConnection,
  GARBLED_RAW_CHARS,
  MAX_INBOUND_REQUESTS,
  RPC_INTERNAL_ERROR,
  RpcError,
  type RpcHandlers,
} from "./rpc";
import { linePair } from "./scripted-agent";

function setup() {
  const pair = linePair();
  const fromClient: Record<string, unknown>[] = [];
  pair.agent.onLine((line) => fromClient.push(JSON.parse(line) as Record<string, unknown>));
  const handlers: RpcHandlers = {
    onRequest: vi.fn(),
    onNotification: vi.fn(),
    onGarbled: vi.fn(),
    onClose: vi.fn(),
  };
  const rpc = createRpcConnection(pair.client, handlers);
  const agentSends = (message: Record<string, unknown>) =>
    pair.agent.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { pair, rpc, handlers, fromClient, agentSends, flush };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the ACP connection", () => {
  it("sends numbered requests and resolves each with its own answer", async () => {
    const { rpc, fromClient, agentSends, flush } = setup();
    const first = rpc.request("a", { x: 1 }, 1_000);
    const second = rpc.request("b", {}, null);
    await flush();
    expect(fromClient).toEqual([
      { jsonrpc: "2.0", id: 1, method: "a", params: { x: 1 } },
      { jsonrpc: "2.0", id: 2, method: "b", params: {} },
    ]);
    agentSends({ id: 2, result: "two" });
    agentSends({ id: 1, result: "one" });
    expect(await first).toBe("one");
    expect(await second).toBe("two");
  });

  it("rejects with the agent's error, or a general one when it gives no code or text", async () => {
    const { rpc, agentSends, flush } = setup();
    const coded = rpc.request("a", {}, null);
    const bare = rpc.request("b", {}, null);
    await flush();
    agentSends({ id: 1, error: { code: -32002, message: "nope" } });
    agentSends({ id: 2, error: {} });
    await expect(coded).rejects.toEqual(new RpcError(-32002, "nope"));
    await expect(bare).rejects.toMatchObject({ code: RPC_INTERNAL_ERROR, message: "b failed" });
  });

  it("gives up on a request past its timeout, and treats its late answer as noise", async () => {
    vi.useFakeTimers();
    const { rpc, handlers, agentSends } = setup();
    const waiting = rpc.request("slow", {}, 50);
    const caught = waiting.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(50);
    expect(await caught).toMatchObject({ message: "slow got no answer in 50 ms" });
    agentSends({ id: 1, result: "late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(handlers.onGarbled).toHaveBeenCalledWith('{"jsonrpc":"2.0","id":1,"result":"late"}');
  });

  it("hands on the agent's requests and notifications, and answers each request once", async () => {
    const { rpc, handlers, fromClient, agentSends, flush } = setup();
    agentSends({ id: "x", method: "ask", params: { q: 1 } });
    agentSends({ id: 7, method: "ask2" });
    agentSends({ method: "note", params: [1] });
    await flush();
    expect(handlers.onRequest).toHaveBeenCalledWith("x", "ask", { q: 1 });
    expect(handlers.onRequest).toHaveBeenCalledWith(7, "ask2", undefined);
    expect(handlers.onNotification).toHaveBeenCalledWith("note", [1]);
    expect(rpc.isOpen("x")).toBe(true);
    // A string id and a number id with the same text are different requests.
    expect(rpc.isOpen("7")).toBe(false);
    rpc.respond("x", { ok: true });
    rpc.respond("x", { again: true });
    rpc.fail(7, -1, "no");
    rpc.fail(7, -1, "again");
    rpc.notify("tell", { a: 1 });
    await flush();
    expect(fromClient).toEqual([
      { jsonrpc: "2.0", id: "x", result: { ok: true } },
      { jsonrpc: "2.0", id: 7, error: { code: -1, message: "no" } },
      { jsonrpc: "2.0", method: "tell", params: { a: 1 } },
    ]);
    expect(rpc.isOpen("x")).toBe(false);
  });

  it(`refuses an agent request past ${MAX_INBOUND_REQUESTS} open ones without handing it on`, async () => {
    const { handlers, fromClient, agentSends, flush } = setup();
    for (let id = 1; id <= MAX_INBOUND_REQUESTS + 1; id += 1) {
      agentSends({ id, method: "ask" });
    }
    await flush();
    expect(handlers.onRequest).toHaveBeenCalledTimes(MAX_INBOUND_REQUESTS);
    expect(fromClient).toEqual([
      {
        jsonrpc: "2.0",
        id: MAX_INBOUND_REQUESTS + 1,
        error: { code: RPC_INTERNAL_ERROR, message: "too many open requests" },
      },
    ]);
  });

  it("reports what is not a message it understands, cut to a bound", async () => {
    const { handlers, pair, flush } = setup();
    const long = `x${"y".repeat(GARBLED_RAW_CHARS)}`;
    for (const line of [long, "[1]", '{"id":{},"method":"m"}', '{"id":"s","result":1}', "null"]) {
      pair.agent.send(line);
    }
    await flush();
    expect(vi.mocked(handlers.onGarbled).mock.calls.map(([raw]) => raw)).toEqual([
      long.slice(0, GARBLED_RAW_CHARS),
      "[1]",
      '{"id":{},"method":"m"}',
      '{"id":"s","result":1}',
      "null",
    ]);
  });

  it("rejects every waiting request when the channel closes, and sends nothing after", async () => {
    const { rpc, handlers, pair, fromClient, flush } = setup();
    const timed = rpc.request("a", {}, 1_000);
    const open = rpc.request("b", {}, null);
    await flush();
    pair.agent.close();
    await expect(timed).rejects.toMatchObject({ message: "the agent's connection closed" });
    await expect(open).rejects.toMatchObject({ message: "the agent's connection closed" });
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
    expect(rpc.closed).toBe(true);
    await expect(rpc.request("c", {}, null)).rejects.toMatchObject({
      message: "the agent's connection closed",
    });
    rpc.notify("n", {});
    rpc.close();
    await flush();
    expect(fromClient.map((message) => message.method)).toEqual(["a", "b"]);
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
  });

  it("closes its own channel on request", () => {
    const { rpc, handlers } = setup();
    rpc.close();
    expect(rpc.closed).toBe(true);
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
  });
});
