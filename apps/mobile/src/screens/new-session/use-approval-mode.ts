/**
 * The approvals chip's mode for the session about to start (record 09), as
 * the web's Home keeps it. "Always allow" is the workspace's and is saved at
 * once; "Allow for this session" belongs to a session that does not exist
 * yet, so it is held here and rides the start; "Ask first" saves the
 * workspace's default as ask. Saves go one at a time and the latest wins;
 * while one is out, or after one finished, an older read cannot put back
 * what was there before. Null while the workspace's default is not known.
 */
import type { ApprovalSettingsResult } from "@oncue/client";
import type { ApprovalMode } from "@oncue/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

type DefaultMode = "ask" | "always";

export type ApprovalModePorts = {
  readonly read: () => Promise<ApprovalSettingsResult>;
  readonly save: (mode: DefaultMode) => Promise<ApprovalSettingsResult>;
};

/** What is in force: the workspace's "always" wins, else this start's own choice. */
export function effectiveMode(
  choice: "ask" | "session",
  workspaceDefault: DefaultMode | null,
): ApprovalMode | null {
  if (workspaceDefault === null) {
    return null;
  }
  return workspaceDefault === "always" ? "always" : choice;
}

export function useApprovalMode(ports: ApprovalModePorts): {
  readonly mode: ApprovalMode | null;
  readonly change: (mode: ApprovalMode) => void;
} {
  const portsRef = useRef(ports);
  portsRef.current = ports;
  const [known, setKnown] = useState<DefaultMode | null>(null);
  const [pending, setPending] = useState<DefaultMode | null>(null);
  const [choice, setChoice] = useState<"ask" | "session">("ask");
  const epoch = useRef(0);
  const saving = useRef(false);
  const queued = useRef<DefaultMode | null>(null);
  const live = useRef(true);

  const apply = useCallback((result: ApprovalSettingsResult) => {
    if (live.current) {
      setKnown(result.kind === "read" ? result.settings.defaultMode : null);
    }
  }, []);

  useEffect(() => {
    live.current = true;
    const started = epoch.current;
    void portsRef.current.read().then((result) => {
      if (!saving.current && started === epoch.current) {
        apply(result);
      }
    });
    return () => {
      live.current = false;
    };
  }, [apply]);

  const save = useCallback(
    (mode: DefaultMode) => {
      epoch.current += 1;
      setPending(mode);
      if (saving.current) {
        queued.current = mode;
        return;
      }
      saving.current = true;
      void (async () => {
        let result = await portsRef.current.save(mode);
        while (queued.current !== null) {
          const next = queued.current;
          queued.current = null;
          result = await portsRef.current.save(next);
        }
        saving.current = false;
        if (live.current) {
          setPending(null);
        }
        apply(result);
      })();
    },
    [apply],
  );

  const change = useCallback(
    (next: ApprovalMode) => {
      if (next !== "always") {
        setChoice(next);
      }
      save(next === "always" ? "always" : "ask");
    },
    [save],
  );

  return { mode: effectiveMode(choice, pending ?? known), change };
}
