import { request as httpRequest } from "node:http";
import { describe, expect, it } from "vitest";
import {
  planRelayRequest,
  RELAY_GOOGLE_PATH,
  RELAY_GOOGLE_STREAM_QUERY,
  RELAY_HOST,
  RELAY_MESSAGES_PATH,
  RELAY_RESPONSES_PATH,
  type RelayConfig,
  type RelayRequest,
} from "./relay";
import { startRelayServer } from "./relay-server";

const CONFIG: RelayConfig = {
  brokerOrigin: "https://oncue.example",
  sessionId: "sess_1",
  port: 8787,
};

const TOKEN = "mbt_session_token_value";
/** What every harness's client sends as `Host` to the relay on `CONFIG.port`, which the loopback guard requires. */
const HARNESS_HOST = "127.0.0.1:8787";
const SHAPE_ROUTE = "https://oncue.example/api/broker/sessions/sess_1/forward";

function request(overrides: Partial<RelayRequest> = {}): RelayRequest {
  return {
    method: "POST",
    path: RELAY_MESSAGES_PATH,
    headers: { host: HARNESS_HOST, "content-type": "application/json" },
    remoteAddress: RELAY_HOST,
    ...overrides,
  };
}

describe("the relay's Google paths", () => {
  it.each([
    ["/v1beta/models/gemini-4-hydrogen:streamGenerateContent", RELAY_GOOGLE_STREAM_QUERY],
    ["/v1/models/gemini-4-hydrogen:streamGenerateContent", RELAY_GOOGLE_STREAM_QUERY],
    ["/v1beta/models/gemini-3.8-flash:generateContent", ""],
    ["/v1/models/gemini-3.5-flash-lite:generateContent", undefined],
  ])("carries %s and its stream query to the broker's Google route", (path, query) => {
    const plan = planRelayRequest(
      CONFIG,
      TOKEN,
      request(query === undefined ? { path } : { path, query }),
    );
    const suffix = query === RELAY_GOOGLE_STREAM_QUERY ? `?${RELAY_GOOGLE_STREAM_QUERY}` : "";
    expect(plan).toEqual({
      kind: "forward",
      url: `${SHAPE_ROUTE}/google-generate-content${path}${suffix}`,
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    });
  });

  it.each([
    // A key in the query would be the agent's, and only the broker's credential may reach Google.
    ["/v1beta/models/gemini-4-hydrogen:streamGenerateContent", "alt=sse&key=sk-agent"],
    ["/v1beta/models/gemini-4-hydrogen:generateContent", "key=sk-agent"],
    ["/v1beta/models/gemini-4-hydrogen:streamGenerateContent", "alt=json"],
    // A model id outside the path's form, or a method the broker does not serve.
    ["/v1beta/models/../secrets:generateContent", ""],
    ["/v1beta/models/gemini 4:generateContent", ""],
    [`/v1beta/models/${"g".repeat(129)}:generateContent`, ""],
    ["/v1beta/models/gemini-4-hydrogen:countTokens", ""],
    ["/v2/models/gemini-4-hydrogen:generateContent", ""],
    ["/v1beta/models/gemini-4-hydrogen", ""],
    ["/v1beta/interactions", ""],
  ])("refuses %s with query %j", (path, query) => {
    expect(planRelayRequest(CONFIG, TOKEN, request({ path, query }))).toEqual({
      kind: "refused",
      reason: "path_not_served",
      status: 404,
    });
  });

  it("matches only whole paths of Google's form", () => {
    expect(RELAY_GOOGLE_PATH.test("/v1beta/models/m:generateContent")).toBe(true);
    expect(RELAY_GOOGLE_PATH.test("/x/v1beta/models/m:generateContent")).toBe(false);
    expect(RELAY_GOOGLE_PATH.test("/v1beta/models/m:generateContent/x")).toBe(false);
  });

  it("drops a query on the Messages and Responses paths, as before", () => {
    for (const [path, shape] of [
      [RELAY_MESSAGES_PATH, "anthropic-messages"],
      [RELAY_RESPONSES_PATH, "openai-responses"],
    ] as const) {
      expect(planRelayRequest(CONFIG, TOKEN, request({ path, query: "beta=true" }))).toMatchObject({
        kind: "forward",
        url: `${SHAPE_ROUTE}/${shape}`,
      });
    }
  });
});

describe("the relay's xAI header", () => {
  it("forwards the conversation id that keeps xAI's cache on one server", () => {
    const plan = planRelayRequest(
      CONFIG,
      TOKEN,
      request({
        path: RELAY_RESPONSES_PATH,
        headers: {
          host: HARNESS_HOST,
          "content-type": "application/json",
          "x-grok-conv-id": "conv-7",
        },
      }),
    );
    expect(plan).toMatchObject({
      kind: "forward",
      headers: { "x-grok-conv-id": "conv-7", authorization: `Bearer ${TOKEN}` },
    });
  });
});

describe("startRelayServer and Google's stream query", () => {
  /** One POST through the real server; the status and the broker URL it reached. */
  async function post(path: string): Promise<{ status: number; urls: string[] }> {
    const urls: string[] = [];
    const server = await startRelayServer({
      sessionId: "sess_1",
      fetchImpl: (async (input: string | URL | Request) => {
        urls.push(String(input));
        return new Response("data: {}\n\n", { status: 200 });
      }) as typeof fetch,
      onFailure: () => {},
      log: () => {},
    });
    try {
      server.setToken(TOKEN, new Date(Date.now() + 600_000).toISOString(), CONFIG.brokerOrigin);
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: RELAY_HOST,
            port: server.port,
            method: "POST",
            path,
            headers: { "content-type": "application/json" },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end("{}");
      });
      return { status, urls };
    } finally {
      await server.close();
    }
  }

  it("carries the stream query from the agent's request to the broker", async () => {
    const path = "/v1beta/models/gemini-4-hydrogen:streamGenerateContent";
    expect(await post(`${path}?alt=sse`)).toEqual({
      status: 200,
      urls: [`${SHAPE_ROUTE}/google-generate-content${path}?alt=sse`],
    });
  });

  it("refuses a Google request whose query carries anything else, without reaching the broker", async () => {
    expect(
      await post("/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse&key=sk-agent"),
    ).toEqual({ status: 404, urls: [] });
  });
});
