/**
 * Settings, Agent permissions (record 09): how every new session answers the
 * coding agent's own permission asks, and the kinds of request a card was
 * told to always allow. The defaults are a list with a check on the one in
 * force; each saved rule can be forgotten, or all of them at once. This page
 * is the only place a saved rule is forgotten. The control plane decides
 * every ask from this; the page only reads and changes it.
 */

import {
  type ApprovalSettingsResult,
  CATEGORY_LABEL,
  DEFAULT_CHOICES,
  type WorkspaceDefaultMode,
} from "@oncue/client";
import type { PermissionCategory } from "@oncue/protocol";
import { Check } from "lucide-react";
import { useState } from "react";
import { GROUP } from "@/components/ui/button-classes";
import { useApprovalSettings } from "@/features/approvals/use-approval-settings";
import {
  forgetApprovalRules,
  readApprovalSettings,
  removeApprovalRule,
  setApprovalDefault,
} from "@/lib/api/approval-settings";
import { cn } from "@/lib/utils";

export interface AgentPermissionsSectionProps {
  /** Tests pass their own; the page uses the Worker's routes. */
  readonly api?: {
    readonly read: () => Promise<ApprovalSettingsResult>;
    readonly setDefault: typeof setApprovalDefault;
    readonly remove: (category: PermissionCategory) => Promise<ApprovalSettingsResult>;
    readonly forgetAll: () => Promise<ApprovalSettingsResult>;
  };
}

const REAL_API = {
  read: readApprovalSettings,
  setDefault: setApprovalDefault,
  remove: removeApprovalRule,
  forgetAll: forgetApprovalRules,
};

export function AgentPermissionsSection({ api = REAL_API }: AgentPermissionsSectionProps) {
  const { settings, status, apply } = useApprovalSettings(api.read);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const change = (work: () => Promise<ApprovalSettingsResult>) => {
    if (busy) {
      return;
    }
    setBusy(true);
    setFailed(false);
    void work().then((result) => {
      setBusy(false);
      setFailed(result.kind !== "read");
      apply(result);
    });
  };
  const choose = (mode: WorkspaceDefaultMode) => {
    if (settings?.defaultMode !== mode) {
      change(() => api.setDefault(mode));
    }
  };

  return (
    <div className="h-full overflow-y-auto px-4 pt-12 pb-10 sm:px-8">
      <div className="mx-auto max-w-[760px]">
        <h1 className="font-semibold text-[20px] text-text tracking-tight">Agent permissions</h1>
        <p className="mt-1 text-[14px] text-muted-foreground leading-6">
          The default for new sessions.
        </p>

        {settings === null ? (
          <p
            data-testid="approval-default-loading"
            className="mt-6 text-[13px] text-muted-foreground"
          >
            {status === "failed" ? "Could not read this setting." : "Loading…"}
          </p>
        ) : (
          <div
            role="radiogroup"
            aria-label="Default for every session"
            data-testid="approval-default"
            className={cn(GROUP, "mt-6 divide-y divide-border")}
          >
            {DEFAULT_CHOICES.map((choice) => {
              const chosen = settings.defaultMode === choice.mode;
              return (
                <label
                  key={choice.mode}
                  data-testid={`approval-default-${choice.mode}`}
                  data-checked={chosen ? "true" : "false"}
                  className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 transition-colors hover:bg-hover has-[:disabled]:cursor-default has-[:disabled]:opacity-60 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-text/60 has-[:focus-visible]:-outline-offset-2"
                >
                  {/* Named by the choice's name; its line says what it does. */}
                  <input
                    type="radio"
                    name="approval-default"
                    value={choice.mode}
                    checked={chosen}
                    disabled={busy}
                    onChange={() => choose(choice.mode)}
                    aria-labelledby={`approval-default-${choice.mode}-name`}
                    aria-describedby={`approval-default-${choice.mode}-what`}
                    className="sr-only"
                  />
                  <span className="min-w-0 flex-1">
                    <span
                      id={`approval-default-${choice.mode}-name`}
                      className="block text-[13px] text-text"
                    >
                      {choice.name}
                    </span>
                    <span
                      id={`approval-default-${choice.mode}-what`}
                      className="block text-[12px] text-faint"
                    >
                      {choice.description}
                    </span>
                  </span>
                  <span className="flex size-4 shrink-0 items-center justify-center">
                    {chosen ? <Check className="size-4 text-text" aria-hidden="true" /> : null}
                  </span>
                </label>
              );
            })}
          </div>
        )}

        {failed ? (
          <p role="status" className="mt-3 text-[13px] text-danger">
            OnCue couldn't save that. Try again.
          </p>
        ) : null}

        {settings === null || settings.rules.length === 0 ? null : (
          <section aria-labelledby="approval-rules-heading" className="mt-8">
            <div className="flex items-baseline justify-between gap-3">
              <h2
                id="approval-rules-heading"
                className="font-medium text-[14px] text-text tracking-tight"
              >
                Always allowed
              </h2>
              <button
                type="button"
                data-testid="approval-rules-forget-all"
                disabled={busy}
                onClick={() => change(api.forgetAll)}
                className="text-[12.5px] text-muted-foreground underline-offset-2 hover:underline disabled:opacity-60"
              >
                Forget all
              </button>
            </div>
            <ul data-testid="approval-rules" className={cn(GROUP, "mt-3 divide-y divide-border")}>
              {settings.rules.map((rule) => (
                <li
                  key={rule.category}
                  data-testid={`approval-rule-${rule.category}`}
                  className="flex items-center justify-between gap-3 px-4 py-3"
                >
                  <span className="text-[13px] text-text">{CATEGORY_LABEL[rule.category]}</span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Forget ${CATEGORY_LABEL[rule.category]}`}
                    onClick={() => change(() => api.remove(rule.category))}
                    className="text-[12.5px] text-muted-foreground underline-offset-2 hover:underline disabled:opacity-60"
                  >
                    Forget
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
