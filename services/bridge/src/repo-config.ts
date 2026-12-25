/**
 * Resolves a repository's commands and where each came from, in record 08's
 * layers: platform defaults, detection from repository files, then
 * `.oncue/project.yaml`. `Sourced<T>` carries the layer so a session can show
 * its resolved environment with provenance.
 *
 * Pure: `detect` takes a read-only view of the repository, `readProjectYaml`
 * the file's text, and `resolve` both computed layers, so the interpreter and
 * the tests call the same functions.
 */

import { MAX_SECRETS, refuseSecretName } from "./secret-names";

export type ConfigurationSource = "platform_default" | "detected" | "repository_file";

export interface Sourced<T> {
  readonly value: T;
  readonly source: ConfigurationSource;
}

function sourced<T>(value: T, source: ConfigurationSource): Sourced<T> {
  return { value, source };
}

export interface RepositoryFiles {
  /** `null` means the path does not exist. Never throws on a missing file. */
  readonly readFile: (path: string) => string | null;
  readonly exists: (path: string) => boolean;
}

export interface DetectedCommands {
  readonly test: string | null;
  readonly lint: string | null;
  readonly typecheck: string | null;
  readonly build: string | null;
  readonly dev: string | null;
}

const COMMAND_KEYS = ["test", "lint", "typecheck", "build", "dev"] as const;
export type CommandKey = (typeof COMMAND_KEYS)[number];

const LOCKFILE_BY_MANAGER: ReadonlyArray<{
  readonly manager: "pnpm" | "yarn" | "npm";
  readonly lockfile: string;
}> = [
  { manager: "pnpm", lockfile: "pnpm-lock.yaml" },
  { manager: "yarn", lockfile: "yarn.lock" },
  { manager: "npm", lockfile: "package-lock.json" },
];

/** The package manager whose lockfile is present, npm otherwise (npm needs no lockfile to be runnable). */
function detectPackageManager(files: RepositoryFiles): "pnpm" | "yarn" | "npm" {
  for (const { manager, lockfile } of LOCKFILE_BY_MANAGER) {
    if (files.exists(lockfile)) {
      return manager;
    }
  }
  return "npm";
}

/** How to install a repository's dependencies from the lockfile it committed. */
export interface InstallStep {
  readonly command: string;
  readonly lockfile: string;
}

const INSTALL_COMMAND_BY_MANAGER: Readonly<Record<"pnpm" | "yarn" | "npm", string>> = {
  pnpm: "pnpm install --frozen-lockfile",
  yarn: "yarn install --frozen-lockfile",
  npm: "npm ci",
};

/**
 * The lockfile's install: the setup when the file declares none, and what
 * prepares the base checkout for a comparison. Null when the repository
 * committed no lockfile: without one an install would resolve its own
 * versions, and what was checked would not be what was committed.
 */
export function detectInstall(files: RepositoryFiles): InstallStep | null {
  for (const { manager, lockfile } of LOCKFILE_BY_MANAGER) {
    if (files.exists(lockfile)) {
      return { command: INSTALL_COMMAND_BY_MANAGER[manager], lockfile };
    }
  }
  return null;
}

/**
 * Files that name a stack OnCue does not detect commands for. They only word
 * the warning a repository with no declared check gets; they never run anything.
 */
export const STACK_MARKERS: readonly (readonly [file: string, stack: string])[] = [
  ["pyproject.toml", "Python"],
  ["requirements.txt", "Python"],
  ["setup.py", "Python"],
  ["go.mod", "Go"],
  ["Cargo.toml", "Rust"],
  ["Gemfile", "Ruby"],
  ["pom.xml", "Java"],
  ["build.gradle", "Java or Kotlin"],
  ["build.gradle.kts", "Kotlin"],
  ["mix.exs", "Elixir"],
  ["composer.json", "PHP"],
  ["Package.swift", "Swift"],
  ["pubspec.yaml", "Dart"],
];

/** The first stack a marker file names, or null; package.json projects are detected instead. */
export function detectStack(files: RepositoryFiles): string | null {
  if (files.exists("package.json")) {
    return null;
  }
  for (const [file, stack] of STACK_MARKERS) {
    if (files.exists(file)) {
      return stack;
    }
  }
  return null;
}

function runScriptCommand(manager: "pnpm" | "yarn" | "npm", scriptName: string): string {
  if (manager === "npm") {
    return `npm run ${scriptName}`;
  }
  // Always `<manager> run <script>`: the bare `<manager> <script>` form can
  // collide with a manager's own subcommands (`pnpm add`).
  return `${manager} run ${scriptName}`;
}

/**
 * Proposes a command for each of `test`, `lint`, `typecheck`, `build`, and
 * `dev` that `package.json` defines, with the lockfile's package manager. A
 * missing or unparsable `package.json` detects nothing: detection is
 * best-effort (record 08).
 */
export function detect(files: RepositoryFiles): DetectedCommands {
  const packageJsonText = files.readFile("package.json");
  const scripts = parsePackageJsonScripts(packageJsonText);
  if (scripts === null) {
    return { test: null, lint: null, typecheck: null, build: null, dev: null };
  }
  const manager = detectPackageManager(files);
  const result: Record<CommandKey, string | null> = {
    test: null,
    lint: null,
    typecheck: null,
    build: null,
    dev: null,
  };
  for (const key of COMMAND_KEYS) {
    const scriptName = scripts[key];
    if (typeof scriptName === "string") {
      result[key] = runScriptCommand(manager, key);
    }
  }
  return result;
}

function parsePackageJsonScripts(text: string | null): Record<string, unknown> | null {
  if (text === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const scripts = (parsed as Record<string, unknown>).scripts;
    if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) {
      return null;
    }
    return scripts as Record<string, unknown>;
  } catch {
    return null;
  }
}

// A deliberately small reader for record 08's subset.

export interface ProjectFilePreview {
  readonly port: number;
  readonly health_path: string;
}

export interface ProjectFileCommands {
  readonly dev?: string;
  readonly test?: string;
  readonly lint?: string;
  readonly typecheck?: string;
  readonly build?: string;
}

/** Names only (record 08): a repository file says a secret is needed and never which stored value that means. */
export interface ProjectFileSecrets {
  readonly required: readonly string[];
  readonly optional: readonly string[];
  /**
   * Names only the setup step receives, removed before the agent starts.
   * Absent when the file declares none, so a file from before it reads the same.
   */
  readonly setup?: readonly string[];
}

/** The longest setup command a file may give, the supervisor's bound on one command. */
export const MAX_SETUP_COMMAND_BYTES = 4096;

/** A hostile file must not be able to fill the disclosure card. */
export const MAX_DECLARED_SECRETS = MAX_SECRETS;

/** The services a repository may ask for; the image installs each, and starts one only when asked. */
export const PROJECT_SERVICES = ["postgres", "redis"] as const;
export type ProjectService = (typeof PROJECT_SERVICES)[number];

/**
 * How the repository's app is started and when it is ready. `port` is the
 * app's own port on loopback: the app listens on 127.0.0.1, and whatever
 * shows it to the person reaches it there. Nothing here opens a public port.
 */
export interface ProjectFileStart {
  readonly command: string;
  readonly port: number;
  /** Absent means any answer on the port counts as ready. */
  readonly ready_path?: string;
  readonly ready_timeout_seconds?: number;
}

/** The longest a start command waits to be ready, and the default when the file names none. */
export const MAX_READY_TIMEOUT_SECONDS = 600;
export const DEFAULT_READY_TIMEOUT_SECONDS = 120;

/**
 * Ports OnCue's own processes use in the sandbox, which an app may not take:
 * OpenCode's 4096, the one port every other harness's runtime host serves on
 * (4098), the preview relay's 4097 (held by the supervisor on every address),
 * and the services'. The harness's relay and tool ports are chosen by the
 * kernel above this range.
 */
export const RESERVED_APP_PORTS: ReadonlySet<number> = new Set([4096, 4097, 4098, 5432, 6379]);

export interface ProjectFile {
  readonly version?: number;
  readonly services?: readonly ProjectService[];
  readonly start?: ProjectFileStart;
  /** One shell command that installs what the repository needs, run as the agent before it starts. */
  readonly setup?: string;
  readonly commands?: ProjectFileCommands;
  readonly preview?: ProjectFilePreview;
  readonly secrets?: ProjectFileSecrets;
}

export interface ProjectYamlError {
  readonly line: number;
  readonly text: string;
  readonly reason: string;
}

export type ProjectYamlResult =
  | { readonly kind: "ok"; readonly file: ProjectFile }
  | { readonly kind: "error"; readonly error: ProjectYamlError };

const TOP_LEVEL_KEYS = new Set([
  "version",
  "setup",
  "services",
  "start",
  "commands",
  "preview",
  "secrets",
]);
const START_SUBKEYS = new Set(["command", "port", "ready_path", "ready_timeout_seconds"]);
const SECRET_LISTS = new Set(["required", "optional", "setup"]);
const NAME_REFUSALS = {
  malformed: "is not a secret name",
  reserved: "is reserved",
  platform_credential: "is a platform credential",
} as const;
const COMMAND_SUBKEYS = new Set(["dev", "test", "lint", "typecheck", "build"]);
const PREVIEW_SUBKEYS = new Set(["port", "health_path"]);

function fail(line: number, text: string, reason: string): ProjectYamlResult {
  return { kind: "error", error: { line, text, reason } };
}

/** `true` for a blank line or a `#`-prefixed comment. */
function isBlankOrComment(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length === 0 || trimmed.startsWith("#");
}

function indentOf(line: string): number {
  let count = 0;
  for (const char of line) {
    if (char !== " ") {
      break;
    }
    count += 1;
  }
  return count;
}

/** A list item's text before a ` #` comment. Safe only for secret names, which hold neither a space nor a `#`. */
function stripTrailingComment(text: string): string {
  const hash = text.search(/\s#/);
  return hash === -1 ? text : text.slice(0, hash);
}

/**
 * Splits `key: value` at the first colon (an empty value means a nested block
 * follows). Null when the key is empty or holds a space, quote, bracket, or
 * `#`, which the caller rejects.
 */
function splitKeyValue(
  content: string,
): { readonly key: string; readonly rawValue: string } | null {
  const colonIndex = content.indexOf(":");
  if (colonIndex === -1) {
    return null;
  }
  const key = content.slice(0, colonIndex).trim();
  const rest = content.slice(colonIndex + 1);
  if (key.length === 0 || /[\s"'[\]{}#]/.test(key)) {
    return null;
  }
  return { key, rawValue: rest.trim() };
}

/** A bare integer, or a double-quoted / single-quoted / bare string scalar. No flow sequences, no anchors. */
function parseScalar(
  rawValue: string,
):
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "integer"; readonly value: number }
  | null {
  if (rawValue.length === 0) {
    return null;
  }
  if (/^-?\d+$/.test(rawValue)) {
    return { kind: "integer", value: Number.parseInt(rawValue, 10) };
  }
  if (
    rawValue.startsWith("[") ||
    rawValue.startsWith("{") ||
    rawValue.startsWith("&") ||
    rawValue.startsWith("*")
  ) {
    return null;
  }
  if (
    (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) ||
    (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2)
  ) {
    return { kind: "string", value: rawValue.slice(1, -1) };
  }
  if (rawValue.startsWith('"') || rawValue.startsWith("'")) {
    return null;
  }
  return { kind: "string", value: rawValue };
}

/**
 * Reads the subset of YAML record 08's `.oncue/project.yaml` uses: `version`,
 * `setup` (one command), `commands` (dev, test, lint, typecheck, build),
 * `preview` (port, health_path), and `secrets` (`required`, `optional`, and
 * `setup` name lists, the only lists accepted). Anything else (anchors, aliases, flow collections, other
 * lists or keys, multiple documents) is rejected with its line number, never
 * guessed at: the file is untrusted, and a lenient reader is a
 * parser-differential surface.
 */
export function readProjectYaml(text: string): ProjectYamlResult {
  const lines = text.split("\n");
  let version: number | undefined;
  let setup: string | undefined;
  let commands: Record<string, string> | undefined;
  let preview: { port?: number; health_path?: string } | undefined;
  let secrets: { required: string[]; optional: string[]; setup: string[] } | undefined;
  let section: "commands" | "preview" | "secrets" | "services" | "start" | null = null;
  let services: ProjectService[] | undefined;
  let start:
    | { command?: string; port?: number; ready_path?: string; ready_timeout_seconds?: number }
    | undefined;
  /** The open list under `secrets`, and the indentation of the key that opened it. */
  let secretList: {
    readonly key: "required" | "optional" | "setup";
    readonly indent: number;
  } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    if (rawLine === undefined) {
      continue;
    }
    const lineNumber = index + 1;
    if (isBlankOrComment(rawLine)) {
      continue;
    }
    if (rawLine.startsWith("---") || rawLine.startsWith("...")) {
      return fail(lineNumber, rawLine, "multi-document markers are not supported");
    }
    const indent = indentOf(rawLine);
    const content = rawLine.slice(indent);
    if (section === "services" && indent > 0 && content.startsWith("-")) {
      const name = stripTrailingComment(content.slice(1)).trim();
      if (!(PROJECT_SERVICES as readonly string[]).includes(name)) {
        return fail(
          lineNumber,
          rawLine,
          `"${name}" is not a service OnCue offers (postgres, redis)`,
        );
      }
      // biome-ignore lint/style/noNonNullAssertion: services is assigned whenever section === "services"
      const listed = services!;
      if (listed.includes(name as ProjectService)) {
        return fail(lineNumber, rawLine, `"${name}" is listed twice`);
      }
      listed.push(name as ProjectService);
      continue;
    }
    if (section === "secrets" && indent > 0 && content.startsWith("-")) {
      // The one place a list is read: a name under `secrets.required` or
      // `secrets.optional`, indented deeper than the key that opened the list.
      if (secretList === null || indent <= secretList.indent) {
        return fail(
          lineNumber,
          rawLine,
          'a name must sit under "secrets.required" or "secrets.optional"',
        );
      }
      const name = stripTrailingComment(content.slice(1)).trim();
      if (name.length === 0) {
        return fail(lineNumber, rawLine, "a list item needs a name");
      }
      const refusal = refuseSecretName(name);
      if (refusal !== null) {
        return fail(lineNumber, rawLine, `"${name}" ${NAME_REFUSALS[refusal]}`);
      }
      // biome-ignore lint/style/noNonNullAssertion: secrets is assigned whenever section === "secrets"
      const declared = secrets!;
      // A name may be both a setup secret and a runtime one, delivered once
      // in each scope; within either scope it is declared once.
      const twice =
        secretList.key === "setup"
          ? declared.setup.includes(name)
          : declared.required.includes(name) || declared.optional.includes(name);
      if (twice) {
        return fail(lineNumber, rawLine, `"${name}" is declared twice`);
      }
      const distinct = new Set([...declared.required, ...declared.optional, ...declared.setup]);
      if (!distinct.has(name) && distinct.size >= MAX_DECLARED_SECRETS) {
        return fail(lineNumber, rawLine, `at most ${MAX_DECLARED_SECRETS} secrets may be declared`);
      }
      declared[secretList.key].push(name);
      continue;
    }
    if (/^[-*&]/.test(content) || content.includes("<<")) {
      return fail(lineNumber, rawLine, "lists, anchors, and aliases are not supported");
    }
    const split = splitKeyValue(content);
    if (split === null) {
      return fail(lineNumber, rawLine, 'expected a "key: value" line');
    }
    const { key, rawValue } = split;

    if (indent === 0) {
      section = null;
      secretList = null;
      if (!TOP_LEVEL_KEYS.has(key)) {
        return fail(lineNumber, rawLine, `unknown top-level key "${key}"`);
      }
      if (key === "version") {
        const scalar = parseScalar(rawValue);
        if (scalar === null || scalar.kind !== "integer") {
          return fail(lineNumber, rawLine, '"version" must be an integer');
        }
        version = scalar.value;
        continue;
      }
      if (key === "setup") {
        const scalar = parseScalar(rawValue);
        if (scalar === null || scalar.kind !== "string" || scalar.value.trim().length === 0) {
          return fail(lineNumber, rawLine, '"setup" must be one command on one line');
        }
        if (new TextEncoder().encode(scalar.value).length > MAX_SETUP_COMMAND_BYTES) {
          return fail(
            lineNumber,
            rawLine,
            `"setup" may be at most ${MAX_SETUP_COMMAND_BYTES} bytes`,
          );
        }
        setup = scalar.value;
        continue;
      }
      if (rawValue.length > 0) {
        return fail(lineNumber, rawLine, `"${key}" must introduce a nested block, not a scalar`);
      }
      if (key === "commands") {
        commands = {};
        section = "commands";
      } else if (key === "services") {
        services = [];
        section = "services";
      } else if (key === "start") {
        start = {};
        section = "start";
      } else if (key === "secrets") {
        secrets = { required: [], optional: [], setup: [] };
        section = "secrets";
      } else {
        preview = {};
        section = "preview";
      }
      continue;
    }

    // A nested line, exactly one level deep; any deeper nesting, or an
    // indented line with no open section, is rejected.
    if (section === null) {
      return fail(lineNumber, rawLine, "unexpected indentation with no open section");
    }
    if (section === "services") {
      return fail(lineNumber, rawLine, 'expected a "- service" list item');
    }
    if (section === "secrets") {
      if (secretList !== null && indent > secretList.indent) {
        return fail(lineNumber, rawLine, 'expected a "- NAME" list item');
      }
      if (!SECRET_LISTS.has(key)) {
        return fail(lineNumber, rawLine, `unknown key "${key}" under "secrets"`);
      }
      if (rawValue.length > 0) {
        return fail(lineNumber, rawLine, `"secrets.${key}" must introduce a list, not a scalar`);
      }
      secretList = { key: key as "required" | "optional" | "setup", indent };
      continue;
    }
    if (rawValue.length === 0) {
      return fail(lineNumber, rawLine, `"${key}" must have a scalar value`);
    }
    const scalar = parseScalar(rawValue);
    if (scalar === null) {
      return fail(lineNumber, rawLine, `could not read the value for "${key}"`);
    }
    if (section === "start") {
      if (!START_SUBKEYS.has(key)) {
        return fail(lineNumber, rawLine, `unknown key "${key}" under "start"`);
      }
      const refusal = startValueRefusal(key, scalar);
      if (refusal !== null) {
        return fail(lineNumber, rawLine, refusal);
      }
      // biome-ignore lint/style/noNonNullAssertion: start is assigned whenever section === "start"
      Object.assign(start!, { [key]: scalar.value });
      continue;
    }
    if (section === "commands") {
      if (!COMMAND_SUBKEYS.has(key)) {
        return fail(lineNumber, rawLine, `unknown key "${key}" under "commands"`);
      }
      if (scalar.kind !== "string") {
        return fail(lineNumber, rawLine, `"commands.${key}" must be a string`);
      }
      // biome-ignore lint/style/noNonNullAssertion: commands is assigned above whenever section === "commands"
      commands![key] = scalar.value;
      continue;
    }
    if (!PREVIEW_SUBKEYS.has(key)) {
      return fail(lineNumber, rawLine, `unknown key "${key}" under "preview"`);
    }
    if (key === "port") {
      if (scalar.kind !== "integer" || scalar.value < 1024 || scalar.value > 65535) {
        return fail(
          lineNumber,
          rawLine,
          '"preview.port" must be a port from 1024 to 65535, where the app listens on 127.0.0.1',
        );
      }
      if (RESERVED_APP_PORTS.has(scalar.value)) {
        return fail(
          lineNumber,
          rawLine,
          `"preview.port" ${scalar.value} is used by OnCue in the sandbox`,
        );
      }
      // biome-ignore lint/style/noNonNullAssertion: preview is assigned above whenever section === "preview"
      preview!.port = scalar.value;
      continue;
    }
    if (scalar.kind !== "string") {
      return fail(lineNumber, rawLine, '"preview.health_path" must be a string');
    }
    // biome-ignore lint/style/noNonNullAssertion: preview is assigned above whenever section === "preview"
    preview!.health_path = scalar.value;
  }

  if (start !== undefined && (start.command === undefined || start.port === undefined)) {
    return fail(0, "start:", '"start" needs both "command" and "port"');
  }
  const file: ProjectFile = {
    ...(version !== undefined ? { version } : {}),
    ...(setup !== undefined ? { setup } : {}),
    ...(services !== undefined ? { services } : {}),
    ...(start !== undefined ? { start: start as ProjectFileStart } : {}),
    ...(commands !== undefined ? { commands: commands as ProjectFileCommands } : {}),
    ...(secrets !== undefined
      ? {
          secrets: {
            required: secrets.required,
            optional: secrets.optional,
            ...(secrets.setup.length > 0 ? { setup: secrets.setup } : {}),
          },
        }
      : {}),
    ...(preview !== undefined && preview.port !== undefined && preview.health_path !== undefined
      ? { preview: { port: preview.port, health_path: preview.health_path } }
      : {}),
  };
  return { kind: "ok", file };
}

/** Why a `start` value is refused, or null when it is usable. */
function startValueRefusal(
  key: string,
  scalar:
    | { readonly kind: "string"; readonly value: string }
    | { readonly kind: "integer"; readonly value: number },
): string | null {
  switch (key) {
    case "command":
      if (scalar.kind !== "string" || scalar.value.trim().length === 0) {
        return '"start.command" must be one command on one line';
      }
      return new TextEncoder().encode(scalar.value).length > MAX_SETUP_COMMAND_BYTES
        ? `"start.command" may be at most ${MAX_SETUP_COMMAND_BYTES} bytes`
        : null;
    case "port":
      if (scalar.kind !== "integer" || scalar.value < 1024 || scalar.value > 65535) {
        return '"start.port" must be a port from 1024 to 65535, where the app listens on 127.0.0.1';
      }
      return RESERVED_APP_PORTS.has(scalar.value)
        ? `"start.port" ${scalar.value} is used by OnCue in the sandbox`
        : null;
    case "ready_path":
      return scalar.kind === "string" && /^\/[!-~]*$/.test(scalar.value)
        ? null
        : '"start.ready_path" must be a path starting with "/"';
    default:
      return scalar.kind === "integer" &&
        scalar.value >= 1 &&
        scalar.value <= MAX_READY_TIMEOUT_SECONDS
        ? null
        : `"start.ready_timeout_seconds" must be from 1 to ${MAX_READY_TIMEOUT_SECONDS}`;
  }
}

// Precedence: file over detection over platform defaults.

export interface ResolvedCommands {
  readonly dev: Sourced<string | null>;
  readonly test: Sourced<string | null>;
  readonly lint: Sourced<string | null>;
  readonly typecheck: Sourced<string | null>;
  readonly build: Sourced<string | null>;
}

export interface ResolvedDefinition {
  readonly commands: ResolvedCommands;
  readonly preview: Sourced<ProjectFilePreview | null>;
  /**
   * What runs as the agent after the clone and before the harness starts.
   * Absent on a definition from before setup existed, which ran none.
   */
  readonly setup?: Sourced<string | null>;
  /** The services the file asks for; absent on a definition from before them, which asked for none. */
  readonly services?: readonly ProjectService[];
  /** How the app starts, from the file alone; never detected. */
  readonly start?: ProjectFileStart | null;
  /** The stack the clone's marker files name (`detectStack`); absent on a definition from before it. */
  readonly stack?: string | null;
}

/**
 * The install commands a detected setup may run: the image installs npm and
 * pnpm (`PNPM_VERSION` in `services/sandbox-controller/images.py`) and no yarn,
 * so a yarn lockfile's install would only fail at every start.
 */
const SETUP_INSTALLS: ReadonlySet<string> = new Set([
  INSTALL_COMMAND_BY_MANAGER.pnpm,
  INSTALL_COMMAND_BY_MANAGER.npm,
]);

/**
 * The file's `setup`, else the lockfile's install when the image has its
 * package manager, else none.
 */
export function resolveSetup(
  file: ProjectFile | null,
  install: InstallStep | null,
): Sourced<string | null> {
  if (file?.setup !== undefined) {
    return sourced<string | null>(file.setup, "repository_file");
  }
  if (install !== null && SETUP_INSTALLS.has(install.command)) {
    return sourced<string | null>(install.command, "detected");
  }
  return sourced<string | null>(null, "platform_default");
}

const PLATFORM_DEFAULTS: DetectedCommands = {
  test: null,
  lint: null,
  typecheck: null,
  build: null,
  dev: null,
};

function resolveCommand(
  key: CommandKey,
  detected: DetectedCommands,
  file: ProjectFile | null,
): Sourced<string | null> {
  const fromFile = file?.commands?.[key];
  if (typeof fromFile === "string") {
    return sourced(fromFile, "repository_file");
  }
  const fromDetection = detected[key];
  if (fromDetection !== null) {
    return sourced(fromDetection, "detected");
  }
  return sourced(PLATFORM_DEFAULTS[key], "platform_default");
}

/**
 * Layers `.oncue/project.yaml` over `detect`'s proposal over the platform
 * default (`null`, no command), per record 08. Every field carries the layer
 * that answered it.
 */
export function resolve(
  detected: DetectedCommands,
  file: ProjectFile | null,
  install: InstallStep | null = null,
): ResolvedDefinition {
  return {
    setup: resolveSetup(file, install),
    services: file?.services ?? [],
    start: file?.start ?? null,
    commands: {
      dev: resolveCommand("dev", detected, file),
      test: resolveCommand("test", detected, file),
      lint: resolveCommand("lint", detected, file),
      typecheck: resolveCommand("typecheck", detected, file),
      build: resolveCommand("build", detected, file),
    },
    preview:
      file?.preview !== undefined
        ? sourced<ProjectFilePreview | null>(file.preview, "repository_file")
        : sourced<ProjectFilePreview | null>(null, "platform_default"),
  };
}

export const PROJECT_FILE_PATH = ".oncue/project.yaml";

const SOURCE_LABEL: Readonly<Record<ConfigurationSource, string>> = {
  platform_default: "platform default",
  detected: "detected",
  repository_file: PROJECT_FILE_PATH,
};

export const DESCRIBED_COMMAND_MAX_CHARS = 200;

/** The file is the repository's, so its text is bounded before it enters the session's committed output. */
export function clipCommand(command: string): string {
  return command.length > DESCRIBED_COMMAND_MAX_CHARS
    ? `${command.slice(0, DESCRIBED_COMMAND_MAX_CHARS)}…`
    : command;
}

/**
 * One line per resolved command with the layer that answered it, for the
 * bridge's log and the session's output; a preview is named when declared.
 */
export function describeDefinition(definition: ResolvedDefinition): string {
  const parts: string[] = [];
  const setup = definition.setup;
  if (setup !== undefined && setup.value !== null) {
    parts.push(`setup = ${clipCommand(setup.value)} (${SOURCE_LABEL[setup.source]})`);
  }
  if (definition.services !== undefined && definition.services.length > 0) {
    parts.push(`services = ${definition.services.join(", ")} (${PROJECT_FILE_PATH})`);
  }
  if (definition.start !== undefined && definition.start !== null) {
    parts.push(
      `start = ${clipCommand(definition.start.command)} on 127.0.0.1:${definition.start.port} (${PROJECT_FILE_PATH})`,
    );
  }
  for (const key of COMMAND_KEYS) {
    const command = definition.commands[key];
    if (command.value !== null) {
      parts.push(`${key} = ${clipCommand(command.value)} (${SOURCE_LABEL[command.source]})`);
    }
  }
  const preview = definition.preview.value;
  if (preview !== null) {
    parts.push(
      `preview on port ${preview.port} at ${preview.health_path} (${SOURCE_LABEL[definition.preview.source]})`,
    );
  }
  return parts.length === 0
    ? "environment definition: no commands resolved"
    : `environment definition: ${parts.join("; ")}`;
}
