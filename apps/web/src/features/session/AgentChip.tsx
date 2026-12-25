/**
 * The composer's two controls for the agent, side by side: which harness
 * runs, and which model it drives at what effort. The harness control appears
 * only where there is a choice of harness, and the model list holds only the
 * models the chosen harness can run.
 *
 * Popovers rather than menus: the effort has its own control, so the model
 * panel stays open for it. Picking a harness or a model closes its panel, so
 * neither covers Send.
 */

import {
  catalogModels,
  catalogProviders,
  type ModelCatalog,
  type ModelProvider,
  type ModelSpecSummary,
} from "@oncue/client";
import type { EffortLevel } from "@oncue/protocol";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HarnessMark } from "@/features/harnesses/HarnessMark";
import { type HarnessOption, selectedHarnessOf } from "@/features/harnesses/harness-state";
import { cn } from "@/lib/utils";
import { moveRowFocus } from "./composer-menu";
import { EffortPicker } from "./EffortPicker";
import {
  type InactiveKey,
  type ModelChoice,
  ModelPicker,
  modelSummaryOf,
  RowMark,
  unconnectedRowsOf,
} from "./ModelPicker";
import { RuntimePicker, showsHarnessChoice } from "./RuntimePicker";

export interface AgentChipProps {
  /** Every harness with its state; empty when the Worker sent no list. */
  readonly harnesses: readonly HarnessOption[];
  readonly selectedHarnessId: string | null;
  /** Absent where the harness is fixed, as on a session, which keeps the one it started with. */
  readonly onSelectHarness?: ((id: string) => void) | undefined;
  /** The workspace's own model connections, empty until one is added. */
  readonly choices: readonly ModelChoice[];
  readonly selectedConnectionId: string | null;
  /** The model on that connection; `null` names its recommended row. */
  readonly selectedModelId: string | null;
  /** Both absent where the model is fixed, as on a session, whose runs keep their model. */
  readonly onSelectConnection?: ((id: string) => void) | undefined;
  readonly onSelectModel?: ((connectionId: string, modelId: string) => void) | undefined;
  /** Every provider's models, so a model with no key is listed with a Connect link. */
  readonly catalog?: ModelCatalog | undefined;
  /** Providers whose key stopped working; their models are listed with the way to replace it. */
  readonly inactiveKeys?: readonly InactiveKey[] | undefined;
  /** The selected model's levels; `null` for a model with no effort parameter. */
  readonly effortLevels: readonly EffortLevel[] | null;
  readonly effort: EffortLevel | null;
  readonly onEffortChange: (level: EffortLevel) => void;
  readonly disabled?: boolean;
}

const CHIP =
  "group/chip flex shrink-0 items-center gap-1.5 rounded-md @max-[400px]/strip:px-1.5 px-2 py-1.5 text-[13px] text-text transition-colors hover:bg-hover disabled:opacity-60 data-[popup-open]:bg-hover";

const PANEL =
  "scroll-pill flex max-h-[var(--available-height)] w-[240px] max-w-[calc(100vw-24px)] flex-col divide-y divide-border-soft overflow-y-auto";

/** Flip to the other side of the chip and slide along it, but never fall back to its left or right. */
const ATTACHED = { side: "flip", align: "shift", fallbackAxisSide: "none" } as const;

/** The connections whose models a harness can run; all of them where no harness narrows the list. */
export function runnableChoices(
  choices: readonly ModelChoice[],
  harness: HarnessOption | null,
): readonly ModelChoice[] {
  if (harness === null) {
    return choices;
  }
  return choices.filter(
    (choice) => choice.provider === undefined || harness.providers.includes(choice.provider),
  );
}

/** The catalog with only the providers a harness can run, so no row offers a key it could not use. */
export function runnableCatalog(
  catalog: ModelCatalog | undefined,
  harness: HarnessOption | null,
): ModelCatalog | undefined {
  if (catalog === undefined || harness === null) {
    return catalog;
  }
  const runnable: Partial<Record<ModelProvider, readonly ModelSpecSummary[]>> = {
    anthropic: harness.providers.includes("anthropic") ? catalog.anthropic : [],
    openai: harness.providers.includes("openai") ? catalog.openai : [],
  };
  for (const provider of catalogProviders(catalog)) {
    if (provider !== "anthropic" && provider !== "openai") {
      runnable[provider] = harness.providers.includes(provider)
        ? catalogModels(catalog, provider)
        : [];
    }
  }
  return runnable as ModelCatalog;
}

/** What the chip is called: the model, and the effort where the model has one. */
export function agentChipName(named: string, effort: EffortLevel | null): string {
  return effort === null ? `Model: ${named}` : `Model: ${named}, ${effort} effort`;
}

export function AgentChip({
  harnesses,
  selectedHarnessId,
  onSelectHarness,
  choices,
  selectedConnectionId,
  selectedModelId,
  onSelectConnection,
  onSelectModel,
  catalog,
  inactiveKeys,
  effortLevels,
  effort,
  onEffortChange,
  disabled = false,
}: AgentChipProps) {
  const model = modelSummaryOf(choices, selectedConnectionId, selectedModelId);
  const modelFixed = onSelectConnection === undefined && onSelectModel === undefined;
  const harness = selectedHarnessOf(harnesses, selectedHarnessId, onSelectHarness === undefined);
  // An effort is shown only with the levels it is one of.
  const level = effortLevels === null ? null : effort;
  // With no key and no catalog to say what a key unlocks, the model panel
  // would be empty, so the model control does not open.
  const nothingToList =
    choices.length === 0 && (modelFixed || unconnectedRowsOf(choices, catalog).length === 0);

  // Where the harness is a choice, it has its own control and narrows the models listed.
  const chosenHarness = harness !== null && showsHarnessChoice(harnesses) ? harness : null;
  const listed = modelFixed ? choices : runnableChoices(choices, chosenHarness);
  const listedCatalog = runnableCatalog(catalog, chosenHarness);

  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const [harnessOpen, setHarnessOpen] = useState(false);

  return (
    <div className="flex min-w-0 shrink-0 items-center gap-0.5">
      {chosenHarness === null ? null : (
        <Popover open={harnessOpen} onOpenChange={setHarnessOpen}>
          <PopoverTrigger
            disabled={disabled}
            aria-label={`Harness: ${chosenHarness.name}`}
            data-testid="harness-chip"
            className={CHIP}
          >
            <HarnessMark id={chosenHarness.id} className="h-3.5 w-auto shrink-0" />
            {/* The mark alone on a narrow bar, so the model's name stays. */}
            <span className="@max-[520px]/strip:hidden min-w-0 truncate">{chosenHarness.name}</span>
            <ChevronDown className="size-3.5 shrink-0 text-faint" aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent
            align="end"
            side="bottom"
            sideOffset={8}
            collisionAvoidance={ATTACHED}
            aria-label="Harness"
            data-testid="harness-panel"
            onKeyDown={moveRowFocus}
            className={PANEL}
          >
            <RuntimePicker
              harnesses={harnesses}
              selectedId={chosenHarness.id}
              onSelect={
                onSelectHarness === undefined
                  ? undefined
                  : (id) => {
                      onSelectHarness(id);
                      setHarnessOpen(false);
                    }
              }
            />
          </PopoverContent>
        </Popover>
      )}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          disabled={disabled || nothingToList}
          aria-label={nothingToList ? model.label : agentChipName(model.named, level)}
          data-testid="agent-chip"
          // It never shrinks below its words; past a share of the bar the model's name truncates.
          className={cn(CHIP, "max-w-[50cqi]")}
        >
          <RowMark provider={model.selected?.provider} className="h-3.5 w-auto shrink-0" />
          <span className="min-w-0 truncate" data-testid="agent-chip-model">
            {model.label}
          </span>
          {level === null ? null : (
            // The first thing to go on a narrow bar, so the model's name stays. It
            // takes the text colour over the chip's hover fill, which is too dark for the muted one.
            <span
              className="@max-[460px]/strip:hidden shrink-0 text-muted-foreground group-hover/chip:text-text group-data-[popup-open]/chip:text-text"
              data-testid="agent-chip-effort"
            >
              {level}
            </span>
          )}
          <ChevronDown className="size-3.5 shrink-0 text-faint" aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent
          align="end"
          side="bottom"
          sideOffset={8}
          // Below the chip, or above where there is more room, and never beside
          // it: a panel that fits neither way is capped, not moved away.
          collisionAvoidance={ATTACHED}
          aria-label="Model and effort"
          data-testid="agent-panel"
          onKeyDown={moveRowFocus}
          // Capped to the room the page gives it. On a short screen the model list
          // scrolls inside it, so the effort stays in view.
          className={PANEL}
        >
          <ModelPicker
            choices={listed}
            selectedId={selectedConnectionId}
            selectedModelId={selectedModelId}
            onSelect={onSelectConnection}
            onSelectModel={onSelectModel}
            onPicked={close}
            catalog={listedCatalog}
            inactiveKeys={inactiveKeys}
          />
          {/* Effort belongs to a model, so with none chosen there is nothing to say about it. */}
          {model.selected === undefined ? null : (
            <EffortPicker
              levels={effortLevels}
              value={level}
              modelName={model.label}
              onChange={onEffortChange}
            />
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
