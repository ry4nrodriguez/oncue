import type { ModelEntry } from "./entry";

/** How much a run's context may hold before the provider refuses the request: the input cap where there is one, else the window. */
export function inputLimit(entry: Pick<ModelEntry, "context">): number {
  return entry.context.maxInput ?? entry.context.window;
}
