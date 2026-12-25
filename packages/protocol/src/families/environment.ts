import { defineFamily } from "../define";
import {
  boolean,
  boundedList,
  counter,
  nullable,
  picklist,
  shortText,
  strictObject,
  summaryText,
} from "../schema";

// Record 08's environment: what the sandbox ran to prepare the repository
// before the agent started. The command is the repository's text, clipped;
// the output tail is redacted by the bridge and untrusted. A path names a file
// the setup left holding a setup-only value, never the value.
export const ENVIRONMENT_EVENTS = defineFamily("environment", {
  "environment.setup": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      phase: picklist(["started", "finished"]),
      source: picklist(["repository_file", "detected"]),
      command: summaryText,
      // Null while it runs. The last three keep the agent from starting:
      // `secret_left`, setup left a value it was given in a file;
      // `processes_left`, something it started could not be ended;
      // `unchecked`, what it left could not be scanned.
      outcome: nullable(
        picklist([
          "succeeded",
          "failed",
          "timed_out",
          "could_not_run",
          "secret_left",
          "processes_left",
          "unchecked",
        ]),
      ),
      exitCode: nullable(counter),
      durationMs: nullable(counter),
      secretPaths: boundedList(shortText),
      outputTail: nullable(summaryText),
    }),
  },
  // The services the project file asked for, started before setup: each
  // started, failed to become ready, or not installed where the sandbox runs.
  "environment.services": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      services: boundedList(
        strictObject({
          name: picklist(["postgres", "redis"]),
          outcome: picklist(["started", "failed", "unavailable"]),
          durationMs: counter,
        }),
      ),
    }),
  },
  // The repository's app (`start` in the project file), started on request.
  // `port` is the app's own port on loopback; nothing here says how a person
  // reaches it.
  "environment.app": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      appRunId: shortText,
      state: picklist(["starting", "ready", "failed", "exited", "stopped"]),
      port: counter,
      durationMs: nullable(counter),
      exitCode: nullable(counter),
      // Why a start failed: it never answered in time, it could not be
      // started, or it exited before it was ready.
      reason: nullable(picklist(["timed_out", "could_not_start", "exited_early"])),
      outputTail: nullable(summaryText),
    }),
  },
  // The live preview's state in this sandbox (record 09): whether the relay
  // holds the preview port, and whether the project file declares an app and
  // on which loopback port it is shown (`preview.port`, else `start.port`).
  // Sent once the runtime is ready, and again when an `app.start` reads a
  // changed file.
  "environment.preview": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      relay: picklist(["available", "unavailable"]),
      declared: boolean(),
      port: nullable(counter),
      source: nullable(picklist(["start", "preview"])),
    }),
  },
  // Record 08's environment snapshots, from the control plane: a restore of
  // the repository's prepared tree before the clone is handed over, and a
  // save after setup and before the agent starts. The step is its own row
  // step, so a first session's wait for its save is visible.
  "environment.snapshot": {
    scope: "session",
    origin: "control",
    durability: "durable",
    payload: strictObject({
      phase: picklist(["restoring", "restore_failed", "saving", "saved", "save_failed"]),
      // Why a restore or a save did not happen: the snapshot was gone, or the
      // provider did not complete the request.
      reason: nullable(picklist(["expired", "provider_failed"])),
      durationMs: nullable(counter),
    }),
  },
  // From the sandbox: the restored tree's ignored files were copied onto the
  // fresh clone, or could not be; the clone stands either way.
  "environment.restore": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({
      outcome: picklist(["copied", "copy_failed"]),
      durationMs: counter,
    }),
  },
  // From the sandbox: setup finished and its tree scanned clean, and the
  // bridge holds the agent until the control plane has saved the tree.
  "environment.snapshot_ready": {
    scope: "session",
    origin: "sandbox",
    durability: "durable",
    payload: strictObject({}),
  },
});
