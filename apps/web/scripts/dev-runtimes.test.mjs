// @vitest-environment node
// Which harnesses a local stack offers, and which models a live one may run:
// `scripts/dev-runtimes.mjs`, tested here beside the other root-script tests.
import { HARNESS_DEFINITIONS, RUNTIME_CATALOG, RUNTIME_IDS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMAGE_RUNTIMES,
  IMAGE_RUNTIMES,
  imageRuntimes,
  LOCAL_RUNTIME_BINARIES,
  liveModels,
  localConnections,
  localRuntimeAllowlist,
  localRuntimeBinaries,
  machineRuntimes,
} from "../../../scripts/dev-runtimes.mjs";
import { allowedModels } from "../worker/broker/model-guard";
import { allowedRuntimes } from "../worker/runtime/resolve";

describe("the harnesses a local stack offers", () => {
  it("lists every harness the image can install, in the catalog's order", () => {
    expect(IMAGE_RUNTIMES).toEqual(RUNTIME_IDS.filter((id) => RUNTIME_CATALOG[id].inImage));
    expect(DEFAULT_IMAGE_RUNTIMES).toEqual(
      RUNTIME_IDS.filter((id) => RUNTIME_CATALOG[id].installedByDefault),
    );
    // Each installed harness but OpenCode has the variable its definition names
    // for its binary on this machine.
    expect(LOCAL_RUNTIME_BINARIES).toEqual(
      Object.fromEntries(
        IMAGE_RUNTIMES.filter((id) => id !== "opencode").map((id) => [
          id,
          HARNESS_DEFINITIONS[id].localBinaryVariable,
        ]),
      ),
    );
  });

  it("offers the harnesses the image installs where sessions run in real sandboxes", () => {
    const list = localRuntimeAllowlist("image", {});
    expect(list).toBe("opencode,codex,pi");
    expect(allowedRuntimes(list)).toEqual(
      RUNTIME_IDS.filter((id) => RUNTIME_CATALOG[id].installedByDefault),
    );
    const all = localRuntimeAllowlist("image", { ONCUE_SANDBOX_HARNESSES: "all" });
    expect(all).toBe("opencode,codex,pi,claude,antigravity");
    // The Worker reads the same five out of it: every harness the image can install.
    expect(allowedRuntimes(all)).toEqual(RUNTIME_IDS.filter((id) => RUNTIME_CATALOG[id].inImage));
    expect(
      localRuntimeAllowlist("image", { ONCUE_SANDBOX_HARNESSES: " Antigravity, claude " }),
    ).toBe("opencode,codex,pi,claude,antigravity");
  });

  it("reads the image's harnesses as the controller does, refusing what it refuses", () => {
    expect(imageRuntimes({ ONCUE_SANDBOX_HARNESSES: " , " })).toEqual(DEFAULT_IMAGE_RUNTIMES);
    expect(imageRuntimes({ ONCUE_SANDBOX_HARNESSES: "pi,codex" })).toEqual(DEFAULT_IMAGE_RUNTIMES);
    expect(() => imageRuntimes({ ONCUE_SANDBOX_HARNESSES: "claude,cursor" })).toThrow(
      "ONCUE_SANDBOX_HARNESSES names an unknown harness: cursor",
    );
    expect(() => imageRuntimes({ ONCUE_SANDBOX_HARNESSES: "all,claude" })).toThrow(
      "ONCUE_SANDBOX_HARNESSES is `all` or a list of harnesses, not both",
    );
  });

  it("offers OpenCode alone on this machine, and each other harness whose binary is named", () => {
    expect(machineRuntimes({})).toEqual(["opencode"]);
    expect(localRuntimeAllowlist("machine", {})).toBe("opencode");
    expect(
      localRuntimeAllowlist("machine", {
        ONCUE_DEV_CLAUDE_BIN: "/bins/claude",
        ONCUE_DEV_CODEX_BIN: "/bins/codex",
      }),
    ).toBe("opencode,codex,claude");
    expect(machineRuntimes({ ONCUE_DEV_PI_BIN: "/bins/pi" })).toEqual(["opencode", "pi"]);
    // An empty or blank name is no binary.
    expect(machineRuntimes({ ONCUE_DEV_PI_BIN: "", ONCUE_DEV_CODEX_BIN: "  " })).toEqual([
      "opencode",
    ]);
  });

  it("hands the controller double exactly the binaries that are named", () => {
    expect(localRuntimeBinaries({})).toEqual({});
    expect(
      localRuntimeBinaries({
        ONCUE_DEV_PI_BIN: "/bins/pi",
        ONCUE_DEV_CLAUDE_BIN: "/bins/claude",
        ONCUE_DEV_CODEX_BIN: "",
        PATH: "/usr/bin",
      }),
    ).toEqual({ ONCUE_DEV_PI_BIN: "/bins/pi", ONCUE_DEV_CLAUDE_BIN: "/bins/claude" });
    // The agent's browser is handed on too, but is no harness.
    const browser = { ONCUE_DEV_CHROMIUM_BIN: "/bins/chrome-headless-shell" };
    expect(localRuntimeBinaries(browser)).toEqual(browser);
    expect(localRuntimeBinaries({ ONCUE_DEV_CHROMIUM_BIN: " " })).toEqual({});
    expect(machineRuntimes(browser)).toEqual(["opencode"]);
  });

  it("lets a list in the environment win, then one the composition's own file names", () => {
    const env = { ONCUE_RUNTIME_ALLOWLIST: " opencode,pi " };
    expect(localRuntimeAllowlist("image", env, "opencode")).toBe("opencode,pi");
    expect(localRuntimeAllowlist("machine", env)).toBe("opencode,pi");
    expect(localRuntimeAllowlist("image", {}, "opencode,codex")).toBe("opencode,codex");
    // Blank is not a list.
    expect(localRuntimeAllowlist("image", { ONCUE_RUNTIME_ALLOWLIST: " " }, "")).toBe(
      "opencode,codex,pi",
    );
  });
});

describe("the models a live local stack may run", () => {
  it("allows Sonnet 4.5 alone unless an OpenAI key is named for the run", () => {
    expect(liveModels({})).toEqual({
      models: "claude-sonnet-5",
      openaiKeyService: null,
    });
    expect(liveModels({ ONCUE_LIVE_OPENAI_KEY_SERVICE: " " })).toEqual({
      models: "claude-sonnet-5",
      openaiKeyService: null,
    });
  });

  it("adds gpt-6-luna, and names the key's keychain item for the seed, when one is", () => {
    expect(liveModels({ ONCUE_LIVE_OPENAI_KEY_SERVICE: "some-keychain-item" })).toEqual({
      models: "claude-sonnet-5,gpt-6-luna",
      openaiKeyService: "some-keychain-item",
    });
  });

  it("widens the list only when a sitting names its models", () => {
    // Blank is how the Worker reads "nothing narrows the catalog".
    expect(liveModels({ ONCUE_LIVE_MODELS: "all" })).toEqual({
      models: "",
      openaiKeyService: null,
    });
    expect(allowedModels("local", liveModels({ ONCUE_LIVE_MODELS: "all" }).models)).toBeNull();
    expect(
      liveModels({
        ONCUE_LIVE_MODELS: " claude-opus-5-5,gpt-6-sol ",
        ONCUE_LIVE_OPENAI_KEY_SERVICE: "some-keychain-item",
      }),
    ).toEqual({ models: "claude-opus-5-5,gpt-6-sol", openaiKeyService: "some-keychain-item" });
    expect(liveModels({ ONCUE_LIVE_MODELS: "  " }).models).toBe("claude-sonnet-5");
  });
});

describe("the outside tool connections a local stack offers", () => {
  it("offers Notion unless the environment or the composition's own file names a list", () => {
    expect(localConnections({})).toBe("notion");
    expect(localConnections({}, " notion ")).toBe("notion");
    expect(localConnections({}, "")).toBe("");
    expect(localConnections({ ONCUE_CONNECTIONS: "" }, "notion")).toBe("");
    expect(localConnections({ ONCUE_CONNECTIONS: " notion " })).toBe("notion");
  });
});
