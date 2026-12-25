/**
 * The root supervisor (`dist/supervisor.mjs`), which `tini` starts and the only
 * process that runs as root after the entrypoint (record 02). In order, it
 * holds the preview port when the sandbox was created with one, moves
 * `ONCUE_BRIDGE_BOOTSTRAP` from its environment into
 * `/opt/oncue/bootstrap` (0400, the bridge's uid), makes its directories under
 * `/var/lib/oncue`, binds the bridge-only socket, starts the bridge with an
 * allowlisted environment, serves the socket until the bridge exits, then kills
 * the agent and any check and exits with the bridge's code.
 *
 * It never reads the credential back, holds a model or Git token, opens a
 * network socket other than the preview port (whose bytes it splices to the
 * bridge's relay unread, `preview-splice.ts`), or forwards its own
 * environment; every decision is
 * `reviewRequest`'s. The uid drop uses `setpriv --clear-groups` with numeric
 * ids, so no name lookup can fail open, because Node's `uid`/`gid` options
 * keep root's supplementary groups.
 */

import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import {
  chmodSync,
  chownSync,
  closeSync,
  fchmodSync,
  fchownSync,
  constants as fsConstants,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CheckProcess, startCheckProcess } from "./check-process";
import { holdPreviewPort, localAddresses } from "./preview-splice";
import { type ScanOutcome, scanForSecrets } from "./secret-scan";
import { nodeScanFs } from "./secret-scan-fs";
import {
  AGENT_SPAWNING_OPS,
  AGENT_UID,
  type AgentSignal,
  ALLOWED_CWD,
  APP_OUTPUT_DIR,
  ATTACHMENTS_ROOT,
  BASE_TREE_ROOT,
  BROWSER_HOME,
  BROWSER_UID,
  browserArgv,
  browserEnv,
  CHECK_OUTPUT_DIR,
  type CheckExit,
  encodeResponse,
  LineSplitter,
  MAX_CHECK_OUTPUT_BYTES,
  MAX_SECRETS,
  PREVIEW_HELD_ENV_KEY,
  PREVIEW_PORT_ENV_KEY,
  PREVIEW_RELAY_PORT,
  PREVIEW_RELAY_SOCKET,
  parseRequest,
  previewDeclaration,
  type Refusal,
  requestIdOf,
  reviewRequest,
  SCAN_SETS,
  SECRETS_DIR,
  SERVICE_SCRIPTS,
  SERVICE_START_TIMEOUT_MS,
  SERVICES_DIR,
  type ServiceName,
  SUPERVISOR_SOCKET,
  type SupervisorRequest,
  type SupervisorResponse,
  type SupervisorResult,
  secretFilePath,
  serviceEnvironment,
  TERMINAL_ENV,
  terminalArgv,
  VERIFICATION_ROOT,
} from "./supervisor-protocol";

// Mirrors `services/sandbox-controller/images.py`, whose `tests/test_images.py`
// pins the same values; a change on either side is a change on both.
export const BRIDGE_HOME = "/opt/oncue";
export const BRIDGE_BUNDLE = `${BRIDGE_HOME}/bridge.mjs`;
export const BOOTSTRAP_FILE = `${BRIDGE_HOME}/bootstrap`;
export const BRIDGE_UID = 1000;
export const BRIDGE_USER_HOME = "/home/oncue-bridge";
export const BOOTSTRAP_ENV_KEY = "ONCUE_BRIDGE_BOOTSTRAP";
export const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** What the bridge child receives. Exported so a test proves the Modal Secret key is not in it. */
export const BRIDGE_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "ONCUE_SESSION_ID",
  "ONCUE_SANDBOX_GENERATION",
  "ONCUE_CONTROL_PLANE_ORIGIN",
  "ONCUE_BOOTSTRAP_FILE",
];

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface SpawnPlan {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly uid: number;
}

export interface SocketListener {
  close(): void;
}

/** Who a file the supervisor creates belongs to. The bridge's are `BRIDGE_OWNER`. */
export interface Owner {
  readonly uid: number;
  readonly gid: number;
}

export const BRIDGE_OWNER: Owner = { uid: BRIDGE_UID, gid: BRIDGE_UID };

export type LineHandler = (line: string | null, reply: (line: string) => void) => void;

/** A reviewed `run_check`, as the io starts it: the shell wrapping is the supervisor's, not the caller's. */
export interface CheckSpawnPlan {
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly uid: number;
  readonly timeoutMs: number;
  readonly outputPath: string;
  readonly outputOwner: Owner;
}

/** A directory the supervisor makes at start: path, owner, and mode, applied in that order. */
export interface DirectoryPlan {
  readonly path: string;
  readonly owner: Owner;
  readonly mode: number;
}

const ROOT_OWNER: Owner = { uid: 0, gid: 0 };
/** A secret file's owner: root, with the agent's group, mode 0440. The agent reads it and cannot change or remove it. */
const SECRET_OWNER: Owner = { uid: 0, gid: AGENT_UID };

/**
 * The verification directories, parent first. The bridge's group may create a
 * base checkout and read a log; the agent may only traverse to a checkout it
 * was handed by name.
 */
export const VERIFICATION_DIRECTORIES: readonly DirectoryPlan[] = [
  { path: VERIFICATION_ROOT, owner: ROOT_OWNER, mode: 0o755 },
  { path: CHECK_OUTPUT_DIR, owner: { uid: 0, gid: BRIDGE_UID }, mode: 0o750 },
  { path: BASE_TREE_ROOT, owner: { uid: 0, gid: BRIDGE_UID }, mode: 0o771 },
  // The agent's group lists and reads its secrets; only root writes here, so
  // nothing the agent plants can redirect a write, and the bridge (in neither
  // group) cannot traverse it.
  { path: SECRETS_DIR, owner: SECRET_OWNER, mode: 0o750 },
  // Composer attachments: the bridge makes one directory per message here,
  // and the agent may only traverse to one it was named.
  { path: ATTACHMENTS_ROOT, owner: { uid: 0, gid: BRIDGE_UID }, mode: 0o771 },
  // Each service's data, in a directory its start script makes for that
  // service's user alone.
  { path: SERVICES_DIR, owner: ROOT_OWNER, mode: 0o755 },
  // The app's output, as a check's: the bridge reads it, the agent cannot.
  { path: APP_OUTPUT_DIR, owner: { uid: 0, gid: BRIDGE_UID }, mode: 0o750 },
];

export interface SupervisorIo {
  /** Starts `plan.argv` as `plan.uid`/`plan.uid` with exactly `plan.env`. Throws when the start itself fails. */
  spawn(plan: SpawnPlan): number;
  chownRecursive(path: string, uid: number, gid: number): void;
  /** Throws when the process is not there to signal. */
  kill(pid: number, signal: AgentSignal): void;
  /** Resolves when the process exits, and again at once for one that already has. */
  wait(pid: number): Promise<ProcessExit>;
  writeCredentialFile(path: string, value: string, owner: Owner): void;
  /**
   * Replaces `path` with a new regular file holding `value`, mode 0440. It
   * never opens what is already there: anything at the path is unlinked, and
   * the file is created with `O_EXCL | O_NOFOLLOW`, so a link planted at the
   * path is removed rather than written through. Throws when it cannot.
   */
  writeSecretFile(path: string, value: string, owner: Owner): void;
  /** Removes every entry of `dir`, leaving the directory. A directory that is not there is nothing to clear. */
  clearSecretFiles(dir: string): void;
  /** Starts a check as `plan.uid` in its own process group, output to a new file. Throws when it cannot. */
  spawnCheck(plan: CheckSpawnPlan): number;
  /** Resolves when the check has ended and its output is flushed. */
  waitCheck(pid: number): Promise<CheckExit>;
  /** Signals the check's whole process group. Throws when it is gone. */
  killCheck(pid: number, signal: AgentSignal): void;
  /**
   * Chowns what the bridge wrote under `path` to `to`, skipping anything not
   * owned by `fromUid`, every symlink's target, and any file with a second
   * hard link. Throws when `path` is not a directory `fromUid` owns.
   */
  chownBaseTree(path: string, fromUid: number, to: Owner): void;
  /**
   * Ends every process `uid` owns, in rounds, and resolves with how many were
   * still running after the last one.
   */
  endProcessesOf(uid: number): Promise<number>;
  /** `scanForSecrets` over `roots`, reading as root. */
  scanTree(roots: readonly string[], values: readonly string[]): ScanOutcome;
  /** Runs one service's fixed script as root; resolves true once it is ready, false when it failed or ran out of time. */
  startService(name: ServiceName): Promise<boolean>;
  /** Starts the app as `plan.uid` in its own process group, output to a new file. Throws when it cannot. */
  spawnApp(plan: CheckSpawnPlan): number;
  /** Resolves when the app has ended and its output is flushed. */
  waitApp(pid: number): Promise<CheckExit>;
  /** Signals the app's whole process group. Throws when it is gone. */
  killApp(pid: number, signal: AgentSignal): void;
  /** Milliseconds, for a service's start time. */
  nowMs(): number;
  /** Creates the directory if absent; throws when the path is not a real directory. */
  makeDirectory(plan: DirectoryPlan): void;
  /** `onLine` gets `null` for a line the splitter had to discard. */
  listen(path: string, owner: Owner, onLine: LineHandler): Promise<SocketListener>;
  /**
   * Binds the preview port on every address and splices each connection to
   * the relay's socket, for the life of the process. Throws when the bind
   * fails. Nothing ever releases it.
   */
  holdPreviewPort(port: number, relaySocket: string): Promise<void>;
  onShutdownSignal(listener: () => void): void;
  log(line: string): void;
}

/**
 * The bridge's environment, built from an allowlist rather than by removing
 * the credential from a copy: a copy would carry every other Modal Secret
 * the container was given, and there is no list of those to subtract.
 */
export function bridgeEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = { PATH: env.PATH ?? DEFAULT_PATH, HOME: BRIDGE_USER_HOME };
  for (const key of BRIDGE_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && !(key in result)) {
      result[key] = value;
    }
  }
  return result;
}

export function privilegedArgv(uid: number, argv: readonly string[]): string[] {
  return ["setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", ...argv];
}

export interface RunningCheck {
  readonly checkRunId: string;
  readonly pid: number;
}

export interface SupervisorState {
  readonly agentPid: number | null;
  readonly agentExited: boolean;
  /** At most one check at a time. Cleared when its `run_check` answers. */
  readonly check: RunningCheck | null;
  /**
   * The secrets written so far, in root's memory, so a check started later gets
   * them in its environment. Never logged or returned; forgotten at `clear_secrets`.
   */
  readonly secrets: Readonly<Record<string, string>>;
  /**
   * The setup-only secrets, in root's memory alone: never a file, given only to
   * a `run_check` with scope `setup`, and kept until `clear_secrets` so every
   * scan before a snapshot looks for them too.
   */
  readonly setupSecrets: Readonly<Record<string, string>>;
  /** Services started so far, whose settings join every later agent's, check's, and app's environment. */
  readonly services?: readonly ServiceName[];
  /** The repository's app while it runs; at most one. */
  readonly app?: { readonly appRunId: string; readonly pid: number } | null;
  /** The terminal host while it runs; at most one. Cleared when it exits. */
  readonly terminal?: { readonly pid: number } | null;
  /** The browser host while it runs; at most one. Cleared when it exits or is stopped. */
  readonly browser?: { readonly pid: number } | null;
  /**
   * The sandbox was created with a preview tunnel and the supervisor could not
   * hold its port, so no agent-user process may start: one could bind the
   * port and serve the public tunnel unchecked. Absent means held or none.
   */
  readonly previewUnheld?: boolean;
}

export const INITIAL_STATE: SupervisorState = {
  agentPid: null,
  agentExited: false,
  check: null,
  secrets: {},
  setupSecrets: {},
};

/** The longest an app may run, which is the sandbox's own life. */
export const APP_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface HandleStep {
  readonly state: SupervisorState;
  readonly response: Promise<SupervisorResponse>;
}

function agentLive(state: SupervisorState): state is SupervisorState & { agentPid: number } {
  return state.agentPid !== null && !state.agentExited;
}

function accepted(requestId: string, result: SupervisorResult): Promise<SupervisorResponse> {
  return Promise.resolve({ requestId, ok: true, result });
}

function refused(requestId: string, refusal: Refusal): Promise<SupervisorResponse> {
  return Promise.resolve({ requestId, ok: false, refusal });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(error: unknown): Refusal {
  return { reason: "failed", detail: describeError(error) };
}

/** What every agent-spawning verb answers while a declared preview port is not held. */
export const PREVIEW_UNHELD_DETAIL = "the preview port is not held";

/**
 * Reviewed, then performed: the only caller of `SupervisorIo`'s privileged
 * methods, and its first statement is `reviewRequest`. The state transition is
 * synchronous and only the response may be deferred, so two requests in flight
 * cannot interleave the state. `chown_workspace` always targets `ALLOWED_CWD`.
 */
export function handle(
  state: SupervisorState,
  request: SupervisorRequest,
  io: SupervisorIo,
): HandleStep {
  const review = reviewRequest(request);
  if (review.kind === "refused") {
    return {
      state,
      response: refused(request.requestId, { reason: "not_permitted", detail: review.denial }),
    };
  }
  const allowed = review.request;
  if (state.previewUnheld === true && AGENT_SPAWNING_OPS.has(allowed.op)) {
    return {
      state,
      response: refused(allowed.requestId, { reason: "failed", detail: PREVIEW_UNHELD_DETAIL }),
    };
  }
  switch (allowed.op) {
    case "chown_workspace":
      try {
        io.chownRecursive(ALLOWED_CWD, allowed.uid, allowed.uid);
        return { state, response: accepted(allowed.requestId, { op: "chown_workspace" }) };
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
    case "start_agent": {
      if (agentLive(state)) {
        return { state, response: refused(allowed.requestId, { reason: "already_running" }) };
      }
      try {
        const pid = io.spawn({
          argv: allowed.argv,
          cwd: allowed.cwd,
          // A started service's settings under the reviewed environment, which
          // holds none of their keys.
          env: { ...serviceEnvironment(state.services ?? []), ...allowed.env },
          uid: allowed.uid,
        });
        return {
          state: { ...state, agentPid: pid, agentExited: false },
          response: accepted(allowed.requestId, { op: "start_agent", pid }),
        };
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
    }
    case "signal":
      if (!agentLive(state)) {
        return { state, response: refused(allowed.requestId, { reason: "no_such_agent" }) };
      }
      try {
        io.kill(state.agentPid, allowed.signal);
        return { state, response: accepted(allowed.requestId, { op: "signal" }) };
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
    case "wait": {
      // An agent that already exited still answers: the caller may have asked
      // after the fact, and the io remembers the exit for that.
      const pid = state.agentPid;
      if (pid === null) {
        return { state, response: refused(allowed.requestId, { reason: "no_such_agent" }) };
      }
      return {
        state,
        response: io.wait(pid).then(
          (exit): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: true,
            result: { op: "wait", code: exit.code, signal: exit.signal },
          }),
          (error): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: false,
            refusal: failure(error),
          }),
        ),
      };
    }
    case "run_check": {
      if (state.check !== null) {
        return { state, response: refused(allowed.requestId, { reason: "already_running" }) };
      }
      let pid: number;
      try {
        pid = io.spawnCheck({
          command: allowed.command,
          cwd: allowed.cwd,
          // The reviewed environment wins. The two cannot overlap: every name
          // the allowlist holds is one `refuseSecretName` reserves. The setup
          // step gets the setup-only values and none of the runtime ones.
          env: {
            ...serviceEnvironment(state.services ?? []),
            ...(allowed.scope === "setup" ? state.setupSecrets : state.secrets),
            ...allowed.env,
          },
          uid: allowed.uid,
          timeoutMs: allowed.timeoutMs,
          outputPath: allowed.outputPath,
          outputOwner: BRIDGE_OWNER,
        });
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
      return {
        state: { ...state, check: { checkRunId: allowed.checkRunId, pid } },
        response: io.waitCheck(pid).then(
          (exit): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: true,
            result: { op: "run_check", ...exit },
          }),
          (error): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: false,
            refusal: failure(error),
          }),
        ),
      };
    }
    case "signal_check":
      if (state.check === null || state.check.checkRunId !== allowed.checkRunId) {
        return { state, response: refused(allowed.requestId, { reason: "no_such_check" }) };
      }
      try {
        io.killCheck(state.check.pid, allowed.signal);
        return { state, response: accepted(allowed.requestId, { op: "signal_check" }) };
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
    case "prepare_base":
      try {
        io.chownBaseTree(allowed.dir, BRIDGE_UID, { uid: allowed.uid, gid: allowed.uid });
        return { state, response: accepted(allowed.requestId, { op: "prepare_base" }) };
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
    // The same chown as a base checkout, for the same reasons: it follows no
    // link and takes nothing the bridge did not make.
    case "prepare_attachments":
      try {
        io.chownBaseTree(allowed.dir, BRIDGE_UID, { uid: allowed.uid, gid: allowed.uid });
        return { state, response: accepted(allowed.requestId, { op: "prepare_attachments" }) };
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
    case "write_secret": {
      if (allowed.scope === "setup") {
        const known = allowed.name in state.setupSecrets;
        if (!known && Object.keys(state.setupSecrets).length >= MAX_SECRETS) {
          return {
            state,
            response: refused(allowed.requestId, {
              reason: "not_permitted",
              detail: "too_many_secrets",
            }),
          };
        }
        // No file: a setup secret exists only in this memory and in the setup
        // step's environment.
        return {
          state: {
            ...state,
            setupSecrets: { ...state.setupSecrets, [allowed.name]: allowed.value },
          },
          response: accepted(allowed.requestId, { op: "write_secret" }),
        };
      }
      const known = allowed.name in state.secrets;
      if (!known && Object.keys(state.secrets).length >= MAX_SECRETS) {
        return {
          state,
          response: refused(allowed.requestId, {
            reason: "not_permitted",
            detail: "too_many_secrets",
          }),
        };
      }
      try {
        io.writeSecretFile(secretFilePath(allowed.name), allowed.value, SECRET_OWNER);
      } catch (error) {
        // An operating-system error names a path, never the value.
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
      return {
        state: { ...state, secrets: { ...state.secrets, [allowed.name]: allowed.value } },
        response: accepted(allowed.requestId, { op: "write_secret" }),
      };
    }
    case "clear_secrets":
      try {
        io.clearSecretFiles(SECRETS_DIR);
      } catch (error) {
        return {
          state: { ...state, secrets: {}, setupSecrets: {} },
          response: refused(allowed.requestId, failure(error)),
        };
      }
      return {
        state: { ...state, secrets: {}, setupSecrets: {} },
        response: accepted(allowed.requestId, { op: "clear_secrets" }),
      };
    case "quiesce_agent":
      // Only while nothing OnCue started for the agent runs: this is for the
      // moments after setup and before a snapshot, never a way to stop a
      // harness or a check without its own verb.
      if (agentLive(state) || state.check !== null) {
        return { state, response: refused(allowed.requestId, { reason: "already_running" }) };
      }
      // The app and the terminal are agent processes too, so they end with the
      // rest, and the browser goes too: nothing it holds belongs in a snapshot.
      return {
        state: { ...state, app: null, terminal: null, browser: null },
        response: Promise.all([io.endProcessesOf(AGENT_UID), io.endProcessesOf(BROWSER_UID)]).then(
          ([agent, browser]): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: true,
            result: { op: "quiesce_agent", remaining: agent + browser },
          }),
          (error): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: false,
            refusal: failure(error),
          }),
        ),
      };
    case "start_service": {
      const began = io.nowMs();
      const started = state.services ?? [];
      // A second start of a running service answers at once; its settings are already given.
      if (started.includes(allowed.name)) {
        return {
          state,
          response: accepted(allowed.requestId, {
            op: "start_service",
            ready: true,
            durationMs: 0,
          }),
        };
      }
      return {
        // Recorded now, so a check started while it comes up already names it.
        state: { ...state, services: [...started, allowed.name] },
        response: io.startService(allowed.name).then(
          (ready): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: true,
            result: { op: "start_service", ready, durationMs: Math.max(0, io.nowMs() - began) },
          }),
          (error): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: false,
            refusal: failure(error),
          }),
        ),
      };
    }
    case "start_terminal": {
      // Only beside a live agent: never during setup, whose secrets sit in an
      // agent process's environment, and never after the agent's time ended.
      if (!agentLive(state)) {
        return { state, response: refused(allowed.requestId, { reason: "no_such_agent" }) };
      }
      if (state.terminal !== undefined && state.terminal !== null) {
        return { state, response: refused(allowed.requestId, { reason: "already_running" }) };
      }
      let pid: number;
      try {
        pid = io.spawn({
          argv: terminalArgv(allowed),
          cwd: ALLOWED_CWD,
          env: { ...serviceEnvironment(state.services ?? []), ...TERMINAL_ENV },
          uid: AGENT_UID,
        });
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
      return {
        state: { ...state, terminal: { pid } },
        response: accepted(allowed.requestId, { op: "start_terminal", pid }),
      };
    }
    case "start_browser": {
      // As the terminal: only while the agent that asked for it lives.
      if (!agentLive(state)) {
        return { state, response: refused(allowed.requestId, { reason: "no_such_agent" }) };
      }
      if (state.browser !== undefined && state.browser !== null) {
        return { state, response: refused(allowed.requestId, { reason: "already_running" }) };
      }
      let pid: number;
      try {
        pid = io.spawn({
          argv: browserArgv(),
          cwd: BROWSER_HOME,
          env: browserEnv(allowed),
          uid: BROWSER_UID,
        });
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
      return {
        state: { ...state, browser: { pid } },
        response: accepted(allowed.requestId, { op: "start_browser", pid }),
      };
    }
    case "stop_browser":
      // Every process of the user, not only the host: Chromium's children
      // leave its process group, and the user owns nothing else.
      return {
        state: { ...state, browser: null },
        response: io.endProcessesOf(BROWSER_UID).then(
          (remaining): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: true,
            result: { op: "stop_browser", remaining },
          }),
          (error): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: false,
            refusal: failure(error),
          }),
        ),
      };
    case "start_app": {
      if (state.app !== undefined && state.app !== null) {
        return { state, response: refused(allowed.requestId, { reason: "already_running" }) };
      }
      let pid: number;
      try {
        pid = io.spawnApp({
          command: allowed.command,
          cwd: ALLOWED_CWD,
          env: {
            ...serviceEnvironment(state.services ?? []),
            ...state.secrets,
            ...allowed.env,
          },
          uid: AGENT_UID,
          timeoutMs: APP_TIMEOUT_MS,
          outputPath: appOutputPath(allowed.appRunId),
          outputOwner: BRIDGE_OWNER,
        });
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
      return {
        state: { ...state, app: { appRunId: allowed.appRunId, pid } },
        response: accepted(allowed.requestId, { op: "start_app", pid }),
      };
    }
    case "stop_app":
      if (
        state.app === undefined ||
        state.app === null ||
        state.app.appRunId !== allowed.appRunId
      ) {
        return { state, response: refused(allowed.requestId, { reason: "no_such_agent" }) };
      }
      try {
        io.killApp(state.app.pid, allowed.signal);
        return { state, response: accepted(allowed.requestId, { op: "stop_app" }) };
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
    case "wait_app": {
      if (
        state.app === undefined ||
        state.app === null ||
        state.app.appRunId !== allowed.appRunId
      ) {
        return { state, response: refused(allowed.requestId, { reason: "no_such_agent" }) };
      }
      return {
        state,
        response: io.waitApp(state.app.pid).then(
          (exit): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: true,
            result: { op: "wait_app", code: exit.exitCode, signal: exit.signal },
          }),
          (error): SupervisorResponse => ({
            requestId: allowed.requestId,
            ok: false,
            refusal: failure(error),
          }),
        ),
      };
    }
    case "scan_for_secrets": {
      const values = [...Object.values(state.secrets), ...Object.values(state.setupSecrets)];
      try {
        const outcome = io.scanTree(SCAN_SETS[allowed.set], values);
        return {
          state,
          response: accepted(allowed.requestId, { op: "scan_for_secrets", outcome }),
        };
      } catch (error) {
        return { state, response: refused(allowed.requestId, failure(error)) };
      }
    }
  }
}

/** The app's output file, root's and readable by the bridge's group, like a check's. */
export function appOutputPath(appRunId: string): string {
  return `${APP_OUTPUT_DIR}/${appRunId}.log`;
}

/** Forgets an app that ended, so the next `start_app` may run. */
export function noteAppEnded(state: SupervisorState, appRunId: string): SupervisorState {
  return state.app?.appRunId === appRunId ? { ...state, app: null } : state;
}

/** Forgets a terminal host that exited, so the next `start_terminal` may run. */
export function noteTerminalExit(state: SupervisorState, pid: number): SupervisorState {
  return state.terminal?.pid === pid ? { ...state, terminal: null } : state;
}

/** Forgets a browser host that exited, so the next `start_browser` may run. */
export function noteBrowserExit(state: SupervisorState, pid: number): SupervisorState {
  return state.browser?.pid === pid ? { ...state, browser: null } : state;
}

export function noteAgentExit(state: SupervisorState, pid: number): SupervisorState {
  return state.agentPid === pid ? { ...state, agentExited: true } : state;
}

export function noteCheckEnded(state: SupervisorState, checkRunId: string): SupervisorState {
  return state.check?.checkRunId === checkRunId ? { ...state, check: null } : state;
}

export function malformedResponse(line: string | null): SupervisorResponse {
  return {
    requestId: line === null ? "" : requestIdOf(line),
    ok: false,
    refusal: { reason: "malformed" },
  };
}

export interface Supervisor {
  readonly handleLine: LineHandler;
  /** Sends `signal` to the agent if one is live; a no-op otherwise. Returns its pid when it sent. */
  killAgent(signal: AgentSignal): number | null;
  /** Sends `signal` to a running check's group if there is one. Returns its pid when it sent. */
  killCheck(signal: AgentSignal): number | null;
  /** Sends `signal` to the terminal host if one runs. Returns its pid when it sent. */
  killTerminal(signal: AgentSignal): number | null;
  snapshot(): SupervisorState;
}

/** One state, one writer: every line and every exit goes through here. */
export function createSupervisor(
  io: SupervisorIo,
  options: { readonly previewUnheld?: boolean } = {},
): Supervisor {
  let state: SupervisorState =
    options.previewUnheld === true ? { ...INITIAL_STATE, previewUnheld: true } : INITIAL_STATE;
  return {
    handleLine(line, reply) {
      const request = line === null ? null : parseRequest(line);
      if (request === null) {
        reply(encodeResponse(malformedResponse(line)));
        return;
      }
      const previous = state;
      const step = handle(state, request, io);
      state = step.state;
      const pid = state.agentPid;
      if (pid !== null && pid !== previous.agentPid) {
        void io.wait(pid).then(
          () => {
            state = noteAgentExit(state, pid);
          },
          () => {
            state = noteAgentExit(state, pid);
          },
        );
      }
      const app = state.app;
      if (app !== undefined && app !== null && app !== previous.app) {
        const forget = (): void => {
          state = noteAppEnded(state, app.appRunId);
        };
        void io.waitApp(app.pid).then(forget, forget);
      }
      const terminal = state.terminal;
      if (terminal !== undefined && terminal !== null && terminal !== previous.terminal) {
        const forget = (): void => {
          state = noteTerminalExit(state, terminal.pid);
        };
        void io.wait(terminal.pid).then(forget, forget);
      }
      const browser = state.browser;
      if (browser !== undefined && browser !== null && browser !== previous.browser) {
        const forget = (): void => {
          state = noteBrowserExit(state, browser.pid);
        };
        void io.wait(browser.pid).then(forget, forget);
      }
      void step.response.then((response) => {
        const started = step.state.check;
        if (started !== null && started !== previous.check) {
          state = noteCheckEnded(state, started.checkRunId);
        }
        reply(encodeResponse(response));
      });
    },
    killAgent(signal) {
      if (!agentLive(state)) {
        return null;
      }
      try {
        io.kill(state.agentPid, signal);
      } catch {
        return null;
      }
      return state.agentPid;
    },
    killCheck(signal) {
      if (state.check === null) {
        return null;
      }
      try {
        io.killCheck(state.check.pid, signal);
      } catch {
        return null;
      }
      return state.check.pid;
    },
    killTerminal(signal) {
      const terminal = state.terminal;
      if (terminal === undefined || terminal === null) {
        return null;
      }
      try {
        io.kill(terminal.pid, signal);
      } catch {
        return null;
      }
      return terminal.pid;
    },
    snapshot() {
      return state;
    },
  };
}

function describeExit(exit: ProcessExit): string {
  return exit.signal === null ? `with code ${exit.code}` : `on ${exit.signal}`;
}

/**
 * The whole life of the process. The credential is deleted from `env` before
 * anything is spawned, and `bridgeEnvironment` is computed after the delete,
 * so no ordering mistake here can hand the value on.
 */
export async function runSupervisor(
  env: Record<string, string | undefined>,
  io: SupervisorIo,
): Promise<number> {
  // First, before any file, socket, or process: once the bridge runs it can
  // ask for agent-user processes, and setup runs one before the harness.
  const preview = previewDeclaration(env[PREVIEW_PORT_ENV_KEY]);
  let previewHeld = false;
  if (preview === "valid") {
    try {
      await io.holdPreviewPort(PREVIEW_RELAY_PORT, PREVIEW_RELAY_SOCKET);
      previewHeld = true;
      io.log(`supervisor holds the preview port ${PREVIEW_RELAY_PORT}`);
    } catch (error) {
      io.log(`supervisor could not hold the preview port: ${describeError(error)}`);
    }
  } else if (preview === "invalid") {
    io.log("supervisor was given a preview port it does not hold; no agent process will start");
  }

  const credential = env[BOOTSTRAP_ENV_KEY] ?? "";
  io.writeCredentialFile(BOOTSTRAP_FILE, credential, BRIDGE_OWNER);
  delete env[BOOTSTRAP_ENV_KEY];
  if (credential.length === 0) {
    io.log("supervisor found no bootstrap credential in the environment");
  }
  // Set here, never copied from the container's environment, so the bridge
  // names the preview only when root really holds the port.
  const bridgeEnv = previewHeld
    ? { ...bridgeEnvironment(env), [PREVIEW_HELD_ENV_KEY]: "1" }
    : bridgeEnvironment(env);

  for (const directory of VERIFICATION_DIRECTORIES) {
    try {
      io.makeDirectory(directory);
    } catch (error) {
      // Verification cannot run without it, and a run then ends with its
      // checks recorded as unable to run; the session itself still starts.
      io.log(`supervisor could not prepare ${directory.path}: ${describeError(error)}`);
      break;
    }
  }

  const supervisor = createSupervisor(io, { previewUnheld: preview !== "none" && !previewHeld });
  const listener = await io.listen(SUPERVISOR_SOCKET, BRIDGE_OWNER, supervisor.handleLine);
  io.log(`supervisor listening on ${SUPERVISOR_SOCKET}`);

  let bridgePid: number;
  try {
    bridgePid = io.spawn({
      argv: ["node", BRIDGE_BUNDLE],
      cwd: BRIDGE_HOME,
      env: bridgeEnv,
      uid: BRIDGE_UID,
    });
  } catch (error) {
    io.log(`supervisor could not start the bridge: ${describeError(error)}`);
    listener.close();
    return 1;
  }
  io.onShutdownSignal(() => {
    try {
      io.kill(bridgePid, "SIGTERM");
    } catch {
      // Already gone; the wait below is about to resolve.
    }
  });

  const exit = await io.wait(bridgePid);
  io.log(`supervisor: bridge exited ${describeExit(exit)}`);
  const agentPid = supervisor.killAgent("SIGKILL");
  supervisor.killCheck("SIGKILL");
  // The host's end of the pseudo-terminal closes with it, which hangs up the shell.
  supervisor.killTerminal("SIGKILL");
  if (agentPid !== null) {
    await io.wait(agentPid);
  }
  // The browser has no one to answer once the bridge is gone, and its profile
  // goes with it.
  await io.endProcessesOf(BROWSER_UID);
  if (preview !== "none") {
    // The port stays held until this process exits; no agent process may
    // outlive the hold and race for it in the moment before the container ends.
    await io.endProcessesOf(AGENT_UID);
  }
  // The secrets never outlive the bridge: a graceful shutdown already cleared
  // them, a crash or a signal did not.
  try {
    io.clearSecretFiles(SECRETS_DIR);
  } catch (error) {
    io.log(
      `supervisor: could not clear the secrets: ${error instanceof Error ? error.message : "unknown"}`,
    );
  }
  listener.close();
  return exit.code ?? 1;
}

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

function chownTree(path: string, uid: number, gid: number): void {
  // `lchown` and no symlink following: the tree was cloned from a repository
  // the agent chose, and a link in it may point outside `/workspace`.
  lchownSync(path, uid, gid);
  if (lstatSync(path).isDirectory()) {
    for (const entry of readdirSync(path)) {
      chownTree(join(path, entry), uid, gid);
    }
  }
}

/** Chowns only what `fromUid` made, so a link or hard link planted in the tree cannot redirect it. */
function chownOwnedTree(path: string, fromUid: number, to: Owner): void {
  const stat = lstatSync(path);
  if (stat.uid !== fromUid) {
    return;
  }
  if (!stat.isDirectory() && stat.nlink > 1) {
    return;
  }
  lchownSync(path, to.uid, to.gid);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) {
      chownOwnedTree(join(path, entry), fromUid, to);
    }
  }
}

/** Rounds of `kill -1` before the supervisor reports what is left, and the pause after each. */
export const QUIESCE_ROUNDS = 3;
export const QUIESCE_SETTLE_MS = 200;

/** Processes whose real uid is `uid`, read from `/proc`; one that exits mid-read is not counted. */
export function processesOf(uid: number, procRoot = "/proc"): number {
  let count = 0;
  for (const entry of readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    let status: string;
    try {
      status = readFileSync(join(procRoot, entry, "status"), "utf8");
    } catch {
      continue;
    }
    const line = status.split("\n").find((candidate) => candidate.startsWith("Uid:"));
    if (line?.split(/\s+/)[1] === String(uid)) {
      count += 1;
    }
  }
  return count;
}

export function nodeSupervisorIo(spawnProcess: SpawnProcess = nodeSpawn): SupervisorIo {
  const exits = new Map<number, Promise<ProcessExit>>();
  const children = new Map<number, ChildProcess>();
  const checks = new Map<number, CheckProcess>();
  const apps = new Map<number, CheckProcess>();
  return {
    spawn(plan) {
      const [command, ...args] = privilegedArgv(plan.uid, plan.argv);
      const child = spawnProcess(command as string, args, {
        cwd: plan.cwd,
        env: { ...plan.env },
        stdio: "inherit",
      });
      const pid = child.pid;
      if (pid === undefined) {
        child.once("error", () => {});
        throw new Error(`could not start ${plan.argv[0]}`);
      }
      children.set(pid, child);
      exits.set(
        pid,
        new Promise<ProcessExit>((resolve) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
          child.once("error", () => resolve({ code: null, signal: null }));
        }),
      );
      return pid;
    },
    chownRecursive(path, uid, gid) {
      chownTree(path, uid, gid);
    },
    kill(pid, signal) {
      const child = children.get(pid);
      if (child === undefined || !child.kill(signal)) {
        throw new Error(`no process ${pid} to signal`);
      }
    },
    wait(pid) {
      return exits.get(pid) ?? Promise.reject(new Error(`no process ${pid} to wait for`));
    },
    writeCredentialFile(path, value, owner) {
      writeFileSync(path, value, { mode: 0o400 });
      chownSync(path, owner.uid, owner.gid);
      chmodSync(path, 0o400);
    },
    writeSecretFile(path, value, owner) {
      // Whatever is at the path goes first, unopened: `rm` unlinks a symlink
      // rather than following it, and the create below refuses anything that
      // appears in between. Only root can write the real directory at all.
      rmSync(path, { force: true });
      const fd = openSync(
        path,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        0o440,
      );
      try {
        fchownSync(fd, owner.uid, owner.gid);
        fchmodSync(fd, 0o440);
        writeSync(fd, value);
      } finally {
        closeSync(fd);
      }
    },
    clearSecretFiles(dir) {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        rmSync(join(dir, entry), { force: true, recursive: true });
      }
    },
    spawnCheck(plan) {
      const [command, ...args] = privilegedArgv(plan.uid, ["/bin/sh", "-c", plan.command]);
      const check = startCheckProcess(spawnProcess, {
        command: command as string,
        args,
        cwd: plan.cwd,
        env: plan.env,
        timeoutMs: plan.timeoutMs,
        outputPath: plan.outputPath,
        outputOwner: plan.outputOwner,
        maxOutputBytes: MAX_CHECK_OUTPUT_BYTES,
      });
      checks.set(check.pid, check);
      void check.exit.then(() => checks.delete(check.pid));
      return check.pid;
    },
    waitCheck(pid) {
      return checks.get(pid)?.exit ?? Promise.reject(new Error(`no check ${pid} to wait for`));
    },
    killCheck(pid, signal) {
      const check = checks.get(pid);
      if (check === undefined) {
        throw new Error(`no check ${pid} to signal`);
      }
      check.kill(signal);
    },
    async endProcessesOf(uid) {
      for (let round = 0; round < QUIESCE_ROUNDS; round += 1) {
        if (processesOf(uid) === 0) {
          return 0;
        }
        // `kill -1` as the user signals every process that user may signal,
        // which is its own and nobody else's; the `kill` itself is spared.
        const [command, ...args] = privilegedArgv(uid, ["kill", "-KILL", "-1"]);
        await new Promise<void>((resolve) => {
          const child = spawnProcess(command as string, args, { stdio: "ignore", env: {} });
          child.once("exit", () => resolve());
          child.once("error", () => resolve());
        });
        await new Promise((resolve) => setTimeout(resolve, QUIESCE_SETTLE_MS));
      }
      return processesOf(uid);
    },
    scanTree(roots, values) {
      return scanForSecrets(nodeScanFs(), roots, values);
    },
    startService(name) {
      return new Promise<boolean>((resolve) => {
        const child = spawnProcess("/bin/sh", ["-c", SERVICE_SCRIPTS[name]], {
          stdio: "inherit",
          env: { PATH: DEFAULT_PATH },
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve(false);
        }, SERVICE_START_TIMEOUT_MS);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code === 0);
        });
        child.once("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
    },
    spawnApp(plan) {
      const [command, ...args] = privilegedArgv(plan.uid, ["/bin/sh", "-c", plan.command]);
      const app = startCheckProcess(spawnProcess, {
        command: command as string,
        args,
        cwd: plan.cwd,
        env: plan.env,
        timeoutMs: plan.timeoutMs,
        outputPath: plan.outputPath,
        outputOwner: plan.outputOwner,
        maxOutputBytes: MAX_CHECK_OUTPUT_BYTES,
      });
      apps.set(app.pid, app);
      void app.exit.then(() => apps.delete(app.pid));
      return app.pid;
    },
    waitApp(pid) {
      return apps.get(pid)?.exit ?? Promise.reject(new Error(`no app ${pid} to wait for`));
    },
    killApp(pid, signal) {
      const app = apps.get(pid);
      if (app === undefined) {
        throw new Error(`no app ${pid} to signal`);
      }
      app.kill(signal);
    },
    nowMs() {
      return Date.now();
    },
    chownBaseTree(path, fromUid, to) {
      const top = lstatSync(path);
      if (!top.isDirectory() || top.uid !== fromUid) {
        throw new Error("the base tree is not a directory the bridge made");
      }
      chownOwnedTree(path, fromUid, to);
    },
    makeDirectory(plan) {
      try {
        mkdirSync(plan.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
      if (!lstatSync(plan.path).isDirectory()) {
        throw new Error(`${plan.path} is not a directory`);
      }
      chownSync(plan.path, plan.owner.uid, plan.owner.gid);
      chmodSync(plan.path, plan.mode);
    },
    listen(path, owner, onLine) {
      return new Promise<SocketListener>((resolve, reject) => {
        const open = new Set<Socket>();
        const server = createServer((socket) => {
          open.add(socket);
          socket.setEncoding("utf8");
          const splitter = new LineSplitter();
          const reply = (line: string): void => {
            if (!socket.destroyed) {
              socket.write(line);
            }
          };
          socket.on("data", (chunk: string) => {
            for (const line of splitter.push(chunk)) {
              onLine(line, reply);
            }
          });
          socket.on("error", () => {});
          socket.once("close", () => open.delete(socket));
        });
        server.once("error", reject);
        server.listen(path, () => {
          try {
            chownSync(path, owner.uid, owner.gid);
            chmodSync(path, 0o600);
          } catch (error) {
            server.close();
            reject(error);
            return;
          }
          resolve({
            close() {
              for (const socket of open) {
                socket.destroy();
              }
              server.close();
            },
          });
        });
      });
    },
    async holdPreviewPort(port, relaySocket) {
      // IPv4 on every address is required; IPv6 is held too where the sandbox
      // has it. Each specific address is held as well, because Modal's runtime
      // lets a socket bind one beside a wildcard that Linux would refuse.
      const held = await holdPreviewPort({
        port,
        required: "0.0.0.0",
        optional: ["::"],
        specific: localAddresses(networkInterfaces()),
        relaySocket,
      });
      process.stdout.write(
        `supervisor listens for the preview on ${held.addresses.join(", ")}; covered by a wildcard: ${held.covered.join(", ") || "none"}\n`,
      );
    },
    onShutdownSignal(listener) {
      process.once("SIGTERM", listener);
    },
    log(line) {
      process.stdout.write(`${line}\n`);
    },
  };
}

export async function main(): Promise<number> {
  // Children inherit this. The bootstrap file and the socket get explicit
  // modes, and 022 is what lets the bridge read a tree the agent wrote.
  process.umask(0o022);
  return runSupervisor(process.env, nodeSupervisorIo());
}

// Bundled, this file IS what `tini` runs. Under the test runner it is an
// imported module and argv[1] is vitest, so nothing starts.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
