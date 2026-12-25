import { SANDBOX_STATES } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { sandboxIsLive } from "./sandbox-live";

describe("sandboxIsLive", () => {
  it("counts no sandbox, and a stopped, failed, or replaced one, as not live", () => {
    expect(sandboxIsLive(null)).toBe(false);
    const live = SANDBOX_STATES.filter((state) => sandboxIsLive(state));
    expect(live).toEqual([
      "requested",
      "provisioning",
      "ready",
      "attached",
      "active",
      "idle",
      "checkpointing",
    ]);
  });
});
