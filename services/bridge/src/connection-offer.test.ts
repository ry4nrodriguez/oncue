import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECTIONS_PARAGRAPH_LEAD,
  connectionsOffered,
  setConnectionsOffered,
  standingForSession,
} from "./connection-offer";
import { CONNECTION_CALL_TOOL, CONNECTION_TOOLS_TOOL } from "./connection-tools";
import { OPENCODE_STANDING_INSTRUCTIONS, opencodeInstructionsFile } from "./opencode";
import { piConfig } from "./pi";
import { handleToolRequest, oncueToolDefinitions } from "./tool-server";

afterEach(() => setConnectionsOffered(false));

const CONNECTION_NAMES = [CONNECTION_TOOLS_TOOL, CONNECTION_CALL_TOOL];

describe("outside connections offered by the model grant", () => {
  it("are off until a grant says otherwise", () => {
    expect(connectionsOffered()).toBe(false);
    setConnectionsOffered(true);
    expect(connectionsOffered()).toBe(true);
  });

  it("leave the two tools out of every list while off, and keep them while on", () => {
    const names = (browser: boolean) => oncueToolDefinitions(browser).map((tool) => tool.name);
    for (const browser of [false, true]) {
      expect(names(browser)).not.toEqual(expect.arrayContaining([CONNECTION_TOOLS_TOOL]));
      expect(names(browser).filter((name) => CONNECTION_NAMES.includes(name))).toEqual([]);
    }
    setConnectionsOffered(true);
    expect(names(false).filter((name) => CONNECTION_NAMES.includes(name))).toEqual(
      CONNECTION_NAMES,
    );
  });

  it("answer a call to either tool as unknown while off, as for any tool not listed", async () => {
    const onConnection = async () => ({ text: "reached", isError: false });
    for (const name of CONNECTION_NAMES) {
      const answer = await handleToolRequest(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } },
        { onConnection } as never,
      );
      expect(JSON.stringify(answer.body)).toContain("unknown tool");
      expect(JSON.stringify(answer.body)).not.toContain("reached");
    }
  });

  it("leave the connections paragraph out of the standing instructions while off", () => {
    expect(OPENCODE_STANDING_INSTRUCTIONS).toContain(CONNECTIONS_PARAGRAPH_LEAD);
    const off = standingForSession(OPENCODE_STANDING_INSTRUCTIONS);
    expect(off).not.toContain(CONNECTIONS_PARAGRAPH_LEAD);
    // Only that paragraph goes: the rest is the same block.
    expect(OPENCODE_STANDING_INSTRUCTIONS.startsWith(off)).toBe(true);
    expect(opencodeInstructionsFile({}).text).toBe(off);
    expect(standingForSession(OPENCODE_STANDING_INSTRUCTIONS, true)).toBe(
      OPENCODE_STANDING_INSTRUCTIONS,
    );
    setConnectionsOffered(true);
    expect(opencodeInstructionsFile({}).text).toBe(OPENCODE_STANDING_INSTRUCTIONS);
  });

  it("give Pi no connection tool while off", () => {
    const tools = piConfig({
      model: { provider: "anthropic", modelId: "m" },
      modelSpec: null,
      relayPort: 1,
      toolPort: 2,
    } as never).tools.map((tool: { name: string }) => tool.name);
    expect(tools.filter((name: string) => CONNECTION_NAMES.includes(name))).toEqual([]);
  });
});
