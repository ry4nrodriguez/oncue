/**
 * The annotation picker (`services/bridge/annotate/`), which `build.ts`
 * bundles for the browser and writes into the bridge bundle as a string. A
 * bridge run from source has no bundle, so its relay serves no picker.
 */

declare const __ONCUE_ANNOTATE_SCRIPT__: string | undefined;

export function bundledAnnotateScript(): string | null {
  return typeof __ONCUE_ANNOTATE_SCRIPT__ === "string" ? __ONCUE_ANNOTATE_SCRIPT__ : null;
}
