import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../index";
import { extractForwardTarget } from "./broker";

const at = (path: string) => new URL(`https://oncue.example${path}`);

describe("extractForwardTarget", () => {
  it("reads the shape route's session, shape, rest and query", () => {
    expect(
      extractForwardTarget(at("/api/broker/sessions/sess_1/forward/anthropic-messages")),
    ).toEqual({
      sessionId: "sess_1",
      route: { shape: "anthropic-messages", rest: "", query: "" },
    });
    expect(
      extractForwardTarget(
        at("/api/broker/sessions/sess_1/forward/some-shape/models/m:streamGenerateContent?alt=sse"),
      ),
    ).toEqual({
      sessionId: "sess_1",
      route: { shape: "some-shape", rest: "/models/m:streamGenerateContent", query: "alt=sse" },
    });
  });

  it("reads the older route, which a running sandbox's bridge may still use, with no shape", () => {
    expect(extractForwardTarget(at("/api/broker/sessions/sess_1/v1/messages"))).toEqual({
      sessionId: "sess_1",
    });
  });

  it("matches nothing else", () => {
    for (const path of [
      "/api/broker/sessions/sess_1/forward/",
      "/api/broker/sessions/sess_1/forward/Bad_Shape",
      "/api/broker/sessions//forward/anthropic-messages",
      "/api/broker/sessions/sess_1/v1/responses",
      "/api/broker/sessions/sess_1",
    ]) {
      expect(extractForwardTarget(at(path))).toBeNull();
    }
  });
});

describe("the shape route in the Worker", () => {
  it.each([
    "/api/broker/sessions/sess_shape/forward/anthropic-messages",
    "/api/broker/sessions/sess_shape/v1/messages",
  ])("reaches the forward on %s, which refuses a request with no token", async (path) => {
    const context = createExecutionContext();
    const response = await worker.fetch(
      new Request(`https://oncue.example${path}`, { method: "POST", body: "{}" }),
      env,
      context,
    );
    await waitOnExecutionContext(context);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
  });
});
