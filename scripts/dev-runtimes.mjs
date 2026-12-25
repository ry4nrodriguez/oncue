/**
 * Which harnesses a local development stack offers (`ONCUE_RUNTIME_ALLOWLIST`
 * in the composed `.dev.vars`). A deployment's allowlist is its operator's and
 * is never composed here; unset there, it still means OpenCode alone
 * (`apps/web/worker/runtime/resolve.ts`).
 *
 * Two kinds of local stack:
 *
 *   "image"    sessions run in real sandboxes built from the image, so the
 *              harnesses it installs are offered: the open-source three, and
 *              each proprietary one `ONCUE_SANDBOX_HARNESSES` names, the
 *              setting `pnpm controller` builds the image with (record 02).
 *   "machine"  the controller double runs the harness from this machine, so a
 *              harness is offered only when its binary is named: OpenCode
 *              always (the double needs one to start any session), and each
 *              other by its own variable below.
 *
 * An `ONCUE_RUNTIME_ALLOWLIST` in the environment wins over both, and for a
 * composition read from `.dev.vars.real`, so does one written in that file.
 */

/**
 * Every harness the image can install, in the catalog's order: the definitions
 * in `packages/protocol/src/harnesses/` marked `inImage`. Plain JavaScript
 * cannot import them, so `apps/web/scripts/dev-runtimes.test.mjs` holds the
 * two equal, and the ones installed without being named with `installedByDefault`.
 */
export const IMAGE_RUNTIMES = ["opencode", "codex", "pi", "claude", "antigravity"];
export const DEFAULT_IMAGE_RUNTIMES = ["opencode", "codex", "pi"];

/**
 * The harnesses the image installs for `ONCUE_SANDBOX_HARNESSES`, read as the
 * controller reads it (`parse_sandbox_harnesses` in
 * `services/sandbox-controller/images.py`), refusing a name it would refuse.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function imageRuntimes(env = process.env) {
  const named = new Set(
    (env.ONCUE_SANDBOX_HARNESSES ?? "")
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0),
  );
  if (named.has("all")) {
    if (named.size > 1) {
      throw new Error("ONCUE_SANDBOX_HARNESSES is `all` or a list of harnesses, not both");
    }
    return [...IMAGE_RUNTIMES];
  }
  const unknown = [...named].filter((id) => !IMAGE_RUNTIMES.includes(id)).sort();
  if (unknown.length > 0) {
    throw new Error(`ONCUE_SANDBOX_HARNESSES names an unknown harness: ${unknown.join(", ")}`);
  }
  return IMAGE_RUNTIMES.filter((id) => DEFAULT_IMAGE_RUNTIMES.includes(id) || named.has(id));
}

/** The variable naming each harness's binary on this machine (`localBinaryVariable`), which the controller double passes to the bridge. */
export const LOCAL_RUNTIME_BINARIES = {
  codex: "ONCUE_DEV_CODEX_BIN",
  pi: "ONCUE_DEV_PI_BIN",
  claude: "ONCUE_DEV_CLAUDE_BIN",
  antigravity: "ONCUE_DEV_ANTIGRAVITY_BIN",
};

/**
 * The variable naming a `chrome-headless-shell` on this machine for the
 * agent's browser, which the controller double passes to the bridge. Unnamed,
 * the bridge offers no browser tools, as in an image without one.
 */
export const LOCAL_BROWSER_BINARY = "ONCUE_DEV_CHROMIUM_BIN";

function named(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * The harnesses this machine can run for the controller double.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function machineRuntimes(env = process.env) {
  return IMAGE_RUNTIMES.filter((id) => id === "opencode" || named(env[LOCAL_RUNTIME_BINARIES[id]]));
}

/**
 * The binaries named on this machine, harnesses and the agent's browser, as
 * the variables the bridge reads them from, for the controller double to hand on.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function localRuntimeBinaries(env = process.env) {
  return Object.fromEntries(
    [...Object.values(LOCAL_RUNTIME_BINARIES), LOCAL_BROWSER_BINARY]
      .filter((name) => named(env[name]))
      .map((name) => [name, env[name]]),
  );
}

/**
 * The allowlist a local stack is composed with.
 *
 * @param {"image" | "machine"} kind
 * @param {Record<string, string | undefined>} env
 * @param {string | undefined} written what the composition's own source file names, if it names one
 * @returns {string}
 */
export function localRuntimeAllowlist(kind, env = process.env, written = undefined) {
  if (named(env.ONCUE_RUNTIME_ALLOWLIST)) {
    return env.ONCUE_RUNTIME_ALLOWLIST.trim();
  }
  if (named(written)) {
    return written.trim();
  }
  return (kind === "image" ? imageRuntimes(env) : machineRuntimes(env)).join(",");
}

/**
 * The outside tool connections a stack with a real control plane offers
 * (`ONCUE_CONNECTIONS`): Notion, the one provider OnCue has, unless the
 * environment or the composition's own file names a list. A blank value turns
 * them off. A deployment's setting is its operator's and is never composed here.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string | undefined} written what the composition's own source file names, if it names one
 * @returns {string}
 */
export function localConnections(env = process.env, written = undefined) {
  if (env.ONCUE_CONNECTIONS !== undefined) {
    return env.ONCUE_CONNECTIONS.trim();
  }
  if (written !== undefined) {
    return written.trim();
  }
  return "notion";
}

/**
 * The one Anthropic model a live sitting runs on unless whoever pays widens the
 * list. Whoever starts the session sets it to low effort.
 */
export const LIVE_MODEL = "claude-sonnet-5";

/**
 * The models a live local stack may start a session on (`ONCUE_MODEL_ALLOWLIST`):
 * Sonnet 5 alone, the cost guard, and `gpt-6-luna` beside it only when an
 * OpenAI key is named for the run, so a harness that needs an OpenAI model can
 * run. The list names models, not effort levels: it cannot hold a run to low
 * effort, which stays with whoever starts the session.
 *
 * `ONCUE_LIVE_MODELS` widens it for a sitting whoever pays has authorized:
 * `all` leaves the list blank, which the Worker reads as every catalog model
 * (`worker/broker/model-guard.ts`); any other value is used as the list.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{ models: string, openaiKeyService: string | null }}
 */
export function liveModels(env = process.env) {
  const service = named(env.ONCUE_LIVE_OPENAI_KEY_SERVICE)
    ? env.ONCUE_LIVE_OPENAI_KEY_SERVICE.trim()
    : null;
  const guarded = service === null ? LIVE_MODEL : `${LIVE_MODEL},gpt-6-luna`;
  const sitting = named(env.ONCUE_LIVE_MODELS) ? env.ONCUE_LIVE_MODELS.trim() : null;
  return {
    models: sitting === null ? guarded : sitting === "all" ? "" : sitting,
    openaiKeyService: service,
  };
}
