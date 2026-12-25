// The browser's four tools as the tool server hands them to every harness:
// listed only where the browser can start, and answered with a picture when
// there is one.

import { BROWSER_TOOL_NAMES } from "@oncue/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BROWSER_TOOL_DEFINITIONS } from "./browser-tool";
import { setConnectionsOffered } from "./connection-offer";
import {
  callOnCueTool,
  handleToolRequest,
  ONCUE_TOOL_DEFINITIONS,
  oncueToolDefinitions,
  type ToolHandlers,
} from "./tool-server";

// These tests read the lists and instructions of a deployment with connections on;
// `connection-offer.test.ts` holds what a deployment with them off gets.
beforeEach(() => setConnectionsOffered(true));
afterEach(() => setConnectionsOffered(false));

function handlers(onBrowser?: ToolHandlers["onBrowser"]): ToolHandlers {
  return {
    onPropose: vi.fn(),
    onDescribe: vi.fn(),
    onCommit: vi.fn(),
    secretAnswer: () => ({ text: "not supplied", isError: true }),
    ...(onBrowser === undefined ? {} : { onBrowser }),
  };
}

const call = (name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("the browser tools on the tool server", () => {
  it("lists them after OnCue's own only where the browser can start", () => {
    expect(oncueToolDefinitions(false)).toBe(ONCUE_TOOL_DEFINITIONS);
    expect(oncueToolDefinitions(true)).toEqual([
      ...ONCUE_TOOL_DEFINITIONS,
      ...BROWSER_TOOL_DEFINITIONS,
    ]);
    const names = (listed: unknown) =>
      (listed as { body: { result: { tools: { name: string }[] } } }).body.result.tools.map(
        (tool) => tool.name,
      );
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect(names(handleToolRequest(list, handlers()))).not.toContain("browser_open");
    expect(names(handleToolRequest(list, handlers(vi.fn())))).toEqual(
      expect.arrayContaining([...BROWSER_TOOL_NAMES]),
    );
  });

  it("refuses a browser tool where there is no browser, as an unknown tool", () => {
    expect(
      handleToolRequest(call("browser_open", { url: "http://localhost:3000" }), handlers()),
    ).toEqual(
      expect.objectContaining({
        body: expect.objectContaining({ error: { code: -32602, message: "unknown tool" } }),
      }),
    );
  });

  it("hands the call to the browser and answers with its text and picture", async () => {
    const onBrowser = vi.fn(async () => ({
      text: "a page",
      isError: false,
      image: { data: "/9j/", mimeType: "image/jpeg" },
    }));
    const answer = await handleToolRequest(
      call("browser_screenshot", { full: true }),
      handlers(onBrowser),
    );
    expect(onBrowser).toHaveBeenCalledWith("browser_screenshot", { full: true });
    expect(answer).toMatchObject({
      body: {
        id: 7,
        result: {
          content: [
            { type: "text", text: "a page" },
            { type: "image", data: "/9j/", mimeType: "image/jpeg" },
          ],
          isError: false,
        },
      },
    });
  });

  it("gives an in-process caller the same text and picture, and no picture when there is none", async () => {
    const pictured = handlers(async () => ({
      text: "shot",
      isError: false,
      image: { data: "/9j/", mimeType: "image/jpeg" },
    }));
    await expect(callOnCueTool("browser_screenshot", {}, pictured)).resolves.toEqual({
      text: "shot",
      isError: false,
      image: { data: "/9j/", mimeType: "image/jpeg" },
    });
    const plain = handlers(async () => ({ text: "refused", isError: true }));
    await expect(callOnCueTool("browser_open", {}, plain)).resolves.toEqual({
      text: "refused",
      isError: true,
    });
    await expect(callOnCueTool("browser_open", {}, handlers())).resolves.toEqual({
      text: "OnCue has no tool named browser_open.",
      isError: true,
    });
  });
});
