// The workspace object and its socket route: who may hold a socket, what it
// hears, and that an idle one costs the object nothing.

import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { KEEPALIVE_REPLY, KEEPALIVE_REQUEST, WORKSPACE_SOCKET_PATH } from "@oncue/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { createAllowlistCache } from "../auth/allowlist";
import { deriveWorkspaceId } from "../auth/register";
import { handleArchiveSession } from "../routes/session-archive";
import { handleDeleteSession } from "../routes/session-delete";
import { handleCreateSession, realObjectCaller } from "../routes/sessions";
import { type ClerkDouble, createClerkDouble } from "../test/clerk-double";
import {
  holdListSocket,
  type ListSocket,
  openListSocket,
  workspaceStub,
} from "../test/list-socket";
import { waitFor } from "../test/session-world";
import { signalListChanged } from "./signal";
import { WORKSPACE_ID_HEADER } from "./workspace-object";
import { handleWorkspaceUpgrade } from "./ws";

const URL_OF = `https://oncue.example${WORKSPACE_SOCKET_PATH}`;
const CONNECTED = '{"type":"workspace.connected"}';
const CHANGED = '{"type":"workspace.list_changed","pace":"now"}';

function envFor(double: ClerkDouble, allowed: string): Env {
  return { ...env, CLERK_JWT_KEY: double.jwtKey, ONCUE_USER_ALLOWLIST: allowed } as unknown as Env;
}

async function upgrade(
  double: ClerkDouble,
  allowed: string,
  headers: Record<string, string>,
): Promise<Response> {
  return handleWorkspaceUpgrade(
    new Request(URL_OF, { headers: { Upgrade: "websocket", ...headers } }),
    envFor(double, allowed),
    createAllowlistCache(),
  );
}

async function cookieOf(double: ClerkDouble, subject: string): Promise<string> {
  return (await double.requestAs(subject, URL_OF)).headers.get("cookie") as string;
}

describe("the workspace socket's route", () => {
  it("holds a browser's socket by its cookie and a phone's by its bearer, on the caller's own workspace", async () => {
    const double = await createClerkDouble();
    const browser = holdListSocket(
      await upgrade(double, "list_alice", { cookie: await cookieOf(double, "list_alice") }),
    );
    const phone = holdListSocket(
      await upgrade(double, "list_alice", {
        Authorization: `Bearer ${await double.tokenFor("list_alice", URL_OF)}`,
        // React Native puts the socket URL's own origin on its handshake.
        Origin: "https://oncue.example",
      }),
    );
    const other = holdListSocket(
      await upgrade(double, "list_bob", { cookie: await cookieOf(double, "list_bob") }),
    );
    await signalListChanged(env, await deriveWorkspaceId("list_alice"), "now");
    await waitFor(() => browser.frames.length === 2 && phone.frames.length === 2, "both told");
    expect(browser.frames).toEqual([CONNECTED, CHANGED]);
    expect(phone.frames).toEqual([CONNECTED, CHANGED]);
    expect(other.frames).toEqual([CONNECTED]);
  });

  it("closes a socket with no credential, a forged one, or an account not allowed, having told it nothing", async () => {
    const double = await createClerkDouble();
    const refusals: Array<readonly [Record<string, string>, number]> = [
      [{}, 4401],
      [{ Authorization: "Bearer forged" }, 4401],
      [{ cookie: `__session=${await double.forgedFor("list_alice", URL_OF)}` }, 4401],
      [{ cookie: await cookieOf(double, "list_mallory") }, 4403],
    ];
    for (const [headers, code] of refusals) {
      const refused = holdListSocket(await upgrade(double, "list_alice", headers));
      await waitFor(() => refused.closeCode() !== null, "the refusal");
      expect(refused.closeCode()).toBe(code);
      expect(refused.frames).toEqual([]);
    }
  });

  it("is reached through the Worker, which refuses another site's page and a plain request", async () => {
    const crossSite = await SELF.fetch(URL_OF, {
      headers: { Upgrade: "websocket", Origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
    expect((await SELF.fetch(URL_OF)).status).toBe(426);
  });
});

describe("the workspace object", () => {
  it("refuses a socket whose workspace is missing or is not its own, and any other request", async () => {
    const stub = workspaceStub("ws_list_mine");
    const refusals: Array<Record<string, string>> = [
      {},
      { [WORKSPACE_ID_HEADER]: "ws_list_other" },
    ];
    for (const headers of refusals) {
      const refused = holdListSocket(
        await stub.fetch(
          new Request("https://workspace/client", {
            headers: { Upgrade: "websocket", ...headers },
          }),
        ),
      );
      await waitFor(() => refused.closeCode() === 4403, "the refusal");
      expect(refused.frames).toEqual([]);
    }
    expect((await stub.fetch("https://workspace/client")).status).toBe(404);
  });

  it("answers the keepalive without waking, and still tells its sockets after hibernating", async () => {
    const list = await openListSocket("ws_list_hibernates");
    const stub = workspaceStub("ws_list_hibernates");
    await waitFor(() => list.frames.length === 1, "connected");
    await evictDurableObject(stub);
    list.socket.send(KEEPALIVE_REQUEST);
    await waitFor(() => list.frames.length === 2, "the keepalive's reply");
    expect(list.frames[1]).toBe(KEEPALIVE_REPLY);
    expect(list.closeCode()).toBeNull();
    const answeredAt = await runInDurableObject(stub, (_instance, state) => {
      const [server] = state.getWebSockets();
      return server === undefined ? null : state.getWebSocketAutoResponseTimestamp(server);
    });
    expect(answeredAt).not.toBeNull();
    await evictDurableObject(stub);
    await stub.listChanged("now");
    await waitFor(() => list.paces().length === 1, "the change after hibernating");
  });

  it("stores nothing and leaves no alarm", async () => {
    const stub = workspaceStub("ws_list_hibernates");
    await stub.listChanged("soon");
    expect(
      await runInDurableObject(stub, async (_instance, state) => [
        (await state.storage.list()).size,
        await state.storage.getAlarm(),
      ]),
    ).toEqual([0, null]);
  });

  it("closes a socket that sends anything but the keepalive, and passes over one still closing", async () => {
    const list = await openListSocket("ws_list_talks");
    const quiet = await openListSocket("ws_list_talks");
    list.socket.send("hello");
    await waitFor(() => list.closeCode() !== null, "the close");
    expect(list.closeCode()).toBe(1008);

    const stub = workspaceStub("ws_list_talks");
    await runInDurableObject(stub, (instance, state) => {
      for (const ws of state.getWebSockets()) {
        ws.close(1000, "going");
      }
      // Listed until the peer answers; a send to one would throw.
      instance.listChanged("now");
    });
    await waitFor(() => quiet.closeCode() !== null, "the second close");
    expect(quiet.paces()).toEqual([]);
  });

  it("reports a signal that could not be taken instead of throwing it", async () => {
    const broken = {
      ...env,
      WORKSPACE: {
        idFromName: (name: string) => env.WORKSPACE.idFromName(name),
        get: () => ({ listChanged: () => Promise.reject(new Error("over quota")) }),
      },
    } as unknown as Env;
    expect(await signalListChanged(broken, "ws_list_broken", "now")).toBe(false);
    expect(await signalListChanged(env, "ws_list_broken", "now")).toBe(true);
  });
});

describe("the routes that change the list", () => {
  const SUBJECT = "list_routes";
  let list: ListSocket;

  async function stateOf(sessionId: string): Promise<string | undefined> {
    return (
      await env.DB.prepare("SELECT state FROM session_index WHERE session_id = ?")
        .bind(sessionId)
        .first<{ state: string }>()
    )?.state;
  }

  async function insertSession(sessionId: string): Promise<void> {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO session_index (session_id, workspace_id, state, created_at, updated_at)
       VALUES (?, ?, 'active', ?, ?)`,
    )
      .bind(sessionId, await deriveWorkspaceId(SUBJECT), now, now)
      .run();
  }

  beforeEach(async () => {
    list = await openListSocket(await deriveWorkspaceId(SUBJECT));
    await waitFor(() => list.frames.length === 1, "connected");
  });

  it("signal an archive and a restore after the row is written, and nothing when the object refuses", async () => {
    await insertSession("sess_list_archive");
    const double = await createClerkDouble();
    const act = async (archived: boolean, kind: string) =>
      handleArchiveSession(
        await double.requestAs(SUBJECT, "https://oncue.example/api/x", { method: "POST" }),
        envFor(double, SUBJECT),
        { sessionId: "sess_list_archive", archived },
        { call: async () => Response.json({ kind }) },
        createAllowlistCache(),
      );
    expect((await act(true, "run_open")).status).toBe(409);
    expect((await act(true, "archived")).status).toBe(200);
    await waitFor(() => list.paces().length === 1, "the archive");
    expect(await stateOf("sess_list_archive")).toBe("archived");
    expect((await act(false, "active")).status).toBe(200);
    await waitFor(() => list.paces().length === 2, "the restore");
    expect(list.paces()).toEqual(["now", "now"]);
  });

  it("signal a delete once the row is marked, before the object's stop has answered", async () => {
    await insertSession("sess_list_delete");
    const double = await createClerkDouble();
    let finishStop = (_response: Response): void => undefined;
    const answered = handleDeleteSession(
      await double.requestAs(SUBJECT, "https://oncue.example/api/x"),
      envFor(double, SUBJECT),
      "sess_list_delete",
      {
        callDelete: () =>
          new Promise((resolve) => {
            finishStop = resolve;
          }),
        startDeletion: () => undefined,
      },
      createAllowlistCache(),
    );
    await waitFor(() => list.paces().length === 1, "the delete");
    expect(await stateOf("sess_list_delete")).toBe("deletion_pending");
    await waitFor(async () => {
      finishStop(Response.json({}));
      return (await Promise.race([answered, null])) !== null;
    }, "the answer");
  });

  it("find a created session listed the moment it is answered, and hear of it", async () => {
    const double = await createClerkDouble();
    const response = await handleCreateSession(
      await double.requestAs(SUBJECT, "https://oncue.example/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          commandId: "cmd_list_create",
          instruction: { messageId: "msg_1", text: "Fix it", attachments: [] },
        }),
      }),
      envFor(double, SUBJECT),
      realObjectCaller(envFor(double, SUBJECT)),
      createAllowlistCache(),
    );
    expect(response.status).toBe(201);
    const { sessionId } = (await response.json()) as { sessionId: string };
    expect(await stateOf(sessionId)).toBe("active");
    await waitFor(() => list.paces().length >= 1, "the create");
  });
});
