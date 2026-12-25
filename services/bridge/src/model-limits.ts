import type { ModelGrantSpec } from "./frames";

/**
 * The input a harness is told the model takes, where it is less than the
 * window: OnCue's hold under a price line first, else the provider's cap.
 * `null` leaves the harness to read the window alone.
 */
export function harnessInputLimit(
  spec: Pick<ModelGrantSpec, "maxInput" | "harnessWindow">,
): number | null {
  return spec.harnessWindow ?? spec.maxInput ?? null;
}

/** The window a harness that takes one number is told: the input limit where there is one. */
export function harnessContextWindow(
  spec: Pick<ModelGrantSpec, "contextWindow" | "maxInput" | "harnessWindow">,
): number {
  return harnessInputLimit(spec) ?? spec.contextWindow;
}
