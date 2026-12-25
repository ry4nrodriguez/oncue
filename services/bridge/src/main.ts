/**
 * The sandbox bridge's entry point and control connection (record 02). The
 * bridge dials the session object outbound, so the sandbox has no listening
 * surface and record 09's egress policy can be a domain allowlist; the cost is
 * that reconnection is the bridge's job.
 *
 * Every decision lives in pure functions in `./protocol`, so `main.test.ts`
 * drives the same code a sandbox runs without a socket or clock, and the
 * Worker can import it without this file's Node-only I/O.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_DEFINITIONS, HARNESS_IDS } from "@oncue/protocol/harnesses";
import { WebSocket } from "ws";
import { agentIo, type PreviewPlan, type RuntimeOverrides } from "./agent-io";
import { createLocalSupervisor } from "./local-supervisor";
import { holdPreviewPort } from "./preview-splice";
import {
  type BridgeConfig,
  type BridgeIo,
  type BridgeLink,
  bridgeConfig,
  UNSTAMPED_BRIDGE_VERSION,
} from "./protocol";
import type { SupervisorClient } from "./supervisor-client";
import {
  imageHasBrowser,
  PREVIEW_HELD_ENV_KEY,
  PREVIEW_RELAY_SOCKET,
  TERMINAL_PATH,
} from "./supervisor-protocol";

export * from "./protocol";

/** Where `images.py`'s entrypoint leaves the credential, readable by this uid only. */
export const DEFAULT_BOOTSTRAP_FILE = "/opt/oncue/bootstrap";

export interface BridgeEnvironment {
  readonly ONCUE_SESSION_ID?: string | undefined;
  readonly ONCUE_SANDBOX_GENERATION?: string | undefined;
  readonly ONCUE_CONTROL_PLANE_ORIGIN?: string | undefined;
  readonly ONCUE_BOOTSTRAP_FILE?: string | undefined;
}

/**
 * The commit this bundle was built from, a literal stamped by `build.ts`.
 * Undefined from source and under tests, where the bridge reports itself as
 * unstamped.
 */
declare const __ONCUE_BRIDGE_VERSION__: string | undefined;

export function bridgeVersion(): string {
  return typeof __ONCUE_BRIDGE_VERSION__ === "string"
    ? __ONCUE_BRIDGE_VERSION__
    : UNSTAMPED_BRIDGE_VERSION;
}

export type StartupPlan =
  | { readonly kind: "ready"; readonly config: BridgeConfig }
  | { readonly kind: "misconfigured"; readonly missing: readonly string[] };

/**
 * Reads the session's identity from the environment and the credential from a
 * file. The credential is never an environment variable, because every child
 * process inherits the environment and the agent is a child process.
 */
export function planStartup(
  env: BridgeEnvironment,
  readCredential: (path: string) => string,
  version: string = UNSTAMPED_BRIDGE_VERSION,
): StartupPlan {
  const missing: string[] = [];
  const sessionId = env.ONCUE_SESSION_ID;
  if (sessionId === undefined) {
    missing.push("ONCUE_SESSION_ID");
  }
  const generation = env.ONCUE_SANDBOX_GENERATION;
  if (generation === undefined) {
    missing.push("ONCUE_SANDBOX_GENERATION");
  }
  const origin = env.ONCUE_CONTROL_PLANE_ORIGIN;
  if (origin === undefined) {
    missing.push("ONCUE_CONTROL_PLANE_ORIGIN");
  }
  if (sessionId === undefined || generation === undefined || origin === undefined) {
    return { kind: "misconfigured", missing };
  }
  const credential = readCredential(env.ONCUE_BOOTSTRAP_FILE ?? DEFAULT_BOOTSTRAP_FILE);
  if (credential.length === 0) {
    return { kind: "misconfigured", missing: ["bootstrap credential"] };
  }
  return {
    kind: "ready",
    config: bridgeConfig(
      { sessionId, generation: Number(generation), bootstrapCredential: credential },
      origin,
      { bridgeVersion: version },
    ),
  };
}

/** How long the WebSocket upgrade may take before the attempt counts as a dropped one. */
export const HANDSHAKE_TIMEOUT_MS = 20_000;

export function nodeBridgeIo(): BridgeIo {
  return {
    connect(url, headers) {
      return new Promise<BridgeLink>((resolve, reject) => {
        const socket = new WebSocket(url, { headers, handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
        socket.once("open", () => {
          // An error after the open is followed by `close`, which ends the
          // link; without a listener it would end the process instead.
          socket.on("error", () => {});
          resolve({
            send: (text) => socket.send(text),
            close: () => socket.close(),
            terminate: () => socket.terminate(),
            ping: () => socket.ping(),
            bufferedAmount: () => socket.bufferedAmount,
            onPong: (listener) => socket.on("pong", () => listener()),
            onMessage: (listener) => socket.on("message", (data) => listener(String(data))),
            onClose: (listener) => socket.once("close", (code: number) => listener(code)),
          });
        });
        socket.once("error", reject);
      });
    },
    startHeartbeat(intervalMs, tick) {
      const handle = setInterval(tick, intervalMs);
      return () => clearInterval(handle);
    },
    sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    },
    log(line) {
      process.stdout.write(`${line}\n`);
    },
    newEventId() {
      return randomUUID();
    },
    now() {
      return new Date().toISOString();
    },
    nowMs() {
      return Date.now();
    },
    random() {
      return Math.random();
    },
  };
}

export interface DevSupervisorEnv {
  readonly ONCUE_DEV_SUPERVISOR?: string | undefined;
  readonly ONCUE_DEV_OPENCODE_BIN?: string | undefined;
  readonly ONCUE_DEV_WORKSPACE?: string | undefined;
  /**
   * Optional: the port the harness serves on, whichever harness the session
   * runs. Several bridges share the dev host, from one stack or several, so
   * the image's fixed per-harness ports would collide; the controller double
   * picks a free one, and `resolveDevSupervisorPlan` picks one when unset.
   */
  readonly ONCUE_DEV_RUNTIME_PORT?: string | undefined;
  /**
   * Optional, one per harness besides OpenCode: that harness's binary on this
   * machine, under the variable its definition names (`localBinaryVariable`),
   * for a session whose harness it is.
   */
  readonly [variable: `ONCUE_DEV_${string}_BIN`]: string | undefined;
  /** Optional: the dev stack's askpass script, the image's `/opt/oncue/askpass` on this machine, for a real GitHub. */
  readonly ONCUE_DEV_ASKPASS?: string | undefined;
  /**
   * Optional: this machine's `python3` and the repository's terminal host
   * (`services/sandbox-controller/sandbox/terminal_host.py`). Without both a
   * session on this host cannot open a terminal.
   */
  readonly ONCUE_DEV_PYTHON?: string | undefined;
  readonly ONCUE_DEV_TERMINAL_HOST?: string | undefined;
  /**
   * Optional: a Chromium headless shell on this machine, for the agent's
   * browser. The browser host is the bridge's own `dist/browser-host.mjs`,
   * run by this Node; without the shell the browser tools are not offered.
   */
  readonly ONCUE_DEV_CHROMIUM_BIN?: string | undefined;
  /**
   * Optional: the loopback port the controller double gave this sandbox's
   * preview, standing in for Modal's tunnel. The dev host holds it here, in
   * place of the root supervisor, and splices it to the relay as root does.
   */
  readonly ONCUE_DEV_PREVIEW_PORT?: string | undefined;
  readonly PATH?: string | undefined;
}

/** Each harness's binary this machine names, by runtime id, from the variables the definitions name. */
export function localRuntimeBinaries(env: DevSupervisorEnv): Readonly<Record<string, string>> {
  const binaries: Record<string, string> = {};
  for (const id of HARNESS_IDS) {
    const variable = HARNESS_DEFINITIONS[id].localBinaryVariable;
    const value = variable === null ? undefined : env[variable as `ONCUE_DEV_${string}_BIN`];
    if (value !== undefined) {
      binaries[id] = value;
    }
  }
  return binaries;
}

export interface DevSupervisorPlan {
  readonly overrides: RuntimeOverrides;
  readonly connect: () => Promise<SupervisorClient>;
  /** The preview port to hold and the relay's socket, when the double gave one. */
  readonly preview?: { readonly port: number; readonly socketPath: string };
}

/**
 * The developer-machine escape hatch from the root supervisor. No sandbox image
 * sets `ONCUE_DEV_SUPERVISOR`, so every sandbox uses the Unix-socket client.
 * `pnpm dev`'s controller double sets it to `"inprocess"` with a local
 * `opencode` binary and a directory that plays `/workspace`, so
 * `local-supervisor.ts` runs the harness as the current user with no second
 * Unix user and no root process.
 */
export function devSupervisorPlan(env: DevSupervisorEnv): DevSupervisorPlan | null {
  if (env.ONCUE_DEV_SUPERVISOR !== "inprocess") {
    return null;
  }
  const binary = env.ONCUE_DEV_OPENCODE_BIN;
  const workspaceDir = env.ONCUE_DEV_WORKSPACE;
  if (binary === undefined || workspaceDir === undefined) {
    throw new Error(
      "ONCUE_DEV_SUPERVISOR=inprocess needs ONCUE_DEV_OPENCODE_BIN and ONCUE_DEV_WORKSPACE set",
    );
  }
  const port =
    env.ONCUE_DEV_RUNTIME_PORT === undefined ? undefined : Number(env.ONCUE_DEV_RUNTIME_PORT);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) {
    throw new Error("ONCUE_DEV_RUNTIME_PORT must be a TCP port");
  }
  const previewPort =
    env.ONCUE_DEV_PREVIEW_PORT === undefined ? undefined : Number(env.ONCUE_DEV_PREVIEW_PORT);
  if (
    previewPort !== undefined &&
    !(Number.isInteger(previewPort) && previewPort > 0 && previewPort < 65536)
  ) {
    throw new Error("ONCUE_DEV_PREVIEW_PORT must be a TCP port");
  }
  const checkOutputDir = join(dirname(workspaceDir), "checks");
  const baseTreeRoot = join(dirname(workspaceDir), "base");
  const secretsDir = join(dirname(workspaceDir), "secrets");
  const attachmentsRoot = join(dirname(workspaceDir), "attachments");
  // Every harness but OpenCode runs under the runtime host: this machine's
  // Node and the host bundle beside this one (`dist/runtime-host.mjs`), and
  // Pi with OnCue's extension from the same build (`dist/pi-extension.mjs`).
  const runtimeBinaries = localRuntimeBinaries(env);
  const pi = runtimeBinaries.pi;
  const bundleDir = dirname(fileURLToPath(import.meta.url));
  const hosted =
    Object.keys(runtimeBinaries).length === 0
      ? {}
      : {
          runtimeBinaries,
          runtimeHost: { node: process.execPath, host: join(bundleDir, "runtime-host.mjs") },
        };
  const extension =
    pi === undefined ? {} : { runtimeExtension: join(bundleDir, "pi-extension.mjs") };
  return {
    // A Unix socket path must stay short (104 bytes on macOS), and the dev
    // host's temporary directories are long, so it sits in /tmp by port.
    ...(previewPort === undefined
      ? {}
      : { preview: { port: previewPort, socketPath: `/tmp/oncue-preview-${previewPort}.sock` } }),
    overrides: {
      workspaceDir,
      browser: env.ONCUE_DEV_CHROMIUM_BIN !== undefined && env.ONCUE_DEV_CHROMIUM_BIN !== "",
      ...(env.ONCUE_DEV_ASKPASS === undefined ? {} : { askpassPath: env.ONCUE_DEV_ASKPASS }),
      ...(port === undefined ? {} : { runtimePort: port }),
      runtimeBinary: binary,
      ...hosted,
      ...extension,
      // One level above /workspace, as on the image, so OpenCode's XDG dirs
      // land beside the clone rather than inside it.
      runtimeHome: dirname(workspaceDir),
      secretsDir,
      // A checkpoint's private index and objects, beside the clone and never
      // inside it, as `/opt/oncue/checkpoint` is on the image.
      checkpointDir: join(dirname(workspaceDir), "checkpoint"),
      // `/var/lib/oncue/checks` and `/var/lib/oncue/base` on the image.
      checkOutputDir,
      baseTreeRoot,
      // `/var/lib/oncue/attachments` on the image.
      attachmentsRoot,
      // `/mnt/oncue-restore` on the image, where the controller double copies
      // a saved tree as Modal mounts one.
      restoreDir: join(dirname(workspaceDir), "restore"),
      // A check runs `npm` or `pnpm` wherever this machine keeps them.
      ...(env.PATH === undefined ? {} : { checkPath: env.PATH }),
    },
    connect: () =>
      Promise.resolve(
        createLocalSupervisor({
          binary,
          workspaceDir,
          checkOutputDir,
          baseTreeRoot,
          secretsDir,
          attachmentsRoot,
          ...hosted,
          ...(env.ONCUE_DEV_PYTHON === undefined || env.ONCUE_DEV_TERMINAL_HOST === undefined
            ? {}
            : {
                terminal: {
                  python: env.ONCUE_DEV_PYTHON,
                  host: env.ONCUE_DEV_TERMINAL_HOST,
                  // The agent's home, as `runtimeHome` above, beside the clone.
                  home: dirname(workspaceDir),
                  path: env.PATH ?? TERMINAL_PATH,
                },
              }),
          ...(env.ONCUE_DEV_CHROMIUM_BIN === undefined || env.ONCUE_DEV_CHROMIUM_BIN === ""
            ? {}
            : {
                browser: {
                  node: process.execPath,
                  host: join(dirname(fileURLToPath(import.meta.url)), "browser-host.mjs"),
                  executable: env.ONCUE_DEV_CHROMIUM_BIN,
                  // A directory of its own beside the clone, for Chromium's profiles.
                  home: join(dirname(workspaceDir), "browser"),
                },
              }),
        }),
      ),
  };
}

/** A loopback port nothing holds right now, released for the harness to bind. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => (port === 0 ? reject(new Error("no free port")) : resolve(port)));
    });
  });
}

/**
 * `devSupervisorPlan` with the harness port always settled on the dev host:
 * the one `ONCUE_DEV_RUNTIME_PORT` names, or a free one picked here. A bridge
 * started without it would otherwise fall back to the image's fixed port for
 * its harness, which another bridge on this machine may already hold.
 */
export async function resolveDevSupervisorPlan(
  env: DevSupervisorEnv,
  pickPort: () => Promise<number> = freeLoopbackPort,
): Promise<DevSupervisorPlan | null> {
  if (env.ONCUE_DEV_SUPERVISOR !== "inprocess" || env.ONCUE_DEV_RUNTIME_PORT !== undefined) {
    return devSupervisorPlan(env);
  }
  return devSupervisorPlan({ ...env, ONCUE_DEV_RUNTIME_PORT: String(await pickPort()) });
}

/**
 * Where the preview relay listens, if anywhere. In a sandbox the supervisor
 * holds the port and says so (`ONCUE_PREVIEW_HELD`); on the dev host this
 * process holds the double's port itself first. Without either, no relay.
 */
export async function planPreview(
  env: { readonly [PREVIEW_HELD_ENV_KEY]?: string | undefined },
  dev: DevSupervisorPlan | null,
  log: (line: string) => void,
  hold: typeof holdPreviewPort = holdPreviewPort,
): Promise<PreviewPlan | null> {
  if (dev === null) {
    return env[PREVIEW_HELD_ENV_KEY] === "1"
      ? { socketPath: PREVIEW_RELAY_SOCKET, scheme: "https" }
      : null;
  }
  if (dev.preview === undefined) {
    return null;
  }
  try {
    await hold({
      port: dev.preview.port,
      required: "127.0.0.1",
      optional: [],
      relaySocket: dev.preview.socketPath,
    });
  } catch {
    log("bridge: the dev host could not hold the preview port; this sandbox has no preview");
    return null;
  }
  return { socketPath: dev.preview.socketPath, scheme: "http" };
}

export async function main(): Promise<number> {
  const io = nodeBridgeIo();
  const plan = planStartup(
    process.env,
    (path) => readFileSync(path, "utf8").trim(),
    bridgeVersion(),
  );
  if (plan.kind === "misconfigured") {
    io.log(`bridge cannot start, missing: ${plan.missing.join(", ")}`);
    return 78;
  }
  const dev = await resolveDevSupervisorPlan(process.env);
  // The supervisor socket, the relay server, the OpenCode client, and the
  // reducer; built once for the process, outliving every reconnect.
  const preview = await planPreview(process.env, dev, io.log);
  const bridge =
    dev === null
      ? await agentIo(plan.config, io, { browser: imageHasBrowser(existsSync) }, undefined, preview)
      : await agentIo(plan.config, io, dev.overrides, dev.connect, preview);
  const exit = await bridge.run();
  await bridge.shutdown();
  io.log(`bridge finished: ${exit.kind}`);
  // Only a shutdown the control plane asked for exits 0; `sandboxes.state_of`
  // reads the exit code to tell an ended generation from a failed one.
  return exit.kind === "shutdown" ? 0 : 1;
}

// Bundled, this file IS the image's entrypoint. Under the test runner it is an
// imported module and argv[1] is vitest, so nothing starts.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
