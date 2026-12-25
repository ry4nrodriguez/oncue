// Makes a deployment's Web Push (VAPID) key pair (record 17) and writes the
// private JWK to standard output only, so it can go straight into a secret
// without being shown:
//
//   pnpm --silent vapid:key | ONCUE_ENV=hosted pnpm wrangler:hosted secret put ONCUE_VAPID_PRIVATE_KEY
//
// Replacing the key ends every browser's subscription; each must be turned on
// again from Settings.

import { generateKeyPairSync } from "node:crypto";

if (process.stdout.isTTY) {
  console.error(
    "[vapid-key] refusing to print a private key to a terminal; pipe it into `wrangler secret put ONCUE_VAPID_PRIVATE_KEY`.",
  );
  process.exit(1);
}
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
process.stdout.write(JSON.stringify(privateKey.export({ format: "jwk" })));
