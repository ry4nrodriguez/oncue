/**
 * The Modal tab's network line (record 09): the preset this sandbox started
 * with, from its `sandbox.attached` event, and the repository's preset now,
 * from Settings. A change waits for the next sandbox; Stop applies it at once,
 * since the next message starts a new one.
 */

import type { RepositoryRow } from "@oncue/client";
import { PACKAGE_REGISTRY_HOSTS, type SandboxNetworkView } from "@oncue/protocol";
import { useEffect, useState } from "react";
import {
  egressSummary,
  PRESET_LABELS,
  RepositoryNetwork,
} from "@/features/repositories/RepositoryNetwork";
import { listRepositories } from "@/lib/api/repositories";

/** What the sandbox can reach, in words, under each preset. */
export function allowedHosts(network: SandboxNetworkView): string {
  if (network.preset === "all_public_https") {
    return "Any public host over HTTPS on port 443.";
  }
  if (network.preset === "none") {
    return "OnCue and GitHub only.";
  }
  return `OnCue, GitHub, ${[...PACKAGE_REGISTRY_HOSTS, ...network.extraHosts].join(", ")}.`;
}

function sameNetwork(running: SandboxNetworkView, saved: RepositoryRow["egress"]): boolean {
  const savedHosts = saved.preset === "package_managers" ? saved.extraHosts : [];
  return (
    running.preset === saved.preset &&
    running.extraHosts.length === savedHosts.length &&
    running.extraHosts.every((host, index) => host === savedHosts[index])
  );
}

export function SandboxNetwork({
  network,
  repository,
}: {
  /** Null until this generation's sandbox is attached. */
  network: SandboxNetworkView | null;
  /** `owner/name`; anything else is a session with no repository. */
  repository: string | undefined;
}) {
  const [row, setRow] = useState<RepositoryRow | null>(null);
  const [changing, setChanging] = useState(false);
  const named = repository?.includes("/") === true;

  useEffect(() => {
    if (!named) {
      return;
    }
    let cancelled = false;
    listRepositories().then((result) => {
      if (cancelled || result.kind !== "listed") {
        return;
      }
      setRow(result.repositories.find((candidate) => candidate.fullName === repository) ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [named, repository]);

  if (network === null && row === null) {
    return null;
  }
  const waiting = network !== null && row !== null && !sameNetwork(network, row.egress);

  return (
    <div className="mt-3 text-[12px]" data-testid="panel-modal-network">
      {network === null ? null : (
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            Network:{" "}
            <span className="text-text" data-testid="panel-modal-network-preset">
              {egressSummary(network.preset, network.extraHosts)}
            </span>
          </summary>
          <p className="mt-1 font-mono text-[11px] text-faint leading-5">{allowedHosts(network)}</p>
          <p className="mt-1 text-faint">
            Matched by TLS server name on port 443; OnCue and GitHub stay reachable under every
            preset.
          </p>
        </details>
      )}
      {waiting && row !== null ? (
        <p className="mt-1 text-caution" role="status" data-testid="panel-modal-network-waiting">
          This repository now uses {PRESET_LABELS[row.egress.preset]}. It applies when the sandbox
          next starts; stop the sandbox to apply it now.
        </p>
      ) : null}
      {row === null ? null : (
        <button
          type="button"
          data-testid="panel-modal-network-change"
          aria-expanded={changing}
          onClick={() => setChanging((current) => !current)}
          className="mt-1 text-muted-foreground underline underline-offset-2 hover:text-text"
        >
          {changing ? "Close" : "Change for this repository"}
        </button>
      )}
      {changing && row !== null ? (
        <div className="mt-2 overflow-hidden rounded-lg border border-border-soft">
          <RepositoryNetwork repository={row} onSaved={setRow} scope="session" />
        </div>
      ) : null}
    </div>
  );
}
