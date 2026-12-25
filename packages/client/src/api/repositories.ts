/**
 * The client's copy of the repositories and GitHub-install contract: a
 * defensive parser per route, returning discriminated unions, for the answers
 * the app fetches.
 */

import {
  DEFAULT_EGRESS_PRESET,
  type EgressHostProblem,
  type EgressPreset,
  isEgressHost,
  isEgressPreset,
} from "@oncue/protocol";

export type RepositoryStatus = "verified" | "disconnected";

/** The repository's outbound network preset (record 09) and the hosts `package_managers` adds. */
export interface RepositoryEgress {
  readonly preset: EgressPreset;
  readonly extraHosts: readonly string[];
  readonly updatedAt: string | null;
}

export const DEFAULT_REPOSITORY_EGRESS: RepositoryEgress = {
  preset: DEFAULT_EGRESS_PRESET,
  extraHosts: [],
  updatedAt: null,
};

export interface RepositoryRow {
  readonly repositoryConnectionId: string;
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly status: RepositoryStatus;
  /** When the workspace removed it from OnCue under Settings; `null` ordinarily. */
  readonly removedAt: string | null;
  readonly createdAt: string;
  readonly egress: RepositoryEgress;
}

export type SaveEgressResult =
  | { readonly kind: "saved"; readonly repository: RepositoryRow }
  | { readonly kind: "invalid_host"; readonly host: string; readonly reason: EgressHostProblem }
  | { readonly kind: "too_many_hosts"; readonly limit: number }
  | { readonly kind: "not_found" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

export type UpdateRepositoryResult =
  | { readonly kind: "updated"; readonly repository: RepositoryRow }
  | { readonly kind: "not_found" }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

export type ListRepositoriesResult =
  | { readonly kind: "listed"; readonly repositories: readonly RepositoryRow[] }
  | { readonly kind: "denied" }
  | { readonly kind: "unreachable" };

// "unconfigured" (503, no GitHub App configured) and "unreachable" (network
// failure or unknown shape) need different sentences on screen.
export type InstallUrlResult =
  | { readonly kind: "minted"; readonly installUrl: string }
  | { readonly kind: "denied" }
  | { readonly kind: "unconfigured" }
  | { readonly kind: "unreachable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRepositoryStatus(value: unknown): value is RepositoryStatus {
  return value === "verified" || value === "disconnected";
}

function parseRepositoryRow(raw: unknown): RepositoryRow | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { repositoryConnectionId, fullName, defaultBranch, status, createdAt } = raw;
  if (typeof repositoryConnectionId !== "string") {
    return null;
  }
  if (typeof fullName !== "string") {
    return null;
  }
  if (typeof defaultBranch !== "string") {
    return null;
  }
  if (!isRepositoryStatus(status)) {
    return null;
  }
  if (typeof createdAt !== "string") {
    return null;
  }
  const removedAt = typeof raw.removedAt === "string" ? raw.removedAt : null;
  const egress = parseEgress(raw.egress);
  if (egress === null) {
    return null;
  }
  return { repositoryConnectionId, fullName, defaultBranch, status, removedAt, createdAt, egress };
}

/** Absent from a Worker older than presets, which gave every sandbox all public HTTPS. */
function parseEgress(raw: unknown): RepositoryEgress | null {
  if (raw === undefined) {
    return DEFAULT_REPOSITORY_EGRESS;
  }
  if (!isRecord(raw) || !isEgressPreset(raw.preset) || !Array.isArray(raw.extraHosts)) {
    return null;
  }
  const hosts: readonly unknown[] = raw.extraHosts;
  if (!hosts.every((host) => typeof host === "string" && isEgressHost(host))) {
    return null;
  }
  return {
    preset: raw.preset,
    extraHosts: hosts as string[],
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}

function parseRepositoryRows(raw: unknown): readonly RepositoryRow[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const rows: RepositoryRow[] = [];
  for (const item of raw) {
    const row = parseRepositoryRow(item);
    if (row === null) {
      return null;
    }
    rows.push(row);
  }
  return rows;
}

/** Pure. Never throws. */
export function parseListRepositoriesResponse(
  status: number,
  body: unknown,
): ListRepositoriesResult {
  if (status === 200) {
    const repositories = parseRepositoryRows(isRecord(body) ? body.repositories : undefined);
    if (repositories === null) {
      return { kind: "unreachable" };
    }
    return { kind: "listed", repositories };
  }
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  return { kind: "unreachable" };
}

/** Pure. Never throws. */
export function parseInstallUrlResponse(status: number, body: unknown): InstallUrlResult {
  if (status === 201) {
    const installUrl: unknown = isRecord(body) ? body.installUrl : undefined;
    if (typeof installUrl !== "string") {
      return { kind: "unreachable" };
    }
    return { kind: "minted", installUrl };
  }
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  if (status === 503) {
    return { kind: "unconfigured" };
  }
  return { kind: "unreachable" };
}

/** Pure. Never throws. Shared by remove and restore, which answer the same shape. */
export function parseUpdateRepositoryResponse(
  status: number,
  body: unknown,
): UpdateRepositoryResult {
  if (status === 200) {
    const repository = parseRepositoryRow(isRecord(body) ? body.repository : undefined);
    if (repository === null) {
      return { kind: "unreachable" };
    }
    return { kind: "updated", repository };
  }
  if (status === 404) {
    return { kind: "not_found" };
  }
  if (status === 401 || status === 403) {
    return { kind: "denied" };
  }
  return { kind: "unreachable" };
}

/** Pure. Never throws. */
export function parseSaveEgressResponse(status: number, body: unknown): SaveEgressResult {
  if (status === 400 && isRecord(body)) {
    if (body.error === "invalid_host" && typeof body.host === "string") {
      return { kind: "invalid_host", host: body.host, reason: body.reason as EgressHostProblem };
    }
    if (body.error === "too_many_hosts" && typeof body.limit === "number") {
      return { kind: "too_many_hosts", limit: body.limit };
    }
    return { kind: "unreachable" };
  }
  const updated = parseUpdateRepositoryResponse(status, body);
  return updated.kind === "updated" ? { kind: "saved", repository: updated.repository } : updated;
}
