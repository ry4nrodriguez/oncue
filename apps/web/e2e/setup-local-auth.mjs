#!/usr/bin/env node
/**
 * Configures the local dev server for the doubles and the e2e tests. The app
 * has no Clerk bypass, so this points the local Worker at a public key whose
 * private half lives only on this machine, and tests sign real tokens.
 *
 * It writes `apps/web/.dev.vars.lane` and composes `apps/web/.dev.vars` from it
 * (`scripts/dev-vars.mjs`); it never touches `apps/web/.dev.vars.real`. The
 * Clerk pair is regenerated each run; keys that seal or sign stored rows are
 * reused so those rows stay openable.
 *
 * The double origins it writes are the slot's (`scripts/dev-ports.mjs`), so
 * run it with the same `ONCUE_PORT_SLOT` as the dev server and the tests.
 *
 * Usage: ONCUE_PORT_SLOT=N node e2e/setup-local-auth.mjs [subject]
 * Then restart the dev server so it reads the new values.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { originsFor, slotPorts, slotPortsOrExit } from "../../../scripts/dev-ports.mjs";
import { machineRuntimes } from "../../../scripts/dev-runtimes.mjs";
import { composeDevVars, LANE_VARS, readVars, writeVars } from "../../../scripts/dev-vars.mjs";

export const LANE_SUBJECT = "user_lane";
/** A second allowlisted subject whose workspace `e2e/walkthrough.spec.ts` empties and walks through setup. */
export const WALKTHROUGH_SUBJECT = "user_walkthrough";
/**
 * The subject `pnpm dev` seeds and signs in. Not `user_lane`, whose workspace
 * several tests assume holds no model connection.
 */
export const DEV_SUBJECT = "user_dev";
/**
 * The broker tests' own subject. They leave a model connection behind, which
 * would make sessions naming no connection fail with `connection_required`.
 */
export const BROKER_SUBJECT = "user_broker";
/**
 * The notifications lane's own subject. It counts the tab's badge and the
 * pushes its workspace gets, which another lane's session in a shared
 * workspace would change.
 */
export const NOTIFICATIONS_SUBJECT = "user_notifications";

/**
 * Where the Worker finds the doubles on a slot: the same origins the double
 * servers listen on, from the same module.
 *
 * @param {import("../../../scripts/dev-ports.d.mts").SlotPorts} ports
 */
export function laneOriginVars(ports) {
  const origins = originsFor(ports);
  return {
    ONCUE_PROVIDER_DOUBLE_ORIGIN: origins.provider,
    ONCUE_GITHUB_API_ORIGIN: origins.github,
    ONCUE_SANDBOX_CONTROLLER_ORIGIN: origins.controller,
    ONCUE_NOTION_DOUBLE_ORIGIN: origins.notion,
  };
}
/** Long enough that no other test's session stops mid-assertion, short enough for the walkthrough to wait out. */
export const LANE_IDLE_ALARM_SECONDS = 45;
/**
 * Record 17's settle delay on the local stack, so the notifications project
 * sees a push a couple of seconds after a question rather than fifteen.
 */
export const LANE_NOTIFY_SETTLE_SECONDS = 2;
/**
 * How long a run waits on a card before its sandbox stops, ten minutes
 * shortened so a test can watch a waiting run park. Local only, as above.
 */
export const LANE_APPROVAL_HOLD_SECONDS = 30;

function pemLine(pem) {
  // The PEM is written in double quotes because a bare `\n` in a dotenv file
  // stays two characters. Quoted, the parser expands it, and the Worker gets
  // a key with real line breaks rather than one that fails to import and
  // reads as every request being unauthenticated.
  return `"${pem.replaceAll("\n", "\\n")}"`;
}

/**
 * Generates (or refreshes) `.dev.vars.lane` and returns its entries.
 *
 * The origin overrides keep every test off real services: without
 * ONCUE_PROVIDER_DOUBLE_ORIGIN, adding a key would validate it against the real
 * provider. ONCUE_GITHUB_API_ORIGIN and ONCUE_SANDBOX_CONTROLLER_ORIGIN point at
 * the GitHub and controller doubles; the GitHub App values are throwaway.
 * `pnpm controller` serves the real controller on the same port and token.
 */
export function writeLaneVars(subject = LANE_SUBJECT, ports = slotPorts()) {
  const existing = readVars(LANE_VARS);
  const origins = laneOriginVars(ports);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "jwk" },
  });
  const managed = new Map([
    ["CLERK_JWT_KEY", pemLine(publicKey)],
    [
      "ONCUE_USER_ALLOWLIST",
      `${subject},${WALKTHROUGH_SUBJECT},${DEV_SUBJECT},${BROKER_SUBJECT},${NOTIFICATIONS_SUBJECT}`,
    ],
    ["ONCUE_LANE_SIGNING_JWK", JSON.stringify(privateKey)],
    ["ONCUE_LANE_SUBJECT", subject],
    ["ONCUE_PROVIDER_DOUBLE_ORIGIN", origins.ONCUE_PROVIDER_DOUBLE_ORIGIN],
    [
      "ONCUE_BROKER_KEYRING",
      existing.get("ONCUE_BROKER_KEYRING") ?? `1:${randomBytes(32).toString("base64url")}`,
    ],
    ["ONCUE_GITHUB_API_ORIGIN", origins.ONCUE_GITHUB_API_ORIGIN],
    ["ONCUE_GITHUB_APP_ID", "1"],
    ["ONCUE_GITHUB_APP_SLUG", "oncue-local"],
    ["ONCUE_GITHUB_CLIENT_ID", "Iv1.oncuelane000000"],
    [
      "ONCUE_GITHUB_CLIENT_SECRET",
      existing.get("ONCUE_GITHUB_CLIENT_SECRET") ?? randomBytes(20).toString("hex"),
    ],
    [
      "ONCUE_GITHUB_WEBHOOK_SECRET",
      existing.get("ONCUE_GITHUB_WEBHOOK_SECRET") ?? randomBytes(20).toString("hex"),
    ],
    // Double-quoted like CLERK_JWT_KEY. Reused if present so minted
    // installation tokens stay valid across runs.
    [
      "ONCUE_GITHUB_APP_PRIVATE_KEY",
      existing.get("ONCUE_GITHUB_APP_PRIVATE_KEY") ??
        pemLine(
          generateKeyPairSync("rsa", {
            modulusLength: 2048,
            publicKeyEncoding: { type: "spki", format: "pem" },
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
          }).privateKey,
        ),
    ],
    ["ONCUE_SANDBOX_CONTROLLER_ORIGIN", origins.ONCUE_SANDBOX_CONTROLLER_ORIGIN],
    // Notion's sign-in and tools go to the Notion double; nothing here reaches Notion.
    ["ONCUE_CONNECTIONS", "notion"],
    ["ONCUE_NOTION_DOUBLE_ORIGIN", origins.ONCUE_NOTION_DOUBLE_ORIGIN],
    // Record 11's idle stop, shortened so the walkthrough can watch a session
    // checkpoint, stop, and resume. A hosted Worker ignores it.
    ["ONCUE_IDLE_ALARM_SECONDS", String(LANE_IDLE_ALARM_SECONDS)],
    ["ONCUE_APPROVAL_HOLD_SECONDS", String(LANE_APPROVAL_HOLD_SECONDS)],
    [
      "ONCUE_SANDBOX_CONTROLLER_TOKEN",
      existing.get("ONCUE_SANDBOX_CONTROLLER_TOKEN") ?? randomBytes(24).toString("base64url"),
    ],
    // Web Push (record 17): a throwaway VAPID key pair as the P-256 private
    // JWK the Worker reads. Reused if present, because a browser's
    // subscription is tied to the key it was made under.
    [
      "ONCUE_VAPID_PRIVATE_KEY",
      existing.get("ONCUE_VAPID_PRIVATE_KEY") ??
        JSON.stringify(
          generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
            format: "jwk",
          }),
        ),
    ],
    ["ONCUE_NOTIFY_SETTLE_SECONDS", String(LANE_NOTIFY_SETTLE_SECONDS)],
  ]);
  // A harness besides OpenCode is offered only where its binary on this
  // machine is named (`ONCUE_DEV_CODEX_BIN` for the Codex walkthrough, and the
  // like). Otherwise OpenCode alone, with no harness control.
  const runtimes = machineRuntimes(process.env);
  if (runtimes.length > 1) {
    managed.set("ONCUE_RUNTIME_ALLOWLIST", runtimes.join(","));
  }
  writeVars(LANE_VARS, managed);
  return managed;
}

// Imported by `scripts/dev.mjs` as a module; only a direct invocation writes.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const subject = process.argv[2] ?? LANE_SUBJECT;
  const ports = slotPortsOrExit("setup-local-auth");
  writeLaneVars(subject, ports);
  composeDevVars("lane");
  console.log(
    `[setup-local-auth] wrote a fresh local Clerk key pair for subject "${subject}" to apps/web/.dev.vars.lane and composed apps/web/.dev.vars from it for port slot ${ports.slot} (app on ${ports.app}); restart the dev server`,
  );
  console.log(
    "[setup-local-auth] this points local Clerk at a throwaway key pair, so signing in with a real Clerk account will not work until `pnpm dev:real` composes .dev.vars from apps/web/.dev.vars.real again.",
  );
}
