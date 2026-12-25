/**
 * Record 09's network presets through the session object on the real driver:
 * the repository's setting is read once per generation, the create carries
 * its host list, `sandbox.attached` records it, and the agent's first prompt
 * in the generation names it. When the setting cannot be read, the last
 * generation's policy is kept, and with none no sandbox starts.
 */

import { env, runInDurableObject } from "cloudflare:test";
import { type EgressPreset, PACKAGE_REGISTRY_HOSTS } from "@oncue/protocol";
import { describe, expect, it, vi } from "vitest";
import { GITHUB_API_HOST } from "../policy/egress";
import {
  type ControllerCall,
  eventsOfType,
  idleStopIssued,
  openClient,
  quietRepositoryWorld,
  REPOSITORY,
  REPOSITORY_ID,
  readyBridge,
  registerSessionWorlds,
  reportCheckpoint,
  runStartCommand,
  type SessionWorld,
  seedModalConnection,
  sessionOnRealDriver,
  WORLD_TIME,
  waitFor,
} from "../test/session-world";
import { mintBootstrap } from "./object/credentials";
import type { SessionHost } from "./object/host";
import {
  attachedNetworkOf,
  chooseGenerationNetwork,
  NETWORK_UNREADABLE_MESSAGE,
  readGenerationNetwork,
  recordGenerationNetwork,
  takePendingNetworkNote,
} from "./object/network";
import type { SessionRow } from "./object/types";

vi.setConfig({ testTimeout: 60_000 });
registerSessionWorlds();

const REAL_DB = env.DB;
const CLONE_HOST = new URL(REPOSITORY.cloneUrl).hostname;
const GIT_HOSTS = [CLONE_HOST, GITHUB_API_HOST];

/** The workspace's GitHub rows with the repository's saved preset, as Settings writes them. */
async function seedRepositoryEgress(
  workspaceId: string,
  preset: EgressPreset | null,
  hosts: readonly string[] | null = null,
): Promise<void> {
  await seedModalConnection(workspaceId);
  const installation = `ghi_${workspaceId}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO github_installation (
         installation_row_id, workspace_id, github_installation_id, github_user_id,
         account_login, account_type, status, user_token_reference, refresh_token_reference,
         user_token_expires_at, refresh_token_expires_at, last_verified_at, created_at, updated_at
       ) VALUES (?, ?, 4001, 42, 'acme', 'Organization', 'active', 'r.a', 'r.b', ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    ).bind(installation, workspaceId, WORLD_TIME, WORLD_TIME, WORLD_TIME, WORLD_TIME, WORLD_TIME),
    env.DB.prepare(
      `INSERT INTO repository_connection (
         repository_connection_id, workspace_id, installation_row_id, github_repository_id,
         full_name, default_branch, status, created_at, updated_at, egress_preset, egress_hosts
       ) VALUES (?, ?, ?, ?, 'acme/widgets', 'main', 'verified', ?, ?, ?, ?)
       ON CONFLICT (workspace_id, github_repository_id) DO UPDATE SET
         egress_preset = excluded.egress_preset, egress_hosts = excluded.egress_hosts`,
    ).bind(
      `rc_${workspaceId}`,
      workspaceId,
      installation,
      REPOSITORY_ID,
      WORLD_TIME,
      WORLD_TIME,
      preset,
      hosts === null ? null : JSON.stringify(hosts),
    ),
  ]);
}

async function setPreset(
  workspaceId: string,
  preset: EgressPreset,
  hosts: readonly string[] = [],
): Promise<void> {
  await env.DB.prepare(
    "UPDATE repository_connection SET egress_preset = ?, egress_hosts = ? WHERE workspace_id = ?",
  )
    .bind(preset, JSON.stringify(hosts), workspaceId)
    .run();
}

function creates(world: SessionWorld): ControllerCall[] {
  return world.controllerCalls.filter((call) => call.operation === "create");
}

/** The object's D1 binding, refusing only the read of a repository's preset. */
async function breakEgressReads(world: SessionWorld): Promise<void> {
  await runInDurableObject(world.stub, (instance) => {
    Object.assign((instance as unknown as { env: Env }).env, {
      DB: {
        batch: REAL_DB.batch.bind(REAL_DB),
        prepare: (query: string) => {
          if (query.includes("egress_preset")) {
            throw new Error("D1 is unavailable");
          }
          return REAL_DB.prepare(query);
        },
      },
    });
  });
}

async function restoreDb(world: SessionWorld): Promise<void> {
  await runInDurableObject(world.stub, (instance) => {
    Object.assign((instance as unknown as { env: Env }).env, { DB: REAL_DB });
  });
}

async function networkRows(world: SessionWorld) {
  return runInDurableObject(world.stub, (_instance, state) =>
    state.storage.sql
      .exec(
        "SELECT generation, preset, extra_hosts_json, domains_json, note_state FROM generation_network ORDER BY generation",
      )
      .toArray(),
  );
}

async function stoppedIdle(sessionId: string, workspaceId: string): Promise<SessionWorld> {
  const { world, bridge } = await quietRepositoryWorld(sessionId, { workspaceId });
  await idleStopIssued(world, bridge);
  reportCheckpoint(bridge, { checkpointId: "ckpt_idle" });
  await waitFor(
    async () => (await eventsOfType(world.stub, "sandbox.stopped")).length === 1,
    "the stop",
  );
  return world;
}

async function resume(world: SessionWorld): Promise<void> {
  const client = await openClient(world);
  await client.send(runStartCommand("cmd_start_2", "msg_2", "Now the other bug"));
}

describe("the first generation", () => {
  it("creates a repository with no saved preset exactly as before, and tells the agent nothing", async () => {
    const workspaceId = "ws_net_default";
    await seedRepositoryEgress(workspaceId, null);
    const world = await sessionOnRealDriver("sess_net_default", {
      repository: REPOSITORY,
      workspaceId,
    });
    const bridge = await readyBridge(world);

    expect(creates(world)[0]?.body).not.toHaveProperty("networkPolicy");
    expect((await eventsOfType(world.stub, "sandbox.attached"))[0]?.payload).toMatchObject({
      network: { preset: "all_public_https", extraHosts: [] },
    });
    expect(bridge.commands("run.start")[0]?.context ?? null).toBeNull();
    expect(await networkRows(world)).toEqual([
      {
        generation: 1,
        preset: "all_public_https",
        extra_hosts_json: "[]",
        domains_json: null,
        note_state: "sent",
      },
    ]);
  });

  it("a session with no repository gets the default and no list", async () => {
    const world = await sessionOnRealDriver("sess_net_no_repository");
    expect(creates(world)[0]?.body).not.toHaveProperty("networkPolicy");
    expect((await networkRows(world))[0]).toMatchObject({ preset: "all_public_https" });
  });

  it("sends the registries, the listed hosts, and GitHub under package managers, and says so first", async () => {
    const workspaceId = "ws_net_packages";
    await seedRepositoryEgress(workspaceId, "package_managers", ["api.example.com"]);
    const world = await sessionOnRealDriver("sess_net_packages", {
      repository: REPOSITORY,
      workspaceId,
    });
    const bridge = await readyBridge(world);

    expect(creates(world)[0]?.body.networkPolicy).toEqual({
      kind: "allowlist",
      domains: [...GIT_HOSTS, ...PACKAGE_REGISTRY_HOSTS, "api.example.com"],
    });
    expect((await eventsOfType(world.stub, "sandbox.attached"))[0]?.payload).toMatchObject({
      network: { preset: "package_managers", extraHosts: ["api.example.com"] },
    });
    const context = String(bridge.commands("run.start")[0]?.context);
    expect(context).toContain('"Package managers and listed domains"');
    expect(context).toContain("api.example.com");
    expect((await networkRows(world))[0]).toMatchObject({ note_state: "sent" });
  });

  it("sends GitHub alone under none, keeping the saved extra hosts unused", async () => {
    const workspaceId = "ws_net_none";
    await seedRepositoryEgress(workspaceId, "none", ["api.example.com"]);
    const world = await sessionOnRealDriver("sess_net_none", {
      repository: REPOSITORY,
      workspaceId,
    });
    const bridge = await readyBridge(world);

    expect(creates(world)[0]?.body.networkPolicy).toEqual({
      kind: "allowlist",
      domains: GIT_HOSTS,
    });
    expect((await eventsOfType(world.stub, "sandbox.attached"))[0]?.payload).toMatchObject({
      network: { preset: "none", extraHosts: [] },
    });
    const context = String(bridge.commands("run.start")[0]?.context);
    expect(context).toContain('"None"');
    expect(context).not.toContain("api.example.com");
  });
});

describe("a later generation", () => {
  it("picks up a preset changed while the sandbox ran, and names it before the resume summary", async () => {
    const workspaceId = "ws_net_changed";
    await seedRepositoryEgress(workspaceId, null);
    const world = await stoppedIdle("sess_net_changed", workspaceId);
    expect(creates(world)[0]?.body).not.toHaveProperty("networkPolicy");
    await setPreset(workspaceId, "none");

    await resume(world);
    await waitFor(() => creates(world).length === 2, "the second create");
    expect(creates(world)[1]?.body.networkPolicy).toEqual({
      kind: "allowlist",
      domains: GIT_HOSTS,
    });

    const bridge = await readyBridge(world, 2);
    const context = String(bridge.commands("run.start")[0]?.context);
    expect(context.startsWith('OnCue network policy for this sandbox: "None".')).toBe(true);
    expect(context).toContain("This session's sandbox was stopped and a new one has started.");
    expect((await eventsOfType(world.stub, "sandbox.attached"))[1]?.payload).toMatchObject({
      network: { preset: "none", extraHosts: [] },
    });
  });

  it("keeps the last generation's policy when the setting cannot be read", async () => {
    const workspaceId = "ws_net_unreadable";
    await seedRepositoryEgress(workspaceId, "package_managers", ["api.example.com"]);
    const world = await stoppedIdle("sess_net_unreadable", workspaceId);
    // Widened meanwhile; the unreadable read must not apply it, nor the default.
    await setPreset(workspaceId, "all_public_https");
    await breakEgressReads(world);
    try {
      await resume(world);
      await waitFor(() => creates(world).length === 2, "the second create");
    } finally {
      await restoreDb(world);
    }
    expect(creates(world)[1]?.body.networkPolicy).toEqual(creates(world)[0]?.body.networkPolicy);
    expect((await networkRows(world))[1]).toMatchObject({
      generation: 2,
      preset: "package_managers",
    });
  });

  it("starts no sandbox when the setting cannot be read and no generation has one", async () => {
    const workspaceId = "ws_net_none_known";
    await seedRepositoryEgress(workspaceId, "none");
    const world = await stoppedIdle("sess_net_none_known", workspaceId);
    // As an object from before presets would hold: no row for its generation.
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM generation_network");
    });
    await breakEgressReads(world);
    try {
      await resume(world);
      await waitFor(
        async () => (await eventsOfType(world.stub, "run.failed")).length === 1,
        "run.failed",
      );
    } finally {
      await restoreDb(world);
    }
    expect((await eventsOfType(world.stub, "run.failed"))[0]?.payload).toMatchObject({
      stage: "provisioning",
      error: { category: "network_setting_unavailable", message: NETWORK_UNREADABLE_MESSAGE },
    });
    expect(creates(world)).toHaveLength(1);
    expect(await eventsOfType(world.stub, "sandbox.provisioning")).toHaveLength(1);
  });

  it("starts no replacement, and fails nothing, when the setting cannot be read and there is no run", async () => {
    const world = await sessionOnRealDriver("sess_net_unreadable_replacement");
    const bootstrap = await mintBootstrap();
    await runInDurableObject(world.stub, async (instance) => {
      const host = instance as unknown as SessionHost;
      const session = host.readSession() as SessionRow;
      await host.provisionSandbox(
        { ...session, currentRunId: session.currentRunId as string },
        null,
        WORLD_TIME,
        {},
        null,
        {
          reason: "replacement",
          replaced: { previousGeneration: 1, restoredFrom: null },
          context: null,
          committed: () => undefined,
          bootstrap,
          network: { kind: "unreadable" },
        },
      );
    });
    expect(await eventsOfType(world.stub, "sandbox.provisioning")).toHaveLength(1);
    expect(await eventsOfType(world.stub, "run.failed")).toEqual([]);
    expect(creates(world)).toHaveLength(1);
  });

  it("a generation that started with no run tells the first run.start admitted in it, once", async () => {
    const workspaceId = "ws_net_pending";
    await seedRepositoryEgress(workspaceId, "none");
    const { world, bridge } = await quietRepositoryWorld("sess_net_pending", { workspaceId });
    // As a replacement with no run to carry would leave it: the note owed.
    await runInDurableObject(world.stub, (instance) => {
      recordGenerationNetwork(
        instance as unknown as SessionHost,
        1,
        { preset: "none", extraHosts: [], domains: GIT_HOSTS },
        false,
      );
    });
    expect((await networkRows(world))[0]).toMatchObject({ note_state: "pending" });
    const client = await openClient(world);

    await client.send(runStartCommand("cmd_next", "msg_next", "Next"));
    await waitFor(() => bridge.commands("run.start").length === 2, "the second run.start");
    expect(String(bridge.commands("run.start")[1]?.context)).toContain('"None"');
    expect((await networkRows(world))[0]).toMatchObject({ note_state: "sent" });
  });
});

describe("the stored policy", () => {
  async function withHost<T>(world: SessionWorld, run: (host: SessionHost) => T | Promise<T>) {
    return runInDurableObject(world.stub, (instance) => run(instance as unknown as SessionHost));
  }

  it("reads a row it cannot trust as the narrowest policy, and a missing one as nothing", async () => {
    const world = await sessionOnRealDriver("sess_net_rows");
    await runInDurableObject(world.stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO generation_network (generation, preset, extra_hosts_json, domains_json, note_state)
         VALUES (7, 'package_managers', '["a.example.com"]', NULL, 'sent')`,
      );
    });
    await withHost(world, (host) => {
      const sql = host.objectCtx.storage.sql;
      expect(readGenerationNetwork(sql, 7)).toEqual({
        preset: "none",
        extraHosts: [],
        domains: [],
      });
      expect(readGenerationNetwork(sql, 99)).toBeNull();
      expect(attachedNetworkOf(null)).toEqual({});
    });
  });

  it("owes no note for a row already told or gone, and reads each generation once", async () => {
    const world = await sessionOnRealDriver("sess_net_owed");
    await withHost(world, (host) => {
      const sql = host.objectCtx.storage.sql;
      const none = { preset: "none" as const, extraHosts: [], domains: GIT_HOSTS };
      recordGenerationNetwork(host, 5, none, false);
      sql.exec("UPDATE generation_network SET note_state = 'sent' WHERE generation = 5");
      expect(takePendingNetworkNote(host, 5)).toBeNull();
      recordGenerationNetwork(host, 6, none, false);
      sql.exec("DELETE FROM generation_network WHERE generation = 6");
      expect(takePendingNetworkNote(host, 6)).toBeNull();
      // Known told now: a row put back is not read again.
      recordGenerationNetwork(host, 6, none, true);
      sql.exec("UPDATE generation_network SET note_state = 'pending' WHERE generation = 6");
      expect(takePendingNetworkNote(host, 6)).toBeNull();
    });
  });

  it("chooses from D1 only through the repository the session holds", async () => {
    const workspaceId = "ws_net_choose";
    await seedRepositoryEgress(workspaceId, "none");
    const world = await sessionOnRealDriver("sess_net_choose", {
      repository: REPOSITORY,
      workspaceId,
    });
    const session = (await withHost(world, (host) => host.readSession())) as SessionRow;
    // Another workspace holding the same GitHub repository reads as the default.
    const other = await withHost(world, (host) =>
      chooseGenerationNetwork(host, { ...session, workspaceId: "ws_net_choose_other" }),
    );
    expect(other).toEqual({
      kind: "chosen",
      network: { preset: "all_public_https", extraHosts: [], domains: null },
    });
  });
});
