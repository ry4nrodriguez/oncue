/**
 * The phone's sign-in to an outside service: what it sends, how it reads the
 * address it is sent back to, and that a finish value is spent once whichever
 * path receives it first.
 */
import { describe, expect, it, jest } from "@jest/globals";
import { fakeApi } from "../screens/screen-harness.test-helper";
import {
  claimFlow,
  finishFromReturn,
  type OpenSheet,
  readReturnAddress,
  signInToConnection,
} from "./connection-sign-in";

const ROW = {
  connectionId: "tc_1",
  provider: "notion",
  status: "active",
  available: true,
  outsideWorkspaceName: "Acme",
  connectedAt: "2026-12-03T09:00:00.000Z",
  reconnectBy: null,
};

const RETURN = "oncue://connections/finished";
const STARTED = { status: 200, body: { authorizeUrl: "https://mcp.notion.com/authorize?x=1" } };

let flowCounter = 0;
const nextFlow = () => {
  flowCounter += 1;
  return `flow_${flowCounter}`;
};

describe("reading the return address", () => {
  it("reads the query, ignores a fragment, and finds nothing without one", () => {
    expect(readReturnAddress(`${RETURN}?flow=f&finish=x#frag`)).toEqual({
      kind: "finish",
      flow: "f",
      finish: "x",
    });
    expect(readReturnAddress(`${RETURN}?result=declined`)).toEqual({ kind: "declined" });
    expect(readReturnAddress(RETURN)).toBeNull();
  });
});

describe("signing in", () => {
  it("starts for the phone with its return address, opens the sheet, and finishes", async () => {
    const flow = nextFlow();
    const { api, calls } = fakeApi({
      "POST /api/connections/notion/start": STARTED,
      "POST /api/connections/finish": { status: 200, body: { connection: ROW } },
    });
    const openSheet = jest.fn<OpenSheet>(async () => ({
      type: "success",
      url: `${RETURN}?flow=${flow}&finish=secret_value`,
    }));
    const outcome = await signInToConnection({
      api,
      providerId: "notion",
      reconnects: null,
      returnAddress: RETURN,
      openSheet,
    });
    expect(outcome).toEqual({
      kind: "finished",
      result: { kind: "connected", connection: ROW },
    });
    expect(openSheet).toHaveBeenCalledWith("https://mcp.notion.com/authorize?x=1", RETURN);
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", "/api/connections/notion/start", { returnTo: "phone", returnAddress: RETURN }],
      ["POST", "/api/connections/finish", { flow, finish: "secret_value" }],
    ]);
  });

  it("names the connection a reconnect replaces", async () => {
    const { api, calls } = fakeApi({ "POST /api/connections/notion/start": STARTED });
    await signInToConnection({
      api,
      providerId: "notion",
      reconnects: "tc_1",
      returnAddress: RETURN,
      openSheet: async () => ({ type: "cancel" }),
    });
    expect(calls[0]?.body).toEqual({
      returnTo: "phone",
      returnAddress: RETURN,
      reconnects: "tc_1",
    });
  });

  it("opens nothing when the Worker will not start", async () => {
    const { api } = fakeApi({
      "POST /api/connections/notion/start": { status: 502, body: { error: "client_refused" } },
    });
    const openSheet = jest.fn<OpenSheet>();
    expect(
      await signInToConnection({
        api,
        providerId: "notion",
        reconnects: null,
        returnAddress: RETURN,
        openSheet,
      }),
    ).toEqual({ kind: "not_started", result: { kind: "failed", reason: "vendor_refused" } });
    expect(openSheet).not.toHaveBeenCalled();
  });

  it.each([
    ["closes", async () => ({ type: "dismiss" as const })],
    [
      "fails to open",
      async () => {
        throw new Error("no browser");
      },
    ],
  ])("reports closed when the sheet %s", async (_label, openSheet) => {
    const { api, calls } = fakeApi({ "POST /api/connections/notion/start": STARTED });
    expect(
      await signInToConnection({
        api,
        providerId: "notion",
        reconnects: null,
        returnAddress: RETURN,
        openSheet,
      }),
    ).toEqual({ kind: "closed" });
    expect(calls).toHaveLength(1);
  });

  it.each([
    [`${RETURN}?result=declined`, { kind: "declined" }],
    [`${RETURN}?result=ended`, { kind: "ended" }],
    [RETURN, { kind: "ended" }],
  ])("reads %s without posting a finish", async (url, outcome) => {
    const { api, calls } = fakeApi({ "POST /api/connections/notion/start": STARTED });
    expect(
      await signInToConnection({
        api,
        providerId: "notion",
        reconnects: null,
        returnAddress: RETURN,
        openSheet: async () => ({ type: "success", url }),
      }),
    ).toEqual(outcome);
    expect(calls).toHaveLength(1);
  });
});

describe("spending the answer once", () => {
  it("lets only the first path finish a flow", async () => {
    const flow = nextFlow();
    const { api, calls } = fakeApi({
      "POST /api/connections/finish": { status: 200, body: { connection: ROW } },
    });
    const url = `${RETURN}?flow=${flow}&finish=x`;
    expect((await finishFromReturn(api, url)).kind).toBe("finished");
    expect(await finishFromReturn(api, url)).toEqual({ kind: "already_handled" });
    expect(calls).toHaveLength(1);
    expect(claimFlow(flow)).toBe(false);
    expect(claimFlow(nextFlow())).toBe(true);
  });
});
