/**
 * The privilege boundary between the bridge (uid 1000) and the root supervisor,
 * as a pure function (record 02). `reviewRequest` maps a parsed request to
 * `allowed | refused` with no I/O, and the supervisor performs nothing it did
 * not first review. There is no general `exec` verb and no file verb. The agent
 * verbs let the caller choose only that the one allowed program runs, not what
 * runs; the check verbs run a caller-chosen command, but only as the agent user
 * with the agent's environment, which the agent can already do, and they put
 * the output where the agent cannot reach it afterwards. `start_terminal` is
 * the one interactive verb: it starts exactly the terminal host, which runs a
 * login shell as the agent on a pseudo-terminal for the session's owner, and
 * the caller chooses no string in it at all (record 02, "The terminal").
 *
 * Both bundles import this file, so it touches no Node API.
 */

import {
  HARNESS_DEFINITIONS,
  HARNESS_ENV_KEY,
  HARNESS_IDS,
  type HarnessDefinition,
} from "@oncue/protocol/harnesses";
import { refuseSecretName, refuseSecretValue, MAX_SECRETS as SECRETS_CAP } from "./secret-names";
import type { ScanOutcome } from "./secret-scan";

/**
 * Which values a secret is. `runtime` (the default, and every request from
 * before scopes) is written as a file and added to every later check's
 * environment. `setup` is held in root's memory alone and given only to the
 * setup step, never to the harness or a check (record 08).
 */
export type SecretScope = "runtime" | "setup";

export type AgentSignal = "SIGTERM" | "SIGKILL";

export type SupervisorRequest =
  /** Hand /workspace to the agent uid after the bridge has finished cloning into it. */
  | { readonly op: "chown_workspace"; readonly requestId: string; readonly uid: number }
  | {
      readonly op: "start_agent";
      readonly requestId: string;
      /** Which `RUNTIME_SPAWN_RULES` row the request is reviewed against; absent means OpenCode. */
      readonly runtime?: string;
      readonly argv: readonly string[];
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      readonly uid: number;
    }
  /** `signal` is any string on the wire; `reviewRequest` is where it narrows. */
  | { readonly op: "signal"; readonly requestId: string; readonly signal: string }
  /** Resolves when the agent exits. */
  | { readonly op: "wait"; readonly requestId: string }
  /**
   * `/bin/sh -c <command>` as the agent uid in its own process group. Resolves
   * when the check ends, or when the supervisor killed it at `timeoutMs`.
   * Output goes to `outputPath`, which the supervisor creates.
   */
  | {
      readonly op: "run_check";
      readonly requestId: string;
      readonly checkRunId: string;
      readonly command: string;
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
      readonly uid: number;
      readonly timeoutMs: number;
      readonly outputPath: string;
      /**
       * `setup` runs the repository's setup step: its environment carries the
       * setup-scoped secrets and none of the runtime ones. Absent means a check.
       */
      readonly scope?: SecretScope;
    }
  | {
      readonly op: "signal_check";
      readonly requestId: string;
      readonly checkRunId: string;
      readonly signal: string;
    }
  /** Hand a base checkout the bridge wrote under `BASE_TREE_ROOT` to the agent uid. */
  | {
      readonly op: "prepare_base";
      readonly requestId: string;
      readonly dir: string;
      readonly uid: number;
    }
  /**
   * One development secret for the agent (record 08), written to
   * `secretFilePath(name)` in a directory only root can write, readable by the
   * agent's group alone, and added to the environment of later checks. The
   * path is never a field, and the value appears in no response or log.
   */
  | {
      readonly op: "write_secret";
      readonly requestId: string;
      readonly name: string;
      readonly value: string;
      /** Absent means `runtime`. A setup secret is never written to a file. */
      readonly scope?: SecretScope;
    }
  /** Remove every secret file and forget every value: the runtime is shutting down. */
  | { readonly op: "clear_secrets"; readonly requestId: string }
  /**
   * End every process the agent user owns, and say how many were still there
   * after the last round. Run after setup and before a snapshot, when no
   * harness runs, so nothing setup started outlives it into the agent's time.
   * The agent can already end its own processes; this adds only certainty.
   */
  | { readonly op: "quiesce_agent"; readonly requestId: string }
  /**
   * Look for every secret value the supervisor holds, setup and runtime, in a
   * fixed set of directories named by `set`, never a path the caller chose.
   */
  | { readonly op: "scan_for_secrets"; readonly requestId: string; readonly set: ScanSet }
  /**
   * Start one service the project file asked for, from the fixed table
   * `SERVICE_SCRIPTS`, as that service's own user, bound to loopback; answers
   * once it is ready or has failed. Once started, its connection settings are
   * added to the environment of every later agent, check, and app.
   */
  | { readonly op: "start_service"; readonly requestId: string; readonly name: ServiceName }
  /**
   * Start the repository's app: `/bin/sh -c <command>` as the agent user in
   * `/workspace`, in its own process group, with the checks' environment, the
   * runtime secrets, and the services' settings. Output goes to a new file in
   * `APP_OUTPUT_DIR`. One app at a time. Answers once it is spawned.
   */
  | {
      readonly op: "start_app";
      readonly requestId: string;
      readonly appRunId: string;
      readonly command: string;
      readonly env: Readonly<Record<string, string>>;
    }
  | {
      readonly op: "stop_app";
      readonly requestId: string;
      readonly appRunId: string;
      readonly signal: string;
    }
  /** Resolves when the app has exited. */
  | { readonly op: "wait_app"; readonly requestId: string; readonly appRunId: string }
  /**
   * Hands a message's attachment directory, written by the bridge under
   * `ATTACHMENTS_ROOT`, to the agent uid with `prepare_base`'s chown. The files
   * keep the bridge's modes (0600 in a 0700 directory), so afterwards only the
   * agent can read them.
   */
  | {
      readonly op: "prepare_attachments";
      readonly requestId: string;
      readonly dir: string;
      readonly uid: number;
    }
  /**
   * Starts the terminal host as the agent user: a login shell on a
   * pseudo-terminal, served on one loopback port to the bridge. The program,
   * its environment, user, and directory are fixed; the caller chooses only
   * the port and the first size. One at a time, and only beside a live agent.
   */
  | {
      readonly op: "start_terminal";
      readonly requestId: string;
      readonly port: number;
      readonly rows: number;
      readonly cols: number;
    }
  /**
   * Starts the browser host as `oncue-browser`, a user that is neither the
   * bridge nor the agent, so a page that breaks Chromium gets neither's
   * secrets. The program, environment, user and directory are fixed; the
   * caller chooses only the loopback port to dial and the key to prove itself
   * with. One at a time, and only beside a live agent.
   */
  | {
      readonly op: "start_browser";
      readonly requestId: string;
      readonly port: number;
      readonly key: string;
    }
  /** Ends every process the browser user owns. Answers even when none is running. */
  | { readonly op: "stop_browser"; readonly requestId: string };

/** A request `reviewRequest` allowed: the same shape with the signal narrowed. */
export type AllowedRequest =
  | Exclude<SupervisorRequest, { op: "signal" | "signal_check" | "stop_app" }>
  | {
      readonly op: "stop_app";
      readonly requestId: string;
      readonly appRunId: string;
      readonly signal: AgentSignal;
    }
  | { readonly op: "signal"; readonly requestId: string; readonly signal: AgentSignal }
  | {
      readonly op: "signal_check";
      readonly requestId: string;
      readonly checkRunId: string;
      readonly signal: AgentSignal;
    };

/** How a check ended, as the supervisor measured it. */
export interface CheckExit {
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** The supervisor killed the group at `timeoutMs`. */
  readonly timedOut: boolean;
  readonly durationMs: number;
  /** What was written to the output file, never more than `MAX_CHECK_OUTPUT_BYTES`. */
  readonly outputBytes: number;
  /** The check wrote more than `MAX_CHECK_OUTPUT_BYTES`; the rest was dropped. */
  readonly truncated: boolean;
}

export type SupervisorResult =
  | { readonly op: "chown_workspace" }
  | { readonly op: "start_agent"; readonly pid: number }
  | { readonly op: "signal" }
  | {
      readonly op: "wait";
      readonly code: number | null;
      readonly signal: string | null;
    }
  | ({ readonly op: "run_check" } & CheckExit)
  | { readonly op: "signal_check" }
  | { readonly op: "prepare_base" }
  | { readonly op: "write_secret" }
  | { readonly op: "clear_secrets" }
  | { readonly op: "prepare_attachments" }
  /** Agent processes still running after the last round; 0 is the expected answer. */
  | { readonly op: "quiesce_agent"; readonly remaining: number }
  | { readonly op: "scan_for_secrets"; readonly outcome: ScanOutcome }
  | { readonly op: "start_service"; readonly ready: boolean; readonly durationMs: number }
  | { readonly op: "start_app"; readonly pid: number }
  | { readonly op: "stop_app" }
  | { readonly op: "wait_app"; readonly code: number | null; readonly signal: string | null }
  | { readonly op: "start_terminal"; readonly pid: number }
  | { readonly op: "start_browser"; readonly pid: number }
  /** Browser processes still running after the last round; 0 is the expected answer. */
  | { readonly op: "stop_browser"; readonly remaining: number };

export type PermissionDenial =
  | "binary_not_allowed"
  | "runtime_not_allowed"
  | "uid_not_allowed"
  | "cwd_not_allowed"
  | "env_key_not_allowed"
  | "env_value_too_long"
  | "env_value_not_allowed"
  | "signal_not_allowed"
  | "check_id_not_allowed"
  | "command_too_long"
  | "timeout_not_allowed"
  | "output_path_not_allowed"
  | "base_dir_not_allowed"
  | "secret_name_not_allowed"
  | "secret_value_not_allowed"
  | "too_many_secrets"
  | "attachment_dir_not_allowed"
  | "scan_set_not_allowed"
  | "service_not_allowed"
  | "app_id_not_allowed"
  | "terminal_port_not_allowed"
  | "terminal_size_not_allowed"
  | "browser_port_not_allowed"
  | "browser_key_not_allowed";

export type Refusal =
  /** Did not parse, or named an op this supervisor does not have. */
  | { readonly reason: "malformed" }
  /** Parsed and `reviewRequest` said no. `detail` never echoes a value. */
  | { readonly reason: "not_permitted"; readonly detail: PermissionDenial }
  /** Permitted and the operating system refused. */
  | { readonly reason: "failed"; readonly detail: string }
  /**
   * A second `start_agent`, `run_check`, `start_terminal`, or `start_browser`
   * while one is running, a signal or wait with no agent, a `start_terminal`
   * or `start_browser` with no live agent, or a `signal_check` naming no
   * running check.
   */
  | { readonly reason: "no_such_agent" | "already_running" | "no_such_check" };

export type SupervisorResponse =
  | { readonly requestId: string; readonly ok: true; readonly result: SupervisorResult }
  | { readonly requestId: string; readonly ok: false; readonly refusal: Refusal };

// These constants ARE the privilege boundary. The harness rows are built from
// `@oncue/protocol/harnesses`, which this bundle compiles in, so the boundary
// is still fixed when the root supervisor's bundle is built.

/** OpenCode's binary: the one program the supervisor starts directly. Not a prefix, not a directory. */
export const ALLOWED_BINARY = HARNESS_DEFINITIONS.opencode.spawn.binary;

/**
 * The image's Node (`NODE_INSTALL_COMMANDS` in `images.py`), which runs the
 * runtime host for a harness that talks over stdio.
 */
export const NODE_BINARY = "/usr/local/bin/node";

/**
 * The runtime host (`runtime-host.ts`): root-owned, readable by the agent user,
 * writable by nothing else. It serves a stdio harness's stdin and stdout on one
 * loopback port and holds no credential.
 */
export const RUNTIME_HOST_PATH = "/usr/local/lib/oncue/runtime-host.mjs";

/** Codex's binary in the image (`CODEX_BIN_PATH` in `images.py`). */
export const CODEX_BINARY = HARNESS_DEFINITIONS.codex.spawn.binary;

/** Pi's command in the image (`PI_BIN_PATH` in `images.py`): a Node script the runtime host starts. */
export const PI_BINARY = HARNESS_DEFINITIONS.pi.spawn.binary;

/**
 * OnCue's Pi extension, beside the runtime host: root-owned and read-only, so
 * neither the agent nor the bridge can change what Pi loads into itself.
 */
export const PI_EXTENSION_PATH = "/usr/local/lib/oncue/pi-extension.mjs";

/** Claude Code's binary in the image (`CLAUDE_BIN_PATH` in `images.py`). */
export const CLAUDE_BINARY = HARNESS_DEFINITIONS.claude.spawn.binary;

/** What the relay takes in place of a provider credential; `opencode.ts`'s `RELAY_PLACEHOLDER_API_KEY`. */
export const RELAY_PLACEHOLDER = "oncue-relay";
/** The only uid it will start a process as, and chown to. `images.py`'s `AGENT_UID`. */
export const AGENT_UID = 1001;
/** `images.py`'s `AGENT_WORKDIR`. */
export const ALLOWED_CWD = "/workspace";

export const ALLOWED_SIGNALS: readonly AgentSignal[] = ["SIGTERM", "SIGKILL"];

/**
 * Every environment key the agent may be given. A key not here is a refusal,
 * not a silent drop: a silent drop would let a caller believe the agent got a
 * setting it did not. Absent on purpose: every `ONCUE_*`, every provider key
 * name, anything ending in TOKEN, KEY, SECRET, or PASSWORD.
 */
export const BASE_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "LANG",
  "TERM",
  "TMPDIR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
];

/** OpenCode's keys: the base, the switch that ignores the repository's own configuration, and OnCue's configuration document. */
export const ALLOWED_ENV_KEYS: readonly string[] = [
  ...BASE_ENV_KEYS,
  ...HARNESS_DEFINITIONS.opencode.spawn.envKeys,
];

/**
 * One row per harness: what `start_agent` may start for it, and with which
 * environment. The rows are the privilege boundary for starting an agent.
 * A `direct` row's `argv[0]` is exactly `binary`; a `hosted` row's argv begins
 * exactly `[NODE_BINARY, RUNTIME_HOST_PATH, "--port", <port>, "--", binary]`,
 * and the harness's own flags that follow cannot make it another program.
 * No `envKeys` entry ends in TOKEN, KEY, SECRET, or PASSWORD; a
 * `placeholderKeys` entry is accepted only with exactly `RELAY_PLACEHOLDER`,
 * and a `loopbackPasswordKeys` entry only in `LOOPBACK_PASSWORD_PATTERN`.
 */
export type RuntimeSpawnRule =
  | {
      readonly kind: "direct";
      readonly binary: string;
      readonly envKeys: readonly string[];
      readonly placeholderKeys: readonly string[];
      readonly loopbackPasswordKeys?: readonly string[];
    }
  | {
      readonly kind: "hosted";
      readonly binary: string;
      readonly envKeys: readonly string[];
      readonly placeholderKeys: readonly string[];
      readonly loopbackPasswordKeys?: readonly string[];
      /** Keys that must be present with exactly these values. */
      readonly fixedEnv?: Readonly<Record<string, string>>;
      /** Flags the harness's own arguments must not carry. */
      readonly refusedArgs?: readonly string[];
    };

/**
 * A definition's row: the base keys and its own, its binary, and its
 * placeholder keys. A harness with seeded files or links also has its own id
 * fixed under `HARNESS_ENV_KEY`, so the runtime host prepares its directories
 * and no other harness's.
 */
export function spawnRuleOf(definition: HarnessDefinition): RuntimeSpawnRule {
  const {
    kind,
    binary,
    envKeys,
    placeholderKeys,
    loopbackPasswordKeys,
    refusedArgs = [],
  } = definition.spawn;
  const passwords =
    loopbackPasswordKeys === undefined ? {} : { loopbackPasswordKeys: [...loopbackPasswordKeys] };
  const seeded =
    (definition.spawn.seededFiles?.length ?? 0) + (definition.spawn.linkedPaths?.length ?? 0) > 0;
  const fixedEnv = {
    ...(seeded ? { [HARNESS_ENV_KEY]: definition.id } : {}),
    ...definition.spawn.fixedEnv,
  };
  if (kind === "direct") {
    return {
      kind,
      binary,
      envKeys: [...BASE_ENV_KEYS, ...envKeys],
      placeholderKeys: [...placeholderKeys],
      ...passwords,
    };
  }
  return {
    kind,
    binary,
    envKeys: [...BASE_ENV_KEYS, ...envKeys],
    placeholderKeys: [...placeholderKeys],
    ...passwords,
    ...(Object.keys(fixedEnv).length > 0 ? { fixedEnv } : {}),
    ...(refusedArgs.length > 0 ? { refusedArgs: [...refusedArgs] } : {}),
  };
}

export const RUNTIME_SPAWN_RULES: Readonly<Record<string, RuntimeSpawnRule>> = Object.fromEntries(
  HARNESS_IDS.map((id) => [id, spawnRuleOf(HARNESS_DEFINITIONS[id])]),
);

/** A `start_agent` naming no runtime is OpenCode's. */
export const DEFAULT_SPAWN_RUNTIME = "opencode";

/** The argv a hosted harness starts with, up to and including its binary. The dev host passes its own Node and host. */
export function hostedArgvPrefix(
  port: number,
  binary: string,
  paths: { readonly node: string; readonly host: string } = {
    node: NODE_BINARY,
    host: RUNTIME_HOST_PATH,
  },
): readonly string[] {
  return [paths.node, paths.host, "--port", String(port), "--", binary];
}

const PORT_PATTERN = /^[1-9][0-9]{0,4}$/;

/**
 * The argv half of a rule, with the binaries passed in so the dev host can
 * point them at its own install (`local-supervisor.ts`).
 */
export function reviewRuntimeArgv(
  rule: RuntimeSpawnRule,
  argv: readonly string[],
  paths: { readonly binary: string; readonly node: string; readonly host: string } = {
    binary: rule.binary,
    node: NODE_BINARY,
    host: RUNTIME_HOST_PATH,
  },
): PermissionDenial | null {
  if (rule.kind === "direct") {
    return argv[0] === paths.binary ? null : "binary_not_allowed";
  }
  const port = argv[3] ?? "";
  if (
    argv[0] !== paths.node ||
    argv[1] !== paths.host ||
    argv[2] !== "--port" ||
    !PORT_PATTERN.test(port) ||
    Number(port) > 65_535 ||
    argv[4] !== "--" ||
    argv[5] !== paths.binary
  ) {
    return "binary_not_allowed";
  }
  const refused = rule.refusedArgs ?? [];
  const own = argv.slice(6);
  if (own.some((arg) => refused.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) {
    return "binary_not_allowed";
  }
  return null;
}

/**
 * The only shape a loopback password may have: 32 random bytes in hex, which
 * no provider, GitHub, or Clerk credential has. It guards a port on 127.0.0.1
 * against web pages, never against the agent, who is given it.
 */
export const LOOPBACK_PASSWORD_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The environment half: every fixed key present with its value, a loopback
 * password key only with a password's shape, every other key in the rule, a
 * placeholder key only with the placeholder, every value bounded.
 */
export function reviewRuntimeEnv(
  rule: RuntimeSpawnRule,
  env: Readonly<Record<string, string>>,
): PermissionDenial | null {
  const fixed = new Map(Object.entries((rule.kind === "hosted" && rule.fixedEnv) || {}));
  for (const [key, value] of fixed) {
    if (!Object.hasOwn(env, key) || env[key] !== value) {
      return "env_value_not_allowed";
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (fixed.has(key)) {
      continue;
    }
    if (rule.loopbackPasswordKeys?.includes(key) === true) {
      if (!LOOPBACK_PASSWORD_PATTERN.test(value)) {
        return "env_key_not_allowed";
      }
      continue;
    }
    if (rule.placeholderKeys.includes(key)) {
      if (value !== RELAY_PLACEHOLDER) {
        return "env_key_not_allowed";
      }
      continue;
    }
    if (!rule.envKeys.includes(key)) {
      return "env_key_not_allowed";
    }
    if (envValueTooLong(value)) {
      return "env_value_too_long";
    }
  }
  return null;
}

/** The rule a `start_agent` is reviewed against, or null for a runtime with none. */
export function spawnRuleFor(runtime: string | undefined): RuntimeSpawnRule | null {
  // A Map, so an inherited name such as `toString` is never a row.
  return new Map(Object.entries(RUNTIME_SPAWN_RULES)).get(runtime ?? DEFAULT_SPAWN_RUNTIME) ?? null;
}

export const MAX_ENV_VALUE_BYTES = 64 * 1024;

/**
 * A check may also be told it runs under CI, which turns off the watch modes
 * and interactive prompts test runners otherwise fall into. Nothing else.
 */
export const CHECK_ENV_KEYS: readonly string[] = [...ALLOWED_ENV_KEYS, "CI"];

/**
 * Created by the supervisor at start, owned by root, and outside the bridge's
 * home: in a directory the bridge owns, the bridge could swap an entry for a
 * symlink before root creates a file through it.
 */
export const VERIFICATION_ROOT = "/var/lib/oncue";
/** root:bridge 0750. The bridge reads a finished log; the agent cannot even traverse to it. */
export const CHECK_OUTPUT_DIR = `${VERIFICATION_ROOT}/checks`;
/**
 * root:bridge 0771. The bridge creates one base checkout per run in it; the
 * agent can reach a checkout it was handed by name, but cannot list, create,
 * or replace one.
 */
export const BASE_TREE_ROOT = `${VERIFICATION_ROOT}/base`;

/**
 * root:agent 0750, created by the supervisor at start so no component of a
 * secret's path is writable by the agent or the bridge (the symlink trap on
 * `VERIFICATION_ROOT`). The agent's group can list and read; the bridge cannot
 * traverse. Outside `/workspace`, so no checkpoint or bundle holds it.
 */
export const SECRETS_DIR = `${VERIFICATION_ROOT}/secrets`;
/** As many as a project file may declare. */
export const MAX_SECRETS = SECRETS_CAP;

/**
 * root:bridge 0771, like `BASE_TREE_ROOT`: the bridge makes one directory per
 * message; the agent reaches one only by name and cannot list, create, or
 * replace one. Outside `/workspace`, so no attachment is committed or bundled.
 */
export const ATTACHMENTS_ROOT = `${VERIFICATION_ROOT}/attachments`;

/**
 * The named sets of directories `scan_for_secrets` looks in. `post_setup` is
 * everywhere the agent user can write that outlives a process: what setup
 * left must hold no setup-only value before the harness starts. `snapshot` is
 * what a snapshot would copy. Neither includes `VERIFICATION_ROOT`, which holds
 * the secret files themselves.
 */
export const SCAN_SETS = {
  post_setup: ["/workspace", "/home/oncue-agent", "/tmp", "/var/tmp", "/dev/shm"],
  snapshot: ["/workspace", "/var/cache/oncue-packages"],
} as const satisfies Readonly<Record<string, readonly string[]>>;
export type ScanSet = keyof typeof SCAN_SETS;

/** The services a repository may ask for, as `.oncue/project.yaml` names them. */
export const SERVICE_NAMES = ["postgres", "redis"] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

export function isServiceName(value: unknown): value is ServiceName {
  return typeof value === "string" && (SERVICE_NAMES as readonly string[]).includes(value);
}

/** root, 0755. Each service's data directory inside it is its own user's, 0700. */
export const SERVICES_DIR = `${VERIFICATION_ROOT}/services`;

/**
 * Record 08: where the control plane mounts a repository's saved work tree,
 * `RESTORE_DIRECTORY` in `images.py`. Outside `/workspace` on purpose: the
 * fresh clone stays the tree, and only its ignored files come from here.
 */
export const RESTORE_DIR = "/mnt/oncue-restore";
/** root:bridge 0750, like `CHECK_OUTPUT_DIR`: the bridge reads an app's output; the agent cannot. */
export const APP_OUTPUT_DIR = `${VERIFICATION_ROOT}/apps`;

/**
 * What an agent, check, or app is told once a service runs. Fixed values on
 * loopback, never a password: the agent's role has no superuser rights, and
 * the superuser is reachable only on a socket the agent cannot open.
 */
export const SERVICE_ENV: Readonly<Record<ServiceName, Readonly<Record<string, string>>>> = {
  postgres: {
    DATABASE_URL: "postgresql://oncue@127.0.0.1:5432/oncue",
    PGHOST: "127.0.0.1",
    PGPORT: "5432",
    PGUSER: "oncue",
    PGDATABASE: "oncue",
  },
  redis: { REDIS_URL: "redis://127.0.0.1:6379" },
};

/**
 * How root starts each service: fixed scripts, no caller input. Each makes
 * the service's directory, drops to the service's own user with `setpriv`,
 * starts the server bound to 127.0.0.1, and exits 0 once it answers, else 1.
 * Postgres keeps its superuser on a socket in a directory only its user can
 * open, and gives the agent a database owner role with no superuser rights,
 * trusted from loopback alone.
 */
export const SERVICE_SCRIPTS: Readonly<Record<ServiceName, string>> = {
  postgres: [
    "set -e",
    `d=${SERVICES_DIR}/postgres; s=${SERVICES_DIR}/postgres-socket`,
    "bin=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)",
    'as_pg() { setpriv --reuid=postgres --regid=postgres --init-groups "$@"; }',
    'install -d -m 0700 -o postgres -g postgres "$d" "$s"',
    '[ -f "$d/PG_VERSION" ] || as_pg "$bin/initdb" -D "$d" -U postgres -E UTF8 --auth-local=peer --auth-host=reject >/dev/null',
    `printf 'local all postgres peer\\nhost all oncue 127.0.0.1/32 trust\\nhost all all 0.0.0.0/0 reject\\nhost all all ::/0 reject\\n' > "$d/pg_hba.conf"`,
    'chown postgres:postgres "$d/pg_hba.conf"',
    'as_pg "$bin/pg_ctl" -D "$d" -l "$d/server.log" -w -t 30 -o "-c listen_addresses=127.0.0.1 -c port=5432 -c unix_socket_directories=$s -c fsync=off" start >/dev/null',
    `as_pg psql -h "$s" -U postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname='oncue'" | grep -q 1 || as_pg psql -h "$s" -U postgres -qc 'CREATE ROLE oncue LOGIN CREATEDB'`,
    `as_pg psql -h "$s" -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='oncue'" | grep -q 1 || as_pg psql -h "$s" -U postgres -qc 'CREATE DATABASE oncue OWNER oncue'`,
  ].join("\n"),
  redis: [
    "set -e",
    `d=${SERVICES_DIR}/redis`,
    'install -d -m 0700 -o redis -g redis "$d"',
    'setpriv --reuid=redis --regid=redis --init-groups redis-server --bind 127.0.0.1 --port 6379 --protected-mode yes --save "" --appendonly no --dir "$d" --daemonize yes --logfile "$d/server.log"',
    "i=0; until redis-cli -h 127.0.0.1 -p 6379 ping 2>/dev/null | grep -q PONG; do i=$((i+1)); [ $i -gt 300 ] && exit 1; sleep 0.1; done",
  ].join("\n"),
};

/** The longest a service may take to become ready before it counts as failed. */
export const SERVICE_START_TIMEOUT_MS = 60_000;

/** Keys a service sets, which no other environment may claim. */
export const SERVICE_ENV_KEYS: ReadonlySet<string> = new Set(
  Object.values(SERVICE_ENV).flatMap((env) => Object.keys(env)),
);

/** The settings of every service started so far, for an agent, check, or app. */
export function serviceEnvironment(started: readonly ServiceName[]): Record<string, string> {
  return Object.assign({}, ...started.map((name) => SERVICE_ENV[name]));
}

export function isScanSet(value: unknown): value is ScanSet {
  return typeof value === "string" && Object.hasOwn(SCAN_SETS, value);
}

/** `<root>/<segment>` exactly, the rule `isBaseTreeDir` applies to base checkouts. */
export function isAttachmentDir(dir: string, root: string): boolean {
  const prefix = `${root}/`;
  return dir.startsWith(prefix) && PATH_SEGMENT_PATTERN.test(dir.slice(prefix.length));
}

export function reviewPrepareAttachments(
  request: Extract<SupervisorRequest, { op: "prepare_attachments" }>,
  root: string,
): PermissionDenial | null {
  if (request.uid !== AGENT_UID) {
    return "uid_not_allowed";
  }
  if (!isAttachmentDir(request.dir, root)) {
    return "attachment_dir_not_allowed";
  }
  return null;
}

/** The one file a secret is written to. `name` has passed `refuseSecretName`, so it is one path segment. */
export function secretFilePath(name: string): string {
  return `${SECRETS_DIR}/${name}`;
}

/** Record 14's per-check wall limit. */
export const MAX_CHECK_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_CHECK_COMMAND_BYTES = 4096;
/** Record 03's per-artifact limit: past this a log is cut, since it could not be uploaded whole anyway. */
export const MAX_CHECK_OUTPUT_BYTES = 25 * 1024 * 1024;
/** A check run id, and a base checkout's directory name: one path segment with no dots. */
export const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// The live preview (record 09, "Previews"). The supervisor holds the port
// from its first moment, before any agent-user process can exist, and splices
// each connection to the bridge's relay on a socket the agent cannot reach.

/** The tunnel's port, `PREVIEW_RELAY_PORT` in `@oncue/protocol` and `PREVIEW_PORT` in `images.py`. */
export const PREVIEW_RELAY_PORT = 4097;
/** The relay's socket, in the bridge's 0700 home, which root may open and the agent cannot traverse. */
export const PREVIEW_RELAY_SOCKET = "/opt/oncue/preview.sock";
/** Set by the controller when it declared the tunnel; the only value it may hold is the port. */
export const PREVIEW_PORT_ENV_KEY = "ONCUE_PREVIEW_PORT";
/** Set by the supervisor itself in the bridge's environment once it holds the port. */
export const PREVIEW_HELD_ENV_KEY = "ONCUE_PREVIEW_HELD";
/** Connections root splices at once; past it a new one is dropped. */
export const PREVIEW_MAX_CONNECTIONS = 128;
/** What root answers when the relay is not listening: fixed bytes, nothing of the request. */
export const PREVIEW_UNAVAILABLE_RESPONSE =
  "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

/**
 * Whether the container was created with the tunnel, and whether its
 * environment named the one allowed port. Any other value is a tunnel the
 * supervisor cannot hold, so it is treated as declared and not held.
 */
export function previewDeclaration(value: string | undefined): "none" | "valid" | "invalid" {
  if (value === undefined || value === "") {
    return "none";
  }
  return value === String(PREVIEW_RELAY_PORT) ? "valid" : "invalid";
}

/** The verbs that start a process as the agent, refused while a declared preview port is not held. */
export const AGENT_SPAWNING_OPS: ReadonlySet<SupervisorRequest["op"]> = new Set([
  "start_agent",
  "run_check",
  "start_app",
  "start_terminal",
  "start_browser",
]);

// The terminal (record 02, "The terminal"). These constants are its whole
// privilege boundary: the caller of `start_terminal` picks a port and a size.

/** The image's Python (`debian_slim(python_version="3.12")` in `images.py`), root-owned. */
export const PYTHON_BINARY = "/usr/local/bin/python3";
/**
 * The terminal host (`services/sandbox-controller/sandbox/terminal_host.py`),
 * root-owned and 0444 beside the runtime host. It holds no credential.
 */
export const TERMINAL_HOST_PATH = "/usr/local/lib/oncue/terminal-host.py";
/** `images.py`'s agent home, which the image creates for the agent user. */
export const AGENT_HOME = "/home/oncue-agent";
/** Ports below this are the system's; the host binds 127.0.0.1 only. */
export const MIN_TERMINAL_PORT = 1024;
export const MAX_TERMINAL_ROWS = 500;
export const MAX_TERMINAL_COLS = 1000;

/**
 * Everything the terminal's shell is given, besides the services' settings.
 * No secret: the agent's group reads the secret files already. `HISTFILE` is
 * empty, so the shell keeps no history file the agent could read later.
 */
/** The shell's `PATH`: the image's own tools, as a check's. */
export const TERMINAL_PATH = "/usr/local/bin:/usr/bin:/bin";

export const TERMINAL_ENV: Readonly<Record<string, string>> = {
  PATH: TERMINAL_PATH,
  HOME: AGENT_HOME,
  LANG: "C.UTF-8",
  TERM: "xterm-256color",
  TMPDIR: `${AGENT_HOME}/.tmp`,
  SHELL: "/bin/bash",
  USER: "oncue-agent",
  LOGNAME: "oncue-agent",
  HISTFILE: "",
};

/** The terminal host's argv. The dev host passes its own Python and host path. */
export function terminalArgv(
  request: { readonly port: number; readonly rows: number; readonly cols: number },
  paths: { readonly python: string; readonly host: string } = {
    python: PYTHON_BINARY,
    host: TERMINAL_HOST_PATH,
  },
): readonly string[] {
  // `-I` ignores every PYTHON* variable and the user's site directory, `-S`
  // skips site imports, and `-B` writes no bytecode, so nothing the agent can
  // write changes what the host runs.
  return [
    paths.python,
    "-I",
    "-S",
    "-B",
    paths.host,
    "--port",
    String(request.port),
    "--rows",
    String(request.rows),
    "--cols",
    String(request.cols),
  ];
}

function inRange(value: number, low: number, high: number): boolean {
  return Number.isInteger(value) && value >= low && value <= high;
}

/** `start_terminal`'s rules, shared with the dev host's stand-in. */
export function reviewStartTerminal(
  request: Pick<Extract<SupervisorRequest, { op: "start_terminal" }>, "port" | "rows" | "cols">,
): PermissionDenial | null {
  // The preview port is root's for the sandbox's life; a terminal host there
  // could only fail to bind, but it is refused before it is spawned.
  if (!inRange(request.port, MIN_TERMINAL_PORT, 65_535) || request.port === PREVIEW_RELAY_PORT) {
    return "terminal_port_not_allowed";
  }
  if (
    !inRange(request.rows, 1, MAX_TERMINAL_ROWS) ||
    !inRange(request.cols, 1, MAX_TERMINAL_COLS)
  ) {
    return "terminal_size_not_allowed";
  }
  return null;
}

// The browser (record 02, "The browser"). The caller of `start_browser` picks
// a loopback port and a key; everything else is fixed here.

/** `images.py`'s browser user: neither the bridge's user nor the agent's. */
export const BROWSER_UID = 1002;
/** `images.py`'s browser home, 0700 and the browser user's, where Chromium's temporary profiles go. */
export const BROWSER_HOME = "/home/oncue-browser";
/**
 * The browser host bundle, root-owned beside the runtime host. Its
 * `playwright-core` is installed in the `node_modules` next to it.
 */
export const BROWSER_HOST_PATH = "/usr/local/lib/oncue/browser-host.mjs";
/** The pinned headless shell `images.py` installs; absent from an image built without one. */
export const BROWSER_EXECUTABLE = "/opt/oncue-browser/chrome-headless-shell";

/**
 * Whether this image has the agent's browser: its host and its pinned shell.
 * The bridge offers the browser tools only then.
 */
export function imageHasBrowser(exists: (path: string) => boolean): boolean {
  return exists(BROWSER_HOST_PATH) && exists(BROWSER_EXECUTABLE);
}
/** How the key the bridge gives the browser host looks: 32 random bytes as hex. */
export const BROWSER_KEY_PATTERN = /^[0-9a-f]{64}$/;

/** Everything the browser host is given besides its port and key. No secret. */
export const BROWSER_ENV: Readonly<Record<string, string>> = {
  PATH: TERMINAL_PATH,
  HOME: BROWSER_HOME,
  TMPDIR: BROWSER_HOME,
  LANG: "C.UTF-8",
};

/** The browser host's argv. The dev host passes its own Node and bundle. */
export function browserArgv(
  paths: { readonly node: string; readonly host: string } = {
    node: NODE_BINARY,
    host: BROWSER_HOST_PATH,
  },
): readonly string[] {
  return [paths.node, paths.host];
}

/** The browser host's whole environment: the fixed one plus where to dial and how to prove itself. */
export function browserEnv(
  request: { readonly port: number; readonly key: string },
  base: Readonly<Record<string, string>> = BROWSER_ENV,
): Readonly<Record<string, string>> {
  return { ...base, ONCUE_BROWSER_PORT: String(request.port), ONCUE_BROWSER_KEY: request.key };
}

/** `start_browser`'s rules, shared with the dev host's stand-in. */
export function reviewStartBrowser(
  request: Pick<Extract<SupervisorRequest, { op: "start_browser" }>, "port" | "key">,
): PermissionDenial | null {
  if (!inRange(request.port, MIN_TERMINAL_PORT, 65_535) || request.port === PREVIEW_RELAY_PORT) {
    return "browser_port_not_allowed";
  }
  if (!BROWSER_KEY_PATTERN.test(request.key)) {
    return "browser_key_not_allowed";
  }
  return null;
}

/**
 * Inside the bridge user's 0700 home, mode 0600. The filesystem is the
 * authentication: the agent's uid cannot traverse `/opt/oncue`, and Node does
 * not expose `SO_PEERCRED`.
 */
export const SUPERVISOR_SOCKET = "/opt/oncue/supervisor.sock";

export type Review =
  | { readonly kind: "allowed"; readonly request: AllowedRequest }
  | { readonly kind: "refused"; readonly denial: PermissionDenial };

function isAgentSignal(value: string): value is AgentSignal {
  return (ALLOWED_SIGNALS as readonly string[]).includes(value);
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function envValueTooLong(value: string): boolean {
  // Byte length, not code units: the limit exists so one variable cannot be
  // used to exhaust the environment, and that is a property of bytes.
  return byteLength(value) > MAX_ENV_VALUE_BYTES;
}

function reviewEnv(
  env: Readonly<Record<string, string>>,
  allowed: readonly string[],
): PermissionDenial | null {
  for (const [key, value] of Object.entries(env)) {
    if (!allowed.includes(key)) {
      return "env_key_not_allowed";
    }
    if (envValueTooLong(value)) {
      return "env_value_too_long";
    }
  }
  return null;
}

/** Where checks may run and write. The sandbox's are `SANDBOX_CHECK_PATHS`; the dev host passes its own. */
export interface CheckPaths {
  readonly workspace: string;
  readonly baseTreeRoot: string;
  readonly checkOutputDir: string;
}

export const SANDBOX_CHECK_PATHS: CheckPaths = {
  workspace: ALLOWED_CWD,
  baseTreeRoot: BASE_TREE_ROOT,
  checkOutputDir: CHECK_OUTPUT_DIR,
};

/** `<root>/<segment>` exactly: no deeper path, no `..`, no trailing slash. */
export function isBaseTreeDir(dir: string, paths: CheckPaths): boolean {
  const prefix = `${paths.baseTreeRoot}/`;
  return dir.startsWith(prefix) && PATH_SEGMENT_PATTERN.test(dir.slice(prefix.length));
}

export function checkOutputPath(checkRunId: string, paths: CheckPaths): string {
  return `${paths.checkOutputDir}/${checkRunId}.log`;
}

/**
 * `run_check`'s rules, in the order a refusal names them: the id, the uid,
 * the directory (the workspace or a base checkout), the environment, the
 * command's size, the time limit, and the output path, which must be the one
 * the id names. Shared with the dev host's stand-in, which passes its own paths.
 */
export function reviewRunCheck(
  request: Extract<SupervisorRequest, { op: "run_check" }>,
  paths: CheckPaths,
): PermissionDenial | null {
  if (!PATH_SEGMENT_PATTERN.test(request.checkRunId)) {
    return "check_id_not_allowed";
  }
  if (request.uid !== AGENT_UID) {
    return "uid_not_allowed";
  }
  if (request.cwd !== paths.workspace && !isBaseTreeDir(request.cwd, paths)) {
    return "cwd_not_allowed";
  }
  const env = reviewEnv(request.env, CHECK_ENV_KEYS);
  if (env !== null) {
    return env;
  }
  if (byteLength(request.command) > MAX_CHECK_COMMAND_BYTES) {
    return "command_too_long";
  }
  if (
    !Number.isInteger(request.timeoutMs) ||
    request.timeoutMs <= 0 ||
    request.timeoutMs > MAX_CHECK_TIMEOUT_MS
  ) {
    return "timeout_not_allowed";
  }
  if (request.outputPath !== checkOutputPath(request.checkRunId, paths)) {
    return "output_path_not_allowed";
  }
  return null;
}

export function reviewPrepareBase(
  request: Extract<SupervisorRequest, { op: "prepare_base" }>,
  paths: CheckPaths,
): PermissionDenial | null {
  if (request.uid !== AGENT_UID) {
    return "uid_not_allowed";
  }
  if (!isBaseTreeDir(request.dir, paths)) {
    return "base_dir_not_allowed";
  }
  return null;
}

/**
 * Total and pure. `start_agent` must match its runtime's row (argv, uid, cwd,
 * env keys, placeholders, value sizes); the other verbs have their own narrow
 * rules. A hosted row's own flags after the binary are checked only against
 * its `refusedArgs`, each alone or as `flag=value`, since a flag cannot make
 * the binary something else; any wider argv allowlist belongs here.
 */
export function reviewRequest(request: SupervisorRequest): Review {
  switch (request.op) {
    case "chown_workspace":
      if (request.uid !== AGENT_UID) {
        return { kind: "refused", denial: "uid_not_allowed" };
      }
      return { kind: "allowed", request };
    case "start_agent": {
      const rule = spawnRuleFor(request.runtime);
      if (rule === null) {
        return { kind: "refused", denial: "runtime_not_allowed" };
      }
      const argv = reviewRuntimeArgv(rule, request.argv);
      if (argv !== null) {
        return { kind: "refused", denial: argv };
      }
      if (request.uid !== AGENT_UID) {
        return { kind: "refused", denial: "uid_not_allowed" };
      }
      if (request.cwd !== ALLOWED_CWD) {
        return { kind: "refused", denial: "cwd_not_allowed" };
      }
      const env = reviewRuntimeEnv(rule, request.env);
      if (env !== null) {
        return { kind: "refused", denial: env };
      }
      return { kind: "allowed", request };
    }
    case "signal":
      if (!isAgentSignal(request.signal)) {
        return { kind: "refused", denial: "signal_not_allowed" };
      }
      return { kind: "allowed", request: { ...request, signal: request.signal } };
    case "wait":
      return { kind: "allowed", request };
    case "run_check": {
      const denial = reviewRunCheck(request, SANDBOX_CHECK_PATHS);
      return denial === null ? { kind: "allowed", request } : { kind: "refused", denial };
    }
    case "signal_check":
      if (!PATH_SEGMENT_PATTERN.test(request.checkRunId)) {
        return { kind: "refused", denial: "check_id_not_allowed" };
      }
      if (!isAgentSignal(request.signal)) {
        return { kind: "refused", denial: "signal_not_allowed" };
      }
      return { kind: "allowed", request: { ...request, signal: request.signal } };
    case "prepare_base": {
      const denial = reviewPrepareBase(request, SANDBOX_CHECK_PATHS);
      return denial === null ? { kind: "allowed", request } : { kind: "refused", denial };
    }
    case "write_secret":
      // The control plane's rules again: the request arrives through the bridge,
      // and root does not take the bridge's word for what it may write.
      if (refuseSecretName(request.name) !== null) {
        return { kind: "refused", denial: "secret_name_not_allowed" };
      }
      if (refuseSecretValue(request.value) !== null) {
        return { kind: "refused", denial: "secret_value_not_allowed" };
      }
      return { kind: "allowed", request };
    case "clear_secrets":
    case "quiesce_agent":
      return { kind: "allowed", request };
    case "scan_for_secrets":
      // Parsed to a known set already; reviewed again because the review is
      // the boundary, and a set is the only thing a caller chooses.
      return isScanSet(request.set)
        ? { kind: "allowed", request }
        : { kind: "refused", denial: "scan_set_not_allowed" };
    case "start_service":
      return isServiceName(request.name)
        ? { kind: "allowed", request }
        : { kind: "refused", denial: "service_not_allowed" };
    case "start_app": {
      if (!PATH_SEGMENT_PATTERN.test(request.appRunId)) {
        return { kind: "refused", denial: "app_id_not_allowed" };
      }
      if (request.command.length === 0 || request.command.length > MAX_CHECK_COMMAND_BYTES) {
        return { kind: "refused", denial: "command_too_long" };
      }
      const env = reviewEnv(request.env, CHECK_ENV_KEYS);
      return env === null ? { kind: "allowed", request } : { kind: "refused", denial: env };
    }
    case "stop_app":
      if (!PATH_SEGMENT_PATTERN.test(request.appRunId)) {
        return { kind: "refused", denial: "app_id_not_allowed" };
      }
      if (!ALLOWED_SIGNALS.includes(request.signal as AgentSignal)) {
        return { kind: "refused", denial: "signal_not_allowed" };
      }
      return { kind: "allowed", request: { ...request, signal: request.signal as AgentSignal } };
    case "wait_app":
      return PATH_SEGMENT_PATTERN.test(request.appRunId)
        ? { kind: "allowed", request }
        : { kind: "refused", denial: "app_id_not_allowed" };
    case "prepare_attachments": {
      const denial = reviewPrepareAttachments(request, ATTACHMENTS_ROOT);
      return denial === null ? { kind: "allowed", request } : { kind: "refused", denial };
    }
    case "start_terminal": {
      const denial = reviewStartTerminal(request);
      return denial === null ? { kind: "allowed", request } : { kind: "refused", denial };
    }
    case "start_browser": {
      const denial = reviewStartBrowser(request);
      return denial === null ? { kind: "allowed", request } : { kind: "refused", denial };
    }
    case "stop_browser":
      return { kind: "allowed", request };
  }
}

// Newline-delimited JSON over a `SOCK_STREAM` Unix socket, correlated by
// `requestId`, so a `wait` (hours) does not block a `signal`.

/** Longer than any allowed request and short enough that a runaway peer cannot hold memory. */
export const MAX_LINE_BYTES = 1024 * 1024;

export function encodeRequest(request: SupervisorRequest): string {
  return `${JSON.stringify(request)}\n`;
}

export function encodeResponse(response: SupervisorResponse): string {
  return `${JSON.stringify(response)}\n`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return null;
  }
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isSecretScope(value: unknown): value is SecretScope {
  return value === "runtime" || value === "setup";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  const record = asRecord(value);
  return record !== null && Object.values(record).every(isString);
}

/**
 * The best-effort request id of a line `parseRequest` rejected, so the
 * refusal can still be correlated. Empty when there is nothing to correlate.
 */
export function requestIdOf(line: string): string {
  const record = parseJsonLine(line);
  const id = record?.requestId;
  return isString(id) ? id : "";
}

export function parseRequest(line: string): SupervisorRequest | null {
  const record = parseJsonLine(line);
  if (record === null) {
    return null;
  }
  const requestId = record.requestId;
  if (!isString(requestId) || requestId.length === 0) {
    return null;
  }
  switch (record.op) {
    case "chown_workspace":
      return Number.isInteger(record.uid)
        ? { op: "chown_workspace", requestId, uid: record.uid as number }
        : null;
    case "start_agent": {
      const { argv, cwd, env, uid, runtime } = record;
      if (!isStringArray(argv) || argv.length === 0) {
        return null;
      }
      if (!isString(cwd) || !isStringRecord(env) || !Number.isInteger(uid)) {
        return null;
      }
      if (runtime !== undefined && !isString(runtime)) {
        return null;
      }
      return {
        op: "start_agent",
        requestId,
        ...(runtime === undefined ? {} : { runtime }),
        argv,
        cwd,
        env,
        uid: uid as number,
      };
    }
    case "signal":
      return isString(record.signal) ? { op: "signal", requestId, signal: record.signal } : null;
    case "wait":
      return { op: "wait", requestId };
    case "run_check": {
      const { checkRunId, command, cwd, env, uid, timeoutMs, outputPath, scope } = record;
      if (!isString(checkRunId) || !isString(command) || command.length === 0) {
        return null;
      }
      if (scope !== undefined && !isSecretScope(scope)) {
        return null;
      }
      if (!isString(cwd) || !isStringRecord(env) || !isString(outputPath)) {
        return null;
      }
      if (!Number.isInteger(uid) || !Number.isInteger(timeoutMs)) {
        return null;
      }
      return {
        op: "run_check",
        requestId,
        checkRunId,
        command,
        cwd,
        env,
        uid: uid as number,
        timeoutMs: timeoutMs as number,
        outputPath,
        ...(scope === undefined ? {} : { scope }),
      };
    }
    case "signal_check":
      return isString(record.checkRunId) && isString(record.signal)
        ? { op: "signal_check", requestId, checkRunId: record.checkRunId, signal: record.signal }
        : null;
    case "prepare_base":
      return isString(record.dir) && Number.isInteger(record.uid)
        ? { op: "prepare_base", requestId, dir: record.dir, uid: record.uid as number }
        : null;
    case "write_secret": {
      const { name, value, scope } = record;
      if (!isString(name) || !isString(value)) {
        return null;
      }
      if (scope !== undefined && !isSecretScope(scope)) {
        return null;
      }
      return {
        op: "write_secret",
        requestId,
        name,
        value,
        ...(scope === undefined ? {} : { scope }),
      };
    }
    case "clear_secrets":
      return { op: "clear_secrets", requestId };
    case "quiesce_agent":
      return { op: "quiesce_agent", requestId };
    case "scan_for_secrets":
      return isScanSet(record.set) ? { op: "scan_for_secrets", requestId, set: record.set } : null;
    case "start_service":
      return isServiceName(record.name)
        ? { op: "start_service", requestId, name: record.name }
        : null;
    case "start_app":
      return isString(record.appRunId) && isString(record.command) && isStringRecord(record.env)
        ? {
            op: "start_app",
            requestId,
            appRunId: record.appRunId,
            command: record.command,
            env: record.env,
          }
        : null;
    case "stop_app":
      return isString(record.appRunId) && isString(record.signal)
        ? { op: "stop_app", requestId, appRunId: record.appRunId, signal: record.signal }
        : null;
    case "wait_app":
      return isString(record.appRunId)
        ? { op: "wait_app", requestId, appRunId: record.appRunId }
        : null;
    case "prepare_attachments":
      return isString(record.dir) && Number.isInteger(record.uid)
        ? { op: "prepare_attachments", requestId, dir: record.dir, uid: record.uid as number }
        : null;
    // Built from the three numbers alone: any other field the line carries
    // (an argv, an environment) is not read, so it cannot reach the spawn.
    case "start_terminal":
      return Number.isInteger(record.port) &&
        Number.isInteger(record.rows) &&
        Number.isInteger(record.cols)
        ? {
            op: "start_terminal",
            requestId,
            port: record.port as number,
            rows: record.rows as number,
            cols: record.cols as number,
          }
        : null;
    // The port and key alone, as for the terminal.
    case "start_browser":
      return Number.isInteger(record.port) && isString(record.key)
        ? { op: "start_browser", requestId, port: record.port as number, key: record.key }
        : null;
    case "stop_browser":
      return { op: "stop_browser", requestId };
    default:
      return null;
  }
}

function isCounter(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function parseCheckExit(record: Record<string, unknown>): CheckExit | null {
  const { exitCode, signal, timedOut, durationMs, outputBytes, truncated } = record;
  if (exitCode !== null && !Number.isInteger(exitCode)) {
    return null;
  }
  if (signal !== null && !isString(signal)) {
    return null;
  }
  if (typeof timedOut !== "boolean" || typeof truncated !== "boolean") {
    return null;
  }
  if (!isCounter(durationMs) || !isCounter(outputBytes)) {
    return null;
  }
  return {
    exitCode: exitCode as number | null,
    signal: signal as string | null,
    timedOut,
    durationMs,
    outputBytes,
    truncated,
  };
}

function parseResult(value: unknown): SupervisorResult | null {
  const record = asRecord(value);
  if (record === null) {
    return null;
  }
  switch (record.op) {
    case "chown_workspace":
    case "signal":
    case "signal_check":
    case "prepare_base":
    case "write_secret":
    case "clear_secrets":
    case "prepare_attachments":
      return { op: record.op };
    case "start_agent":
      return Number.isInteger(record.pid) ? { op: "start_agent", pid: record.pid as number } : null;
    case "wait": {
      const { code, signal } = record;
      if (code !== null && !Number.isInteger(code)) {
        return null;
      }
      if (signal !== null && !isString(signal)) {
        return null;
      }
      return { op: "wait", code: code as number | null, signal: signal as string | null };
    }
    case "run_check": {
      const exit = parseCheckExit(record);
      return exit === null ? null : { op: "run_check", ...exit };
    }
    case "quiesce_agent":
      return isCounter(record.remaining)
        ? { op: "quiesce_agent", remaining: record.remaining }
        : null;
    case "start_service":
      return typeof record.ready === "boolean" && isCounter(record.durationMs)
        ? { op: "start_service", ready: record.ready, durationMs: record.durationMs }
        : null;
    case "start_app":
      return Number.isInteger(record.pid) ? { op: "start_app", pid: record.pid as number } : null;
    case "stop_app":
      return { op: "stop_app" };
    case "wait_app": {
      const { code, signal } = record;
      if (code !== null && !Number.isInteger(code)) {
        return null;
      }
      if (signal !== null && !isString(signal)) {
        return null;
      }
      return { op: "wait_app", code: code as number | null, signal: signal as string | null };
    }
    case "scan_for_secrets": {
      const outcome = parseScanOutcome(record.outcome);
      return outcome === null ? null : { op: "scan_for_secrets", outcome };
    }
    case "start_terminal":
      return Number.isInteger(record.pid)
        ? { op: "start_terminal", pid: record.pid as number }
        : null;
    case "start_browser":
      return Number.isInteger(record.pid)
        ? { op: "start_browser", pid: record.pid as number }
        : null;
    case "stop_browser":
      return isCounter(record.remaining)
        ? { op: "stop_browser", remaining: record.remaining }
        : null;
    default:
      return null;
  }
}

function parseScanOutcome(value: unknown): ScanOutcome | null {
  const record = asRecord(value);
  if (record === null || !isCounter(record.files) || !isCounter(record.bytes)) {
    return null;
  }
  const { files, bytes } = record;
  switch (record.kind) {
    case "clean":
      return { kind: "clean", files, bytes };
    case "found":
      return isStringArray(record.paths) && isCounter(record.count)
        ? { kind: "found", paths: record.paths, count: record.count, files, bytes }
        : null;
    case "failed":
      return record.reason === "too_large" ||
        record.reason === "timed_out" ||
        record.reason === "unreadable"
        ? { kind: "failed", reason: record.reason, files, bytes }
        : null;
    default:
      return null;
  }
}

/**
 * Every `PermissionDenial`, as a total record so a denial missing here is a
 * compile error: a refusal the client cannot parse never settles.
 */
const PERMISSION_DENIAL_TABLE: Readonly<Record<PermissionDenial, true>> = {
  binary_not_allowed: true,
  runtime_not_allowed: true,
  uid_not_allowed: true,
  cwd_not_allowed: true,
  env_key_not_allowed: true,
  env_value_too_long: true,
  env_value_not_allowed: true,
  signal_not_allowed: true,
  check_id_not_allowed: true,
  command_too_long: true,
  timeout_not_allowed: true,
  output_path_not_allowed: true,
  base_dir_not_allowed: true,
  secret_name_not_allowed: true,
  secret_value_not_allowed: true,
  too_many_secrets: true,
  attachment_dir_not_allowed: true,
  scan_set_not_allowed: true,
  service_not_allowed: true,
  app_id_not_allowed: true,
  terminal_port_not_allowed: true,
  terminal_size_not_allowed: true,
  browser_port_not_allowed: true,
  browser_key_not_allowed: true,
};
const PERMISSION_DENIALS: readonly string[] = Object.keys(PERMISSION_DENIAL_TABLE);

function parseRefusal(value: unknown): Refusal | null {
  const record = asRecord(value);
  if (record === null) {
    return null;
  }
  switch (record.reason) {
    case "malformed":
    case "no_such_agent":
    case "already_running":
    case "no_such_check":
      return { reason: record.reason };
    case "not_permitted":
      return isString(record.detail) && PERMISSION_DENIALS.includes(record.detail)
        ? { reason: "not_permitted", detail: record.detail as PermissionDenial }
        : null;
    case "failed":
      return isString(record.detail) ? { reason: "failed", detail: record.detail } : null;
    default:
      return null;
  }
}

export function parseResponse(line: string): SupervisorResponse | null {
  const record = parseJsonLine(line);
  if (record === null) {
    return null;
  }
  const requestId = record.requestId;
  if (!isString(requestId)) {
    return null;
  }
  if (record.ok === true) {
    const result = parseResult(record.result);
    return result === null ? null : { requestId, ok: true, result };
  }
  if (record.ok === false) {
    const refusal = parseRefusal(record.refusal);
    return refusal === null ? null : { requestId, ok: false, refusal };
  }
  return null;
}

/**
 * Splits a byte stream into lines. A line past `MAX_LINE_BYTES` comes back as
 * `null` and is discarded up to the next newline, so a peer that stops sending
 * newlines costs bounded memory.
 */
export class LineSplitter {
  private pending = "";
  private discarding = false;

  push(chunk: string): (string | null)[] {
    const lines: (string | null)[] = [];
    let rest = `${this.pending}${chunk}`;
    this.pending = "";
    for (;;) {
      const newline = rest.indexOf("\n");
      if (newline === -1) {
        break;
      }
      const line = rest.slice(0, newline);
      rest = rest.slice(newline + 1);
      if (this.discarding) {
        this.discarding = false;
        continue;
      }
      lines.push(line.length > MAX_LINE_BYTES ? null : line);
    }
    if (this.discarding) {
      return lines;
    }
    if (rest.length > MAX_LINE_BYTES) {
      this.discarding = true;
      lines.push(null);
      return lines;
    }
    this.pending = rest;
    return lines;
  }
}
