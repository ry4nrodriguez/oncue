import type { ToolConnectionRow } from "@oncue/client";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionsSection } from "./ConnectionsSection";

const NOTION = {
  id: "notion",
  name: "Notion",
  blurb: "Let a session read pages.",
  removeAccessHint: "In Notion, open Settings, then Connections, and remove OnCue.",
  tools: [
    { name: "search", kind: "read", description: "Search the workspace." },
    { name: "read_page", kind: "read", description: "Read one page." },
  ],
};

const ROW: ToolConnectionRow = {
  connectionId: "tc_1",
  provider: "notion",
  status: "active",
  available: true,
  outsideWorkspaceName: "Acme",
  connectedAt: "2026-12-03T09:00:00.000Z",
  reconnectBy: "2027-06-01T09:00:00.000Z",
};

const NOW = () => new Date("2026-12-03T10:00:00.000Z");

type Answer = { status: number; body: unknown };
type Calls = { method: string; path: string; body: unknown }[];

function json({ status, body }: Answer): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A fetch that answers by method and path, and records each call. */
function serve(answers: Record<string, Answer | (() => Answer)>): Calls {
  const calls: Calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({
        method,
        path,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const answer = answers[`${method} ${path}`];
      if (answer === undefined) {
        throw new Error(`unexpected ${method} ${path}`);
      }
      return json(typeof answer === "function" ? answer() : answer);
    }),
  );
  return calls;
}

const list = (connections: unknown[], providers: unknown[] = [NOTION]): Answer => ({
  status: 200,
  body: { providers, connections },
});

let shownAddress = "";
function Address() {
  const location = useLocation();
  shownAddress = `${location.pathname}${location.hash}`;
  return null;
}

function renderAt(entry = "/settings/connections", leaveFor = vi.fn()) {
  render(
    <StrictMode>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route
            path="/settings/connections"
            element={
              <>
                <ConnectionsSection leaveFor={leaveFor} now={NOW} />
                <Address />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
  return leaveFor;
}

beforeEach(() => {
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Connections: not connected", () => {
  it("offers Connect on one row, without the tool list", async () => {
    serve({ "GET /api/connections": list([]) });
    renderAt();
    const section = await screen.findByRole("region", { name: "Notion" });
    expect(within(section).getByRole("button", { name: "Connect" })).not.toBeNull();
    expect(section.textContent).toBe("NotionNot connectedConnect");
  });

  it("starts the sign-in for the web and leaves for the vendor's page", async () => {
    const calls = serve({
      "GET /api/connections": list([]),
      "POST /api/connections/notion/start": {
        status: 200,
        body: { authorizeUrl: "http://127.0.0.1:5196/authorize?x=1" },
      },
    });
    const leaveFor = renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(leaveFor).toHaveBeenCalledWith("http://127.0.0.1:5196/authorize?x=1"),
    );
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ returnTo: "web" });
    expect(window.sessionStorage.getItem("oncue.connections.pending")).toBe("notion");
  });

  it.each([
    [{ status: 502, body: { error: "client_refused" } }, "did not accept this OnCue address"],
    [{ status: 502, body: { error: "vendor_mismatch" } }, "did not accept this OnCue address"],
    [{ status: 503, body: { error: "vendor_unreachable" } }, "Notion did not answer"],
    [{ status: 404, body: { error: "unknown_provider" } }, "not offered on this OnCue"],
    [{ status: 404, body: { error: "not_found" } }, "This sign-in has ended"],
    [{ status: 400, body: { error: "bad_return" } }, "This sign-in has ended"],
    [{ status: 403, body: {} }, "don't have access"],
    [{ status: 500, body: {} }, "couldn't be reached"],
  ])("says why a start failed: %j", async (answer, words) => {
    serve({ "GET /api/connections": list([]), "POST /api/connections/notion/start": answer });
    const leaveFor = renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    expect((await screen.findByRole("alert")).textContent).toContain(words);
    expect(leaveFor).not.toHaveBeenCalled();
  });

  it("says when the deployment offers nothing", async () => {
    serve({ "GET /api/connections": list([], []) });
    renderAt();
    expect(await screen.findByText(/No connections are offered/)).not.toBeNull();
  });

  it.each([
    [{ status: 401, body: {} }, "don't have access"],
    [{ status: 500, body: {} }, "couldn't load your connections"],
  ])("says when the list cannot be read: %j", async (answer, words) => {
    serve({ "GET /api/connections": answer });
    renderAt();
    expect(await screen.findByText(new RegExp(words))).not.toBeNull();
  });
});

describe("Connections: coming back from the sign-in", () => {
  it("finishes once, clears the finish value from the address, and names the provider", async () => {
    window.sessionStorage.setItem("oncue.connections.pending", "notion");
    const calls = serve({
      "POST /api/connections/finish": { status: 200, body: { connection: ROW } },
      "GET /api/connections": list([ROW]),
    });
    renderAt("/settings/connections#flow=f1&finish=x1");
    expect((await screen.findByRole("status")).textContent).toBe("Notion connected.");
    expect(calls.filter((call) => call.path === "/api/connections/finish")).toEqual([
      { method: "POST", path: "/api/connections/finish", body: { flow: "f1", finish: "x1" } },
    ]);
    expect(shownAddress).toBe("/settings/connections");
    expect(window.sessionStorage.getItem("oncue.connections.pending")).toBeNull();
  });

  it.each([
    [{ status: 410, body: {} }, "This sign-in has ended"],
    [{ status: 422, body: {} }, "Notion did not accept the sign-in"],
    [{ status: 503, body: { error: "vendor_unreachable" } }, "Notion did not answer"],
    [{ status: 409, body: {} }, "same Notion account finished first"],
    [{ status: 403, body: {} }, "don't have access"],
    [{ status: 500, body: {} }, "couldn't be reached"],
  ])("says why a finish failed: %j", async (answer, words) => {
    window.sessionStorage.setItem("oncue.connections.pending", "notion");
    serve({ "POST /api/connections/finish": answer, "GET /api/connections": list([]) });
    renderAt("/settings/connections#flow=f1&finish=x1");
    expect((await screen.findByRole("alert")).textContent).toContain(words);
  });

  it("says 'the service' when it cannot know which one was left for", async () => {
    serve({
      "POST /api/connections/finish": { status: 422, body: {} },
      "GET /api/connections": list([]),
    });
    renderAt("/settings/connections#flow=f1&finish=x1");
    expect((await screen.findByRole("alert")).textContent).toContain("The service did not accept");
  });

  it("reads a decline and an ended sign-in without posting anything", async () => {
    window.sessionStorage.setItem("oncue.connections.pending", "notion");
    const calls = serve({ "GET /api/connections": list([]) });
    renderAt("/settings/connections#result=declined");
    expect((await screen.findByRole("alert")).textContent).toContain("Notion was not connected");
    cleanup();
    renderAt("/settings/connections#result=ended");
    expect((await screen.findByRole("alert")).textContent).toContain("This sign-in has ended");
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(shownAddress).toBe("/settings/connections");
  });

  it("keeps working when storage is blocked", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    serve({
      "GET /api/connections": list([]),
      "POST /api/connections/notion/start": {
        status: 200,
        body: { authorizeUrl: "https://mcp.notion.com/authorize" },
      },
    });
    const leaveFor = renderAt("/settings/connections#result=declined");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The service was not connected",
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    await waitFor(() => expect(leaveFor).toHaveBeenCalled());
  });
});

describe("Connections: connected", () => {
  it("shows the workspace and when to reconnect", async () => {
    serve({ "GET /api/connections": list([ROW]) });
    renderAt();
    const section = await screen.findByRole("region", { name: "Notion" });
    expect(section.textContent).toContain("Acme");
    expect(section.textContent).toContain("Acme · Reconnect by 1 Jun 2027");
    expect(within(section).queryByRole("button", { name: "Connect" })).toBeNull();
    expect(section.textContent).not.toContain("Sign-in ends soon");
  });

  it("names a workspace Notion did not name, and warns near the limit", async () => {
    serve({
      "GET /api/connections": list([
        {
          ...ROW,
          outsideWorkspaceName: null,
          connectedAt: null,
          reconnectBy: "2026-12-10T00:00:00.000Z",
        },
      ]),
    });
    renderAt();
    const section = await screen.findByRole("region", { name: "Notion" });
    expect(section.textContent).toContain("Notion workspace");
    expect(section.textContent).toContain("Sign-in ends soon");
  });

  it.each([
    [{ status: 200, body: { ok: true, missing: [] } }, "status", "Every tool OnCue uses is there"],
    [
      { status: 200, body: { ok: true, missing: ["read_view"] } },
      "alert",
      "no longer offers: read_view",
    ],
    [{ status: 409, body: {} }, "alert", "Notion needs to be reconnected"],
    [{ status: 503, body: { error: "unavailable" } }, "alert", "Notion did not answer"],
    [{ status: 404, body: {} }, "alert", "This sign-in has ended"],
    [{ status: 401, body: {} }, "alert", "don't have access"],
    [{ status: 500, body: {} }, "alert", "couldn't be reached"],
  ])("tests the connection: %j", async (answer, role, words) => {
    serve({ "GET /api/connections": list([ROW]), "POST /api/connections/tc_1/test": answer });
    renderAt();
    fireEvent.click(await screen.findByRole("button", { name: "Test the Notion connection Acme" }));
    expect((await screen.findByRole(role)).textContent).toContain(words);
  });

  it("reconnects through a new sign-in that names the row it replaces", async () => {
    const calls = serve({
      "GET /api/connections": list([ROW]),
      "POST /api/connections/notion/start": {
        status: 200,
        body: { authorizeUrl: "https://mcp.notion.com/authorize" },
      },
    });
    const leaveFor = renderAt();
    fireEvent.click(
      await screen.findByRole("button", { name: "Reconnect the Notion connection Acme" }),
    );
    await waitFor(() => expect(leaveFor).toHaveBeenCalled());
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      returnTo: "web",
      reconnects: "tc_1",
    });
  });

  it("asks for a reconnect, and offers no Test, when the grant has ended", async () => {
    serve({ "GET /api/connections": list([{ ...ROW, status: "reauth_required" }]) });
    renderAt();
    const section = await screen.findByRole("region", { name: "Notion" });
    expect(section.textContent).toContain("Notion needs to be reconnected.");
    expect(within(section).queryByRole("button", { name: /^Test/ })).toBeNull();
    expect(within(section).getByRole("button", { name: /^Reconnect/ })).not.toBeNull();
  });

  it("offers only Disconnect when the deployment turned the provider off", async () => {
    serve({
      "GET /api/connections": list([
        { ...ROW, available: false },
        { ...ROW, connectionId: "tc_2", provider: "retired" },
      ]),
    });
    renderAt();
    const section = await screen.findByRole("region", { name: "Notion" });
    expect(section.textContent).toContain("turned off on this OnCue");
    expect(within(section).queryByRole("button", { name: /^Reconnect/ })).toBeNull();
    expect(screen.getByText(/retired: retired is turned off/)).not.toBeNull();
  });
});

describe("Connections: disconnect", () => {
  /** Lists the rows until the delete answers, and none after, as the Worker would. */
  async function openDialog(answer: Answer, rows: unknown[] = [ROW]) {
    let listed = rows;
    serve({
      "GET /api/connections": () => list(listed),
      "DELETE /api/connections/tc_1": () => {
        listed = [];
        return answer;
      },
    });
    renderAt();
    return screen.findByRole("button", { name: /^Disconnect/ });
  }

  it.each([
    ["revoked", "status", "Notion confirmed OnCue's access is removed"],
    ["not_needed", "status", "Notion had already ended OnCue's access"],
    ["unconfirmed", "alert", "open Settings, then Connections, and remove OnCue"],
  ])("says what Notion confirmed: %s", async (vendor, role, words) => {
    fireEvent.click(await openDialog({ status: 200, body: { disconnected: true, vendor } }));
    const dialog = await screen.findByTestId("disconnect-dialog");
    expect(dialog.textContent).toContain("Disconnect Notion?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect((await screen.findByRole(role)).textContent).toContain(words);
    await waitFor(() => expect(screen.queryByTestId("disconnect-dialog")).toBeNull());
    expect(await screen.findByRole("button", { name: "Connect" })).not.toBeNull();
  });

  it("shows the newest read when an older one answers after it", async () => {
    const pending: ((answer: Answer) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (path: string) =>
          new Promise<Response>((resolve) => {
            expect(path).toBe("/api/connections");
            pending.push((answer) => resolve(json(answer)));
          }),
      ),
    );
    renderAt();
    // StrictMode mounts twice, so the page reads twice; the second is the newest.
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      pending[1]?.(list([]));
    });
    expect(await screen.findByRole("button", { name: "Connect" })).not.toBeNull();
    await act(async () => {
      pending[0]?.(list([ROW]));
    });
    expect(screen.queryByRole("button", { name: /^Disconnect/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Connect" })).not.toBeNull();
  });

  it("says when the connection was already gone", async () => {
    fireEvent.click(await openDialog({ status: 404, body: {} }));
    const dialog = await screen.findByTestId("disconnect-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect((await screen.findByRole("status")).textContent).toContain("already removed");
  });

  it("keeps the dialog open and says so when the disconnect fails", async () => {
    fireEvent.click(await openDialog({ status: 500, body: {} }));
    const dialog = await screen.findByTestId("disconnect-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "could not be disconnected",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("disconnect-dialog")).toBeNull());
  });

  it("disconnects a row whose provider this build does not list", async () => {
    fireEvent.click(
      await openDialog({ status: 200, body: { disconnected: true, vendor: "unconfirmed" } }, [
        { ...ROW, provider: "retired" },
      ]),
    );
    const dialog = await screen.findByTestId("disconnect-dialog");
    expect(dialog.textContent).toContain("Disconnect retired?");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    });
    expect((await screen.findByRole("alert")).textContent).toContain("retired did not confirm");
  });
});
