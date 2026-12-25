// Fails when an exported bundle holds any file of `packages/models`. Prices
// reach the phone from the Worker, so an installed build, which can be days
// old, never carries a copy of them. Run after `expo export --source-maps`.
//
//   node scripts/check-no-model-data.mjs [dist]

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The model package's files among a bundle's sources, by workspace path or
 * by its name under `node_modules`.
 *
 * @param {readonly string[]} sources
 * @returns {string[]}
 */
export function modelFilesIn(sources) {
  return sources.filter((source) => /(^|\/)(packages\/models|@oncue\/models)\//.test(source));
}

/**
 * @param {string} directory
 * @returns {string[]}
 */
function mapsUnder(directory) {
  /** @type {string[]} */
  const maps = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      maps.push(...mapsUnder(path));
    } else if (entry.endsWith(".map")) {
      maps.push(path);
    }
  }
  return maps;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[2] ?? "dist";
  const maps = mapsUnder(root);
  if (maps.length === 0) {
    console.error(`[no-model-data] no source map under ${root}; export with --source-maps first`);
    process.exit(1);
  }
  let failed = false;
  for (const map of maps) {
    const { sources } = JSON.parse(readFileSync(map, "utf8"));
    const found = modelFilesIn(sources);
    console.log(`[no-model-data] ${map}: ${found.length === 0 ? "none" : found.join(", ")}`);
    failed ||= found.length > 0;
  }
  if (failed) {
    console.error("[no-model-data] a bundle holds the model data, which only the Worker may");
    process.exit(1);
  }
}
