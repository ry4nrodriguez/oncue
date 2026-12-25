/**
 * A repository's network preset as what a sandbox is created with, and as
 * what the agent is told (record 09). Pure: the session object reads the
 * preset and records what it chose; the controller adds the control plane's
 * own host, which only it knows.
 */

import { type EgressPreset, PACKAGE_REGISTRY_HOSTS } from "@oncue/protocol";

/**
 * Where the bridge's revoke call goes after every push (`GITHUB_REVOKE_TOKEN_URL`
 * in `services/bridge/src/git.ts`), whatever origin the session clones from.
 */
export const GITHUB_API_HOST = "api.github.com";

/**
 * The hosts OnCue's own Git work needs: the host the session clones from and
 * pushes to, when it is a TLS origin, and the API host the push token is
 * revoked on. A plain-HTTP origin (the local GitHub double) is not one a
 * domain allowlist can name, and the controller double enforces nothing.
 */
export function oncueGitHosts(cloneUrl: string | null): readonly string[] {
  const hosts = [GITHUB_API_HOST];
  if (cloneUrl === null || !URL.canParse(cloneUrl)) {
    return hosts;
  }
  const url = new URL(cloneUrl);
  if (url.protocol === "https:" && !hosts.includes(url.hostname)) {
    hosts.unshift(url.hostname);
  }
  return hosts;
}

/**
 * The host list a sandbox is created with, or null for "all public HTTPS",
 * which sends no list at all so the controller keeps today's `["*"]`. Extra
 * hosts count only under `package_managers`; under `none` they stay saved and
 * unused.
 */
export function allowlistFor(
  preset: EgressPreset,
  extraHosts: readonly string[],
  gitHosts: readonly string[],
): readonly string[] | null {
  if (preset === "all_public_https") {
    return null;
  }
  const listed = preset === "package_managers" ? [...PACKAGE_REGISTRY_HOSTS, ...extraHosts] : [];
  return [...new Set([...gitHosts, ...listed])];
}

const ENDING =
  "Everything else is blocked, and so is plain HTTP on any port. Hosts are matched by their TLS server name. A connection that fails for this reason is the sandbox's policy, not a fault in the code. If the task needs another host, say so and ask the user to change the repository's network setting in OnCue; do not try to get around the block.";

/**
 * What OnCue tells the agent at the start of each sandbox under a narrow
 * preset, prepended to its first prompt. Null under the default preset, whose
 * first prompt stays as it always was. The only user text is host names the
 * route already parsed.
 */
export function egressNote(preset: EgressPreset, extraHosts: readonly string[]): string | null {
  if (preset === "all_public_https") {
    return null;
  }
  if (preset === "none") {
    return `OnCue network policy for this sandbox: "None". HTTPS on port 443 reaches only OnCue and GitHub; no package registry or other site is reachable, so installs and web lookups will fail. ${ENDING}`;
  }
  const extras = extraHosts.length === 0 ? "" : `, and these hosts: ${extraHosts.join(", ")}`;
  return `OnCue network policy for this sandbox: "Package managers and listed domains". HTTPS on port 443 reaches only OnCue, GitHub, the common package registries (npm, PyPI, crates.io, Go, RubyGems, Maven, Gradle, NuGet, Packagist)${extras}. ${ENDING}`;
}
