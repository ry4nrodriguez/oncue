import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bridgeRestoreDirOf,
  restoreDirectoryOf,
  SNAPSHOT_CALLERS,
  snapshotDirectoryOf,
  snapshotDirectoryRefusal,
  verificationRootOf,
  WHOLE_FILESYSTEM_CALLS,
} from "./snapshot-boundary.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const searchRoot = join(repoRoot, "apps/web");
const authDirectory = join(repoRoot, "apps/web/worker/auth");
const guardedExport = "constructActor";

function sourceFiles(directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    if (
      entry === "node_modules" ||
      entry === "dist" ||
      entry === "coverage" ||
      entry === ".wrangler"
    ) {
      continue;
    }
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      found.push(...sourceFiles(path));
    } else if (/\.tsx?$/.test(entry)) {
      found.push(path);
    }
  }
  return found;
}

const offenders = sourceFiles(searchRoot)
  .filter((path) => !path.startsWith(authDirectory))
  .filter((path) => readFileSync(path, "utf8").includes(guardedExport))
  .map((path) => relative(repoRoot, path));

if (offenders.length > 0) {
  console.error(
    `[check-actor-boundary] ${guardedExport} is reachable outside apps/web/worker/auth, so a caller could mint an Actor without authenticating:`,
  );
  for (const offender of offenders) {
    console.error(`  ${offender}`);
  }
  console.error(
    "An Actor may only be built by the module that verified the session. Take one as a parameter instead.",
  );
  process.exit(1);
}

console.log(`[check-actor-boundary] ${guardedExport} is confined to apps/web/worker/auth`);

// Record 08, "Environment snapshots": a snapshot copies the work tree alone,
// never the whole filesystem, which would carry /var/lib/oncue/secrets into
// provider storage beyond OnCue's redaction, revocation, and deletion.
function fail(lines) {
  for (const line of lines) {
    console.error(line);
  }
  process.exit(1);
}

const controllerDirectory = join(repoRoot, "services/sandbox-controller");
const controllerSources = readdirSync(controllerDirectory)
  .filter((entry) => entry.endsWith(".py"))
  .map((entry) => join(controllerDirectory, entry));
const workerSources = sourceFiles(join(repoRoot, "apps/web/worker")).filter(
  (path) => !/\.test\.tsx?$/.test(path) && !path.includes("/worker/test/"),
);
const wholeFilesystem = [...controllerSources, ...workerSources]
  .filter((path) => {
    const text = readFileSync(path, "utf8");
    return WHOLE_FILESYSTEM_CALLS.some((call) => text.includes(call));
  })
  .map((path) => relative(repoRoot, path));
if (wholeFilesystem.length > 0) {
  fail([
    `[check-actor-boundary] ${WHOLE_FILESYSTEM_CALLS.join(" or ")} appears in the controller or the Worker, so a sandbox could be snapshotted with its secrets inside:`,
    ...wholeFilesystem.map((path) => `  ${path}`),
    "Record 08: snapshot the work tree alone, with snapshotWorkspace.",
  ]);
}

const protocolTs = readFileSync(
  join(repoRoot, "services/bridge/src/supervisor-protocol.ts"),
  "utf8",
);
const imagesPy = readFileSync(join(controllerDirectory, "images.py"), "utf8");
const verificationRoot = verificationRootOf(protocolTs);
if (verificationRoot === null) {
  fail([
    "[check-actor-boundary] VERIFICATION_ROOT is not a plain string in supervisor-protocol.ts",
  ]);
}
const refusal = snapshotDirectoryRefusal(snapshotDirectoryOf(imagesPy), verificationRoot);
if (refusal !== null) {
  fail([
    `[check-actor-boundary] SNAPSHOT_DIRECTORY in images.py may not be snapshotted: ${refusal}`,
  ]);
}
// A restore mounts provider storage; it must not land on the supervisor's or
// the bridge's state either, and the bridge must read where it lands.
const restoreDirectory = restoreDirectoryOf(imagesPy);
const restoreRefusal = snapshotDirectoryRefusal(restoreDirectory, verificationRoot);
if (restoreRefusal !== null) {
  fail([
    `[check-actor-boundary] RESTORE_DIRECTORY in images.py may not be mounted: ${restoreRefusal}`,
  ]);
}
if (restoreDirectory !== bridgeRestoreDirOf(protocolTs)) {
  fail([
    "[check-actor-boundary] RESTORE_DIRECTORY in images.py and RESTORE_DIR in supervisor-protocol.ts differ",
  ]);
}

const sandboxDirectory = join(repoRoot, "apps/web/worker/sandbox");
const snapshotCallers = workerSources
  .filter((path) => !path.startsWith(sandboxDirectory))
  .filter((path) => readFileSync(path, "utf8").includes("snapshotWorkspace"))
  .map((path) => relative(repoRoot, path))
  .filter((path) => !SNAPSHOT_CALLERS.includes(path));
if (snapshotCallers.length > 0) {
  fail([
    "[check-actor-boundary] snapshotWorkspace is called outside its one module, which asks only after a clean scan:",
    ...snapshotCallers.map((path) => `  ${path}`),
  ]);
}

console.log(
  "[check-actor-boundary] no whole-filesystem snapshot, SNAPSHOT_DIRECTORY stays clear of the secrets, and snapshotWorkspace has one caller",
);
