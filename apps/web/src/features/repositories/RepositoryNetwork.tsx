/**
 * One repository's outbound network preset (record 09), shown in Settings,
 * Repositories and in a session's Modal tab. It applies to every session of
 * the repository, each from its next sandbox start; a sandbox already running
 * keeps the policy it started with.
 */

import type { RepositoryRow } from "@oncue/client";
import {
  type EgressHostProblem,
  type EgressPreset,
  PACKAGE_REGISTRY_HOSTS,
  parseEgressHosts,
} from "@oncue/protocol";
import { type FormEvent, useId, useState } from "react";
import { saveRepositoryEgress } from "@/lib/api/repositories";

export const PRESET_LABELS: Readonly<Record<EgressPreset, string>> = {
  all_public_https: "All public HTTPS",
  package_managers: "Package managers and listed domains",
  none: "None",
};

const PRESET_HELP: Readonly<Record<EgressPreset, string>> = {
  all_public_https:
    "HTTPS to any public site. Plain HTTP, other ports, and private addresses stay blocked.",
  package_managers: "OnCue, GitHub, the common package registries, and the hosts you list below.",
  none: "Only OnCue and GitHub stay reachable. Installs and web lookups will fail.",
};

const PRESET_ORDER: readonly EgressPreset[] = ["all_public_https", "package_managers", "none"];

const PROBLEMS: Readonly<Record<EgressHostProblem, string>> = {
  empty: "is empty",
  scheme: "is not a host name: leave out the scheme",
  path: "is not a host name: leave out the path",
  port: "is not a host name: leave out the port, which is always 443",
  ip_address: "is an address: only host names can be allowed",
  wildcard_only: "allows everything: choose All public HTTPS instead",
  not_ascii: "is not plain ASCII: use its xn-- form",
  too_long: "is too long for a host name",
  not_a_host: "is not a host name",
};

/** The policy in a few words, as a row or a summary shows it. */
export function egressSummary(preset: EgressPreset, extraHosts: readonly string[]): string {
  if (preset !== "package_managers" || extraHosts.length === 0) {
    return PRESET_LABELS[preset];
  }
  return `${PRESET_LABELS[preset]}, ${extraHosts.length} listed ${extraHosts.length === 1 ? "host" : "hosts"}`;
}

const FIELD =
  "w-full rounded-md border border-border bg-canvas px-2 py-1.5 font-mono text-[12px] text-text outline-none focus-visible:border-text disabled:opacity-50";

export function RepositoryNetwork({
  repository,
  onSaved,
  scope = "settings",
}: {
  repository: RepositoryRow;
  onSaved: (updated: RepositoryRow) => void;
  /** In a session, the picker says it reaches every session of the repository. */
  scope?: "settings" | "session";
}) {
  const hostsId = useId();
  const errorId = useId();
  const name = useId();
  const [preset, setPreset] = useState<EgressPreset>(repository.egress.preset);
  const [hostsText, setHostsText] = useState(repository.egress.extraHosts.join("\n"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaved(false);
    const parsed = parseEgressHosts(hostsText.split("\n"));
    if (parsed.kind === "invalid") {
      setError(`"${parsed.entry}" ${PROBLEMS[parsed.problem]}.`);
      return;
    }
    if (parsed.kind === "too_many") {
      setError("List at most 50 hosts.");
      return;
    }
    setBusy(true);
    setError(null);
    const result = await saveRepositoryEgress(
      repository.repositoryConnectionId,
      preset,
      parsed.hosts,
    );
    setBusy(false);
    if (result.kind === "saved") {
      setHostsText(result.repository.egress.extraHosts.join("\n"));
      setSaved(true);
      onSaved(result.repository);
      return;
    }
    setError(
      result.kind === "invalid_host"
        ? `"${result.host}" ${PROBLEMS[result.reason] ?? "is not a host name"}.`
        : result.kind === "too_many_hosts"
          ? `List at most ${result.limit} hosts.`
          : "The network setting could not be saved. Try again.",
    );
  };

  const changed =
    preset !== repository.egress.preset ||
    hostsText.trim() !== repository.egress.extraHosts.join("\n");

  return (
    <section
      aria-label={`Network access for ${repository.fullName}`}
      data-testid="repository-network"
      className="border-border border-t bg-canvas px-4 py-3"
    >
      <form onSubmit={(event) => void submit(event)}>
        <fieldset>
          <legend className="text-[12px] text-muted-foreground">
            {scope === "session"
              ? `Network access for every session of ${repository.fullName}`
              : "Network access for this repository's sandboxes"}
          </legend>
          <div className="mt-2 space-y-2">
            {PRESET_ORDER.map((option) => (
              <label key={option} className="flex items-start gap-2 text-[13px] text-text">
                <input
                  type="radio"
                  name={name}
                  value={option}
                  checked={preset === option}
                  onChange={() => {
                    setPreset(option);
                    setSaved(false);
                  }}
                  data-testid={`network-preset-${option}`}
                  className="mt-1"
                />
                <span>
                  <span className="block">{PRESET_LABELS[option]}</span>
                  <span className="block text-[12px] text-muted-foreground">
                    {PRESET_HELP[option]}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="mt-3">
          <label htmlFor={hostsId} className="block pb-1 text-[12px] text-muted-foreground">
            Listed hosts, one per line{" "}
            {preset === "package_managers"
              ? ""
              : "(used only by Package managers and listed domains)"}
          </label>
          <textarea
            id={hostsId}
            data-testid="network-hosts"
            rows={3}
            value={hostsText}
            disabled={preset !== "package_managers"}
            onChange={(event) => {
              setHostsText(event.target.value);
              setSaved(false);
            }}
            placeholder={"api.example.com\n*.example.com"}
            spellCheck={false}
            aria-describedby={error === null ? undefined : errorId}
            className={FIELD}
          />
          <p className="mt-1 text-[12px] text-faint">
            A host like <code>*.example.com</code> also covers example.com itself.
          </p>
          <details className="mt-1 text-[12px] text-muted-foreground">
            <summary className="cursor-pointer">Show the registries</summary>
            <p className="mt-1 font-mono text-[11px] text-faint leading-5">
              {PACKAGE_REGISTRY_HOSTS.join(", ")}
            </p>
          </details>
        </div>

        <p className="mt-3 text-[12px] text-faint">
          Hosts are matched by their TLS server name on port 443, so a preset narrows where the
          sandbox can connect but is not an airtight seal: OnCue and GitHub stay reachable under
          every preset.
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-3">
          {/* A native button: the shared Button renders `type="button"` and would never submit. */}
          <button
            type="submit"
            data-testid="network-save"
            disabled={busy || !changed}
            className="inline-flex h-8 items-center justify-center rounded-md bg-foreground px-3 font-medium text-[12px] text-background transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
          >
            Save
          </button>
          {saved ? (
            <p
              role="status"
              data-testid="network-saved"
              className="text-[12px] text-muted-foreground"
            >
              Saved. Each session's next sandbox uses it; a sandbox already running keeps the policy
              it started with.
            </p>
          ) : null}
        </div>
        {error === null ? null : (
          <p id={errorId} role="alert" className="mt-2 text-[12px] text-danger">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}
