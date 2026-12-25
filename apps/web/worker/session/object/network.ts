// Record 09: the outbound network preset each sandbox generation is created
// with. The repository's setting is read once per generation, before its
// `sandbox.provisioning` commits, and stored with that commit; the create,
// the `sandbox.attached` event, and the note the agent is told all come from
// that row, so a retried create or an adopted sandbox keeps the same policy.
//
// When the setting cannot be read, the session's last generation's policy is
// used, the user's last known choice; with none, no sandbox starts. Nothing
// here ever falls back to all public HTTPS for a repository whose setting is
// unknown.

import { DEFAULT_EGRESS_PRESET, type EgressPreset, isEgressPreset } from "@oncue/protocol";
import { readRepositoryEgress } from "../../github/store";
import { allowlistFor, egressNote, oncueGitHosts } from "../../policy/egress";
import type { SandboxCreateSpec } from "../../sandbox/driver";
import type { SessionHost } from "./host";
import type { SessionRow } from "./types";

export interface GenerationNetwork {
  readonly preset: EgressPreset;
  /** The extra hosts the preset applied: empty except under `package_managers`. */
  readonly extraHosts: readonly string[];
  /** Exactly what the create sends; null for all public HTTPS, which sends none. */
  readonly domains: readonly string[] | null;
}

export type NetworkChoice =
  | { readonly kind: "chosen"; readonly network: GenerationNetwork }
  | { readonly kind: "unreadable" };

// The last generation whose note this object knows was told, so a run start
// after the first reads nothing. Lost on a restart, which costs one keyed read.
const told = new WeakMap<DurableObjectState, number | null>();

const DEFAULT_NETWORK: GenerationNetwork = {
  preset: DEFAULT_EGRESS_PRESET,
  extraHosts: [],
  domains: null,
};

/** What the run is told when no preset can be read and the session has none to reuse. */
export const NETWORK_UNREADABLE_MESSAGE =
  "OnCue could not read this repository's network setting, so no sandbox was started. Send the message again to retry.";

/**
 * The policy the next generation is created with. One D1 query by the
 * repository's key, made before the caller's last check so nothing is
 * awaited between that check and the commit.
 */
export async function chooseGenerationNetwork(
  host: SessionHost,
  session: SessionRow,
): Promise<NetworkChoice> {
  const sql = host.objectCtx.storage.sql;
  const repository = sql
    .exec<{ repository_id: number; clone_url: string }>(
      "SELECT repository_id, clone_url FROM session_repository LIMIT 1",
    )
    .toArray()[0];
  if (repository === undefined) {
    return { kind: "chosen", network: DEFAULT_NETWORK };
  }
  try {
    const egress = await readRepositoryEgress(
      host.objectEnv.DB,
      session.workspaceId,
      repository.repository_id,
    );
    const extraHosts = egress.preset === "package_managers" ? egress.extraHosts : [];
    return {
      kind: "chosen",
      network: {
        preset: egress.preset,
        extraHosts,
        domains: allowlistFor(egress.preset, extraHosts, oncueGitHosts(repository.clone_url)),
      },
    };
  } catch {
    const last = readLatestGenerationNetwork(sql);
    return last === null ? { kind: "unreadable" } : { kind: "chosen", network: last };
  }
}

type NetworkRow = {
  readonly preset: string;
  readonly extra_hosts_json: string;
  readonly domains_json: string | null;
  readonly note_state: string;
};

/**
 * A stored row as a policy. Only this module writes the table, so a row that
 * does not parse is read as the narrowest policy rather than the widest.
 */
function networkFromRow(row: NetworkRow): GenerationNetwork {
  const domains = row.domains_json === null ? null : (JSON.parse(row.domains_json) as string[]);
  if (!isEgressPreset(row.preset) || (row.preset !== "all_public_https" && domains === null)) {
    return { preset: "none", extraHosts: [], domains: domains ?? [] };
  }
  return {
    preset: row.preset,
    extraHosts: JSON.parse(row.extra_hosts_json) as string[],
    domains,
  };
}

function readLatestGenerationNetwork(sql: SqlStorage): GenerationNetwork | null {
  const row = sql
    .exec<NetworkRow>(
      "SELECT preset, extra_hosts_json, domains_json, note_state FROM generation_network ORDER BY generation DESC LIMIT 1",
    )
    .toArray()[0];
  return row === undefined ? null : networkFromRow(row);
}

/** One generation's policy, by key; null for a generation from before presets. */
export function readGenerationNetwork(
  sql: SqlStorage,
  generation: number,
): GenerationNetwork | null {
  const row = sql
    .exec<NetworkRow>(
      "SELECT preset, extra_hosts_json, domains_json, note_state FROM generation_network WHERE generation = ?",
      generation,
    )
    .toArray()[0];
  return row === undefined ? null : networkFromRow(row);
}

/**
 * Stored inside the commit of `sandbox.provisioning`. The note counts as told
 * when the generation starts with a run, whose first prompt carries it, or
 * when there is none to tell.
 */
export function recordGenerationNetwork(
  host: SessionHost,
  generation: number,
  network: GenerationNetwork,
  startsWithRun: boolean,
): void {
  const noteOwed = egressNote(network.preset, network.extraHosts) !== null && !startsWithRun;
  host.objectCtx.storage.sql.exec(
    `INSERT OR REPLACE INTO generation_network
       (generation, preset, extra_hosts_json, domains_json, note_state)
     VALUES (?, ?, ?, ?, ?)`,
    generation,
    network.preset,
    JSON.stringify(network.extraHosts),
    network.domains === null ? null : JSON.stringify(network.domains),
    noteOwed ? "pending" : "sent",
  );
  told.set(host.objectCtx, noteOwed ? null : generation);
}

/** The create's field: absent for all public HTTPS, so an older controller still creates. */
export function networkPolicyOf(
  network: GenerationNetwork | null,
): Pick<SandboxCreateSpec, "networkPolicy"> {
  return network === null || network.domains === null
    ? {}
    : { networkPolicy: { kind: "allowlist", domains: network.domains } };
}

/** The `sandbox.attached` field: what the generation got, named only when it was told one. */
export function attachedNetworkOf(network: GenerationNetwork | null) {
  return network === null
    ? {}
    : { network: { preset: network.preset, extraHosts: [...network.extraHosts] } };
}

/** The note joined in front of the resume summary, for a generation's first prompt. */
export function withNetworkNote(network: GenerationNetwork, context: string | null): string | null {
  const note = egressNote(network.preset, network.extraHosts);
  if (note === null) {
    return context;
  }
  return context === null ? note : `${note}\n\n${context}`;
}

/**
 * The note owed to a generation that started with no run, for the first
 * `run.start` admitted in it, marked told as it is taken. One keyed read, and
 * none once this object knows the generation's note was told.
 */
export function takePendingNetworkNote(host: SessionHost, generation: number): string | null {
  if (told.get(host.objectCtx) === generation) {
    return null;
  }
  const sql = host.objectCtx.storage.sql;
  const row = sql
    .exec<NetworkRow>(
      "SELECT preset, extra_hosts_json, domains_json, note_state FROM generation_network WHERE generation = ?",
      generation,
    )
    .toArray()[0];
  told.set(host.objectCtx, generation);
  if (row === undefined || row.note_state !== "pending") {
    return null;
  }
  sql.exec("UPDATE generation_network SET note_state = 'sent' WHERE generation = ?", generation);
  const network = networkFromRow(row);
  return egressNote(network.preset, network.extraHosts);
}
