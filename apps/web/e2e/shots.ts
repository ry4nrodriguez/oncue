import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where one suite keeps its screenshots, or null when they are off.
 * `ONCUE_SHOTS=1` turns them on for every suite, under
 * `apps/web/test-results/screenshots/<suite>/`, which the next run clears.
 */
export function shotsDir(suite: string): string | null {
  return process.env.ONCUE_SHOTS === "1"
    ? join(fileURLToPath(new URL("../test-results/screenshots", import.meta.url)), suite)
    : null;
}
