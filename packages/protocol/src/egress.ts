/**
 * A repository's outbound network preset (record 09). Shared because the
 * browser offers and checks it, the Worker stores it and turns it into a host
 * list, the session object records the one each sandbox started with, and the
 * sandbox controller (`services/sandbox-controller/network.py`) applies the
 * same host rule.
 *
 * Modal matches the list on the TLS server name, on port 443 only, so a host
 * name is all an entry can be: no scheme, port, path, or IP address.
 */
import { check, picklist, pipe, string } from "valibot";

export const EGRESS_PRESETS = ["all_public_https", "package_managers", "none"] as const;
export type EgressPreset = (typeof EGRESS_PRESETS)[number];

/** What a repository with no saved preset gets: today's policy. */
export const DEFAULT_EGRESS_PRESET: EgressPreset = "all_public_https";

/** The extra hosts a repository may list, used only under `package_managers`. */
export const MAX_EGRESS_EXTRA_HOSTS = 50;

/** The most hosts the Worker sends for one sandbox; the controller adds the control plane's. */
export const MAX_EGRESS_DOMAINS = 150;

export const MAX_EGRESS_HOST_LENGTH = 253;

/**
 * The package registries "Package managers and listed domains" allows, kept by
 * hand. Debian's mirrors are absent: apt uses port 80, which no preset allows.
 */
export const PACKAGE_REGISTRY_HOSTS: readonly string[] = [
  // JavaScript
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "nodejs.org",
  // Python
  "pypi.org",
  "files.pythonhosted.org",
  // Rust
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "static.rust-lang.org",
  // Go
  "proxy.golang.org",
  "sum.golang.org",
  // Ruby
  "rubygems.org",
  "index.rubygems.org",
  // JVM
  "repo.maven.apache.org",
  "repo1.maven.org",
  "plugins.gradle.org",
  "services.gradle.org",
  "downloads.gradle.org",
  // PHP
  "repo.packagist.org",
  // .NET
  "api.nuget.org",
  // GitHub downloads: release assets, tarball dependencies, raw files
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "raw.githubusercontent.com",
  // Playwright's browser downloads
  "cdn.playwright.dev",
  "playwright.download.prss.microsoft.com",
];

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
// At least two labels, the last with a letter (so no IPv4 address), and an
// optional `*.` before them. `network.py` holds the same expression.
const HOST = new RegExp(`^(?:\\*\\.)?(?:${LABEL}\\.)+(?=[a-z0-9-]*[a-z])(?:${LABEL})$`);

/** Whether `entry` is already a host name the allowlist accepts, as stored and sent. */
export function isEgressHost(entry: string): boolean {
  return entry.length <= MAX_EGRESS_HOST_LENGTH && HOST.test(entry);
}

export type EgressHostProblem =
  | "empty"
  | "scheme"
  | "path"
  | "port"
  | "ip_address"
  | "wildcard_only"
  | "not_ascii"
  | "too_long"
  | "not_a_host";

export type ParsedEgressHost =
  | { readonly kind: "ok"; readonly host: string }
  | { readonly kind: "invalid"; readonly problem: EgressHostProblem };

/**
 * One line a person typed, trimmed and lower-cased, judged as a host. The
 * problem names the likeliest mistake, so the interface can say what to fix.
 */
export function parseEgressHost(text: string): ParsedEgressHost {
  const host = text.trim().toLowerCase();
  const problem = hostProblem(host);
  return problem === null ? { kind: "ok", host } : { kind: "invalid", problem };
}

function hostProblem(host: string): EgressHostProblem | null {
  if (host.length === 0) {
    return "empty";
  }
  if (host.includes("://")) {
    return "scheme";
  }
  if (host.includes("/")) {
    return "path";
  }
  if (/[^\x21-\x7e]/.test(host)) {
    return "not_ascii";
  }
  if (host === "*" || host === "*.") {
    return "wildcard_only";
  }
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || host.split(":").length > 2) {
    return "ip_address";
  }
  if (host.includes(":")) {
    return "port";
  }
  if (host.length > MAX_EGRESS_HOST_LENGTH) {
    return "too_long";
  }
  return isEgressHost(host) ? null : "not_a_host";
}

export type ParsedEgressHosts =
  | { readonly kind: "ok"; readonly hosts: readonly string[] }
  | {
      readonly kind: "invalid";
      readonly entry: string;
      readonly problem: EgressHostProblem;
    }
  | { readonly kind: "too_many" };

/**
 * A list of typed lines: blank lines skipped, duplicates kept once in first
 * order, the first bad line named, and at most `MAX_EGRESS_EXTRA_HOSTS`.
 */
export function parseEgressHosts(lines: readonly string[]): ParsedEgressHosts {
  const hosts: string[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }
    const parsed = parseEgressHost(line);
    if (parsed.kind === "invalid") {
      return { kind: "invalid", entry: line.trim(), problem: parsed.problem };
    }
    if (!hosts.includes(parsed.host)) {
      hosts.push(parsed.host);
    }
  }
  return hosts.length > MAX_EGRESS_EXTRA_HOSTS ? { kind: "too_many" } : { kind: "ok", hosts };
}

export function isEgressPreset(value: unknown): value is EgressPreset {
  return typeof value === "string" && (EGRESS_PRESETS as readonly string[]).includes(value);
}

/** The schemas the `sandbox.attached` payload uses. */
export const egressPresetSchema = picklist(EGRESS_PRESETS);
export const egressHostSchema = pipe(
  string(),
  check(isEgressHost, "not a host name an egress allowlist accepts"),
);
