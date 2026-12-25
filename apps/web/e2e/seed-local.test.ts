// @vitest-environment node
/**
 * The live seed's model connections: the Anthropic key always, and an OpenAI
 * key as a second connection when one is named. Each is sealed under its own
 * row's context, and neither key's text reaches a statement.
 */

import { describe, expect, it } from "vitest";
import { DOUBLE_MODAL_PAIR, seedStatements } from "../scripts/seed-local";
import { deriveWorkspaceId } from "../worker/auth/register";
import { deriveKeyring, openCredential } from "../worker/broker/envelope";

const KEYRING_SECRET = `1:${Buffer.alloc(32, 7).toString("base64url")}`;
const SUBJECT = "user_seed_test";
const ANTHROPIC_KEY = "test-anthropic-key-not-a-real-one";
const OPENAI_KEY = "test-openai-key-not-a-real-one";

async function statementsFor(live?: { modelKey: string; openaiKey?: string }): Promise<string[]> {
  return await seedStatements({
    subject: SUBJECT,
    keyringSecret: KEYRING_SECRET,
    modalPair: DOUBLE_MODAL_PAIR,
    modalWorkspaceName: "oncue-local-double",
    ...(live === undefined ? {} : { live }),
  });
}

/** The `model_connection` inserts, as [connection id, provider, sealed credential]. */
function modelConnections(statements: readonly string[]): [string, string, string][] {
  return statements.flatMap((statement) => {
    const match =
      /INSERT INTO model_connection[\s\S]*?VALUES \('([^']+)', '[^']+', '([^']+)', 'api_key', '([^']+)'/.exec(
        statement,
      );
    return match === null ? [] : [[match[1], match[2], match[3]] as [string, string, string]];
  });
}

describe("the local seed's model connections", () => {
  it("writes the Anthropic connection alone when no OpenAI key is named", async () => {
    for (const live of [undefined, { modelKey: ANTHROPIC_KEY }]) {
      const rows = modelConnections(await statementsFor(live));
      expect(rows.map(([, provider]) => provider)).toEqual(["anthropic"]);
    }
  });

  it("writes an OpenAI connection beside it when one is named, each sealed under its own row", async () => {
    const statements = await statementsFor({ modelKey: ANTHROPIC_KEY, openaiKey: OPENAI_KEY });
    const rows = modelConnections(statements);
    expect(rows.map(([, provider]) => provider)).toEqual(["anthropic", "openai"]);
    const workspaceId = await deriveWorkspaceId(SUBJECT);
    const [anthropic, openai] = rows as [[string, string, string], [string, string, string]];
    expect(anthropic[0]).toBe(`mc_seed_${workspaceId.slice(4, 12)}`);
    expect(openai[0]).toBe(`mc_seed_openai_${workspaceId.slice(4, 12)}`);

    const keyring = await deriveKeyring(KEYRING_SECRET, "credential");
    if (keyring.kind !== "ok") {
      throw new Error("the test keyring did not derive");
    }
    expect(
      await openCredential(
        keyring.keyring,
        { connectionId: openai[0], workspaceId, provider: "openai" },
        openai[2],
      ),
    ).toEqual({ kind: "ok", plaintext: OPENAI_KEY });
    // Sealed for its own row: the Anthropic row's context cannot open it.
    expect(
      await openCredential(
        keyring.keyring,
        { connectionId: anthropic[0], workspaceId, provider: "anthropic" },
        openai[2],
      ),
    ).toEqual({ kind: "tampered" });
  });

  it("puts neither key's text in any statement", async () => {
    const text = (await statementsFor({ modelKey: ANTHROPIC_KEY, openaiKey: OPENAI_KEY })).join(
      "\n",
    );
    expect(text).not.toContain(ANTHROPIC_KEY);
    expect(text).not.toContain(OPENAI_KEY);
  });
});
