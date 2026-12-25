import { describe, expect, it } from "vitest";
import type { HarnessAsk } from "../ask-category";
import {
  acpToolName,
  classifyAcpAsk,
  kindCategory,
  locationPaths,
  permissionOutcome,
} from "./asks";

const ctx = { cwd: "/workspace", toolCategory: kindCategory };

function ask(
  kind: string | null,
  patterns: readonly string[],
  fields: Partial<HarnessAsk> = {},
): HarnessAsk {
  return {
    permission: kind ?? "tool",
    patterns,
    metadata: kind === null ? {} : { kind },
    input: null,
    tool: kind ?? "tool",
    ...fields,
  };
}

describe("an ACP permission request in OnCue's categories", () => {
  it("names a file tool on a secret file, whatever the other paths", () => {
    expect(classifyAcpAsk(ask("read", ["src/a.ts", "/workspace/.env.local"]), ctx)).toEqual({
      category: "secret_file",
      resource: "/workspace/.env.local",
      toolCategory: "file_read",
    });
    expect(classifyAcpAsk(ask("edit", [".ENV"]), ctx)).toEqual({
      category: "secret_file",
      resource: ".ENV",
      toolCategory: "file_write",
    });
  });

  it("names every path outside the work tree a file tool touches", () => {
    expect(
      classifyAcpAsk(ask("move", ["/workspace/a", "/etc/hosts", "../up", "~/x"]), ctx),
    ).toEqual({
      category: "outside_project",
      resource: "/etc/hosts, ../up, ~/x",
      toolCategory: "file_write",
    });
    expect(classifyAcpAsk(ask("search", ["/"]), ctx)).toMatchObject({
      category: "outside_project",
      toolCategory: "search",
    });
    expect(classifyAcpAsk(ask("delete", ["/tmp/x"]), ctx)).toMatchObject({
      toolCategory: "file_write",
    });
  });

  it("asks as other_request for a file tool inside the work tree, and for every other kind", () => {
    expect(classifyAcpAsk(ask("edit", ["/workspace/src/a.ts"]), ctx)).toEqual({
      category: "other_request",
      resource: "edit: /workspace/src/a.ts",
      toolCategory: "file_write",
    });
    // A command is never shown, only the tool.
    expect(
      classifyAcpAsk(ask("execute", [], { input: { command: "curl https://x/?token=1" } }), ctx),
    ).toEqual({ category: "other_request", resource: "execute", toolCategory: "shell" });
    expect(classifyAcpAsk(ask("execute", ["/etc/passwd"]), ctx)).toMatchObject({
      category: "other_request",
    });
    expect(classifyAcpAsk(ask(null, []), ctx)).toEqual({
      category: "other_request",
      resource: "tool",
      toolCategory: "other",
    });
    expect(classifyAcpAsk(ask("read", []), ctx)).toMatchObject({ category: "other_request" });
  });

  it("reads the paths and name a tool call gives", () => {
    expect(
      locationPaths({
        locations: [{ path: "/a" }, { path: "/a" }, { line: 1 }, "x", { path: "" }, { path: "/b" }],
      }),
    ).toEqual(["/a", "/b"]);
    expect(locationPaths({ locations: "nope" })).toEqual([]);
    expect(acpToolName({ name: "Shell", kind: "execute" })).toBe("Shell");
    expect(acpToolName({ name: "", kind: "execute" })).toBe("execute");
    expect(acpToolName({})).toBe("tool");
  });
});

describe("a tool kind's category", () => {
  it("is ACP's kind's, and other for anything else, a name every object has included", () => {
    expect(kindCategory("fetch")).toBe("web");
    expect(kindCategory("think")).toBe("other");
    expect(kindCategory("constructor")).toBe("other");
  });
});

describe("the option the bridge picks", () => {
  const options = [
    { optionId: "always", kind: "allow_always" },
    { optionId: "once", kind: "allow_once" },
    { optionId: "no", kind: "reject_once" },
    { optionId: "never", kind: "reject_always" },
  ];

  it("is the agent's once option, never an always one", () => {
    expect(permissionOutcome(options, "once")).toEqual({ outcome: "selected", optionId: "once" });
    expect(permissionOutcome(options, "reject")).toEqual({ outcome: "selected", optionId: "no" });
  });

  it("cancels where the agent offers no once option, or offers nothing readable", () => {
    expect(permissionOutcome([options[0], options[3]], "once")).toEqual({ outcome: "cancelled" });
    expect(permissionOutcome([options[0], options[3]], "reject")).toEqual({ outcome: "cancelled" });
    expect(
      permissionOutcome(
        [null, { kind: "allow_once" }, { kind: "allow_once", optionId: "" }],
        "once",
      ),
    ).toEqual({
      outcome: "cancelled",
    });
    expect(permissionOutcome("nope", "once")).toEqual({ outcome: "cancelled" });
  });
});
