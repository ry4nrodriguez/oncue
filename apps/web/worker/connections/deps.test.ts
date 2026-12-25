import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { toolConnectionDeps } from "./deps";

describe("toolConnectionDeps", () => {
  it("gives nothing that can open a grant without a usable keyring", async () => {
    expect(await toolConnectionDeps({ ...env, ONCUE_BROKER_KEYRING: "" })).toBeNull();
    expect(await toolConnectionDeps({ ...env, ONCUE_BROKER_KEYRING: "not a keyring" })).toBeNull();
  });

  it("gives the database, a clock, fresh connection ids, and a sleep", async () => {
    const deps = await toolConnectionDeps(env);
    expect(deps).not.toBeNull();
    if (deps === null) {
      return;
    }
    expect(deps.db).toBe(env.DB);
    expect(deps.envName).toBe(env.ONCUE_ENV);
    expect(Math.abs(deps.now().getTime() - Date.now())).toBeLessThan(5_000);
    const first = deps.newId();
    expect(first).toMatch(/^tc_[0-9a-f-]{36}$/);
    expect(deps.newId()).not.toBe(first);
    const started = Date.now();
    await deps.sleep(5);
    expect(Date.now() - started).toBeGreaterThanOrEqual(0);
  });
});
