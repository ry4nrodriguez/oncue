// Fails when an exported bundle holds more than one copy of React or React
// Native. Two Reacts in one app break every hook at run time, and the
// workspace has two (the web app's and this app's), so `metro.config.js`
// resolves both from this app; this reads the bundle's source maps to prove
// it. Run after `expo export --source-maps --output-dir dist`.
//
//   node scripts/check-one-react.mjs [dist]

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SINGLETONS = ["react", "react-dom", "react-native"];

/**
 * Each package's copies, as `react@19.3.0`, from pnpm store paths such as
 * `.pnpm/react@19.3.0/node_modules/react/index.js`.
 *
 * @param {readonly string[]} sources
 * @returns {Map<string, Set<string>>}
 */
export function copiesIn(sources) {
  const found = new Map(SINGLETONS.map((name) => [name, new Set()]));
  for (const source of sources) {
    for (const name of SINGLETONS) {
      const store = source.match(
        new RegExp(`\\.pnpm/(${name.replace("-", "\\-")}@[^/_]+)[^/]*/node_modules/${name}/`),
      );
      if (store !== null) {
        found.get(name)?.add(store[1] ?? "");
      }
    }
  }
  return found;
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
    console.error(`[one-react] no source map under ${root}; export with --source-maps first`);
    process.exit(1);
  }
  let failed = false;
  for (const map of maps) {
    const { sources } = JSON.parse(readFileSync(map, "utf8"));
    const found = copiesIn(sources);
    const react = found.get("react") ?? new Set();
    const native = found.get("react-native") ?? new Set();
    const line = SINGLETONS.map(
      (name) => `${name}: ${[...(found.get(name) ?? [])].join(", ") || "none"}`,
    );
    console.log(`[one-react] ${map}: ${line.join("; ")}`);
    if (react.size !== 1 || native.size !== 1 || (found.get("react-dom")?.size ?? 0) > 1) {
      failed = true;
    }
  }
  if (failed) {
    console.error("[one-react] a bundle holds no React, or more than one copy of a React package");
    process.exit(1);
  }
}
