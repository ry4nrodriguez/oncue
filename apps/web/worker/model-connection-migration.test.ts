// Migration 0032 rebuilds `model_connection` to widen its provider CHECK. It
// must carry every existing row across unchanged, sealed envelope included,
// so this applies the migration's own statements again over seeded rows and
// compares every column before and after.

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import MIGRATION_0032 from "../migrations/0032_model_connection_providers.sql?raw";

const NOW = "2026-12-03T00:00:00.000Z";

/** The migration's statements, without its comments, in order. */
function statements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
}

const ALL_COLUMNS =
  "connection_id, workspace_id, provider, auth_type, credential_reference, status, provider_account_hint, expires_at, last_validated_at, created_at, updated_at";

describe("migration 0032: model_connection rebuilt with a provider format", () => {
  it("carries every row and column across unchanged, and keeps the workspace index", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user (id, status, created_at, updated_at) VALUES ('usr_m32', 'active', ?, ?)",
      ).bind(NOW, NOW),
      env.DB.prepare(
        "INSERT INTO workspace (id, owner_user_id, kind, created_at, updated_at) VALUES ('ws_m32', 'usr_m32', 'private', ?, ?)",
      ).bind(NOW, NOW),
    ]);
    const rows: [string, string, string, string | null, string | null, string | null][] = [
      ["mc_m32_a", "anthropic", "active", "...abcd", null, NOW],
      ["mc_m32_b", "openai", "revoked", null, "2026-12-31T00:00:00.000Z", null],
      ["mc_m32_c", "openai", "attention_required", "...wxyz", null, NOW],
    ];
    await env.DB.batch(
      rows.map(([id, provider, status, hint, expires, validated]) =>
        env.DB.prepare(
          `INSERT INTO model_connection (${ALL_COLUMNS}) VALUES (?, 'ws_m32', ?, 'api_key', ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(id, provider, `sealed-envelope-${id}`, status, hint, expires, validated, NOW, NOW),
      ),
    );
    const read = async () =>
      (
        await env.DB.prepare(
          `SELECT ${ALL_COLUMNS} FROM model_connection WHERE workspace_id = 'ws_m32' ORDER BY connection_id`,
        ).all()
      ).results;
    const before = await read();
    expect(before).toHaveLength(3);

    await env.DB.batch(statements(MIGRATION_0032).map((statement) => env.DB.prepare(statement)));

    expect(await read()).toEqual(before);
    const index = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'model_connection'",
    ).all<{ name: string }>();
    expect(index.results.map((row) => row.name)).toContain("idx_model_connection_workspace_status");
    // The new CHECK takes a later provider and refuses a malformed name.
    await env.DB.prepare(
      `INSERT INTO model_connection (${ALL_COLUMNS}) VALUES ('mc_m32_g', 'ws_m32', 'google', 'api_key', 'x', 'active', NULL, NULL, NULL, ?, ?)`,
    )
      .bind(NOW, NOW)
      .run();
    await expect(
      env.DB.prepare(
        `INSERT INTO model_connection (${ALL_COLUMNS}) VALUES ('mc_m32_bad', 'ws_m32', 'Not A Name', 'api_key', 'x', 'active', NULL, NULL, NULL, ?, ?)`,
      )
        .bind(NOW, NOW)
        .run(),
    ).rejects.toThrow();
  });
});
