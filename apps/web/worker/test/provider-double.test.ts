// The provider double's Responses API tool calls, the wire Codex speaks: each
// mode calls the tool under the name the harness offered, only while the
// newest input is not already that tool's result.

import { describe, expect, it } from "vitest";
import {
  AGENT_TEST_COMMAND,
  BROWSE_CAPTION,
  CI_MARKER_PATH,
  cachedUsage,
  createProviderDouble,
  EDIT_FILE_PATH,
  NOISY_TEST_COMMAND,
  NOISY_TEST_SCRIPT,
  nameMarker,
  promptTokensOf,
  QUESTION_ECHO_PREFIX,
  questionMarker,
  REQUESTED_SECRET_NAME,
  responsesToolNames,
  scriptedToolCalls,
} from "./provider-double";

const URL = "https://api.openai.com/v1/responses";

function body(tools: string[], newest: string = "message"): string {
  return JSON.stringify({
    model: "gpt-6-sol",
    tools: tools.map((name) => ({ type: "function", name })),
    input: [{ type: "message" }, { type: newest }],
  });
}

async function frames(response: Response): Promise<string> {
  return await response.text();
}

describe("the provider double on the Responses API", () => {
  it.each([
    ["edit_file", ["exec_command", "oncue_git_commit"], "exec_command", EDIT_FILE_PATH],
    [
      "propose_push",
      ["exec_command", "oncue_policy_propose"],
      "oncue_policy_propose",
      "auto_after_verification",
    ],
    ["request_secret", ["oncue_secret_request"], "oncue_secret_request", REQUESTED_SECRET_NAME],
  ] as const)(
    "%s calls the offered tool, by the name it was offered under",
    async (mode, tools, name, needle) => {
      const double = createProviderDouble("openai", mode);
      const text = await frames(
        await double.fetchImpl(URL, { method: "POST", body: body([...tools]) }),
      );
      expect(text).toContain('"type":"function_call"');
      expect(text).toContain(`"name":"${name}"`);
      expect(text).toContain(needle);
      expect(text).toContain("response.completed");
    },
  );

  it("answers in text once the newest input is the tool's result, or when the tool is not offered", async () => {
    const double = createProviderDouble("openai", "edit_file");
    const after = await frames(
      await double.fetchImpl(URL, {
        method: "POST",
        body: body(["exec_command"], "function_call_output"),
      }),
    );
    expect(after).not.toContain("function_call");
    expect(after).toContain("response.output_text.delta");
    const unoffered = await frames(
      await double.fetchImpl(URL, { method: "POST", body: body(["view_image"]) }),
    );
    expect(unoffered).not.toContain('"type":"function_call"');
  });

  it("finds a tool Codex 0.157 offers in an additional_tools item or names in code mode's exec", async () => {
    const codeMode = JSON.stringify({
      model: "gpt-6-sol",
      input: [
        {
          type: "additional_tools",
          role: "developer",
          tools: [
            {
              type: "namespace",
              name: "functions",
              tools: [
                {
                  type: "custom",
                  name: "exec",
                  description:
                    "Run JavaScript that calls exec_command, apply_patch, oncue_git_commit.",
                },
                { type: "function", name: "oncue_secret_request" },
              ],
            },
          ],
        },
        { type: "message" },
      ],
    });
    for (const [mode, name] of [
      ["edit_file", "exec_command"],
      ["request_secret", "oncue_secret_request"],
    ] as const) {
      const text = await frames(
        await createProviderDouble("openai", mode).fetchImpl(URL, {
          method: "POST",
          body: codeMode,
        }),
      );
      expect(text).toContain(`"name":"${name}"`);
    }
    expect(
      responsesToolNames({
        input: [{ tools: [{ name: "exec", description: "calls exec_command, not Exec" }] }],
      }),
    ).toEqual(["exec", "exec_command"]);
  });

  it("ignores a body that is not JSON, and an Anthropic request, for these modes", async () => {
    const double = createProviderDouble("openai", "edit_file");
    const garbled = await frames(await double.fetchImpl(URL, { method: "POST", body: "not json" }));
    expect(garbled).not.toContain('"type":"function_call"');
    const bytes = await frames(
      await double.fetchImpl(URL, {
        method: "POST",
        body: new TextEncoder().encode(body(["exec_command"])),
      }),
    );
    expect(bytes).toContain('"type":"function_call"');
    const anthropic = createProviderDouble("anthropic", "ok");
    const text = await frames(
      await anthropic.fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: body(["exec_command"]),
      }),
    );
    expect(text).not.toContain("function_call");
  });
});

describe("the provider double's subagents mode on the Responses API", () => {
  const collaboration = ["exec_command", "spawn_agent", "wait_agent"];
  const user = (text: string) => ({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text }],
  });
  const called = (name: string) => ({ type: "function_call", name });
  const request = (input: unknown[], tools: string[] = collaboration): string =>
    JSON.stringify({
      model: "gpt-6-luna",
      tools: tools.map((name) => ({ type: "function", name })),
      input,
    });
  const answer = async (raw: string): Promise<string> =>
    await frames(
      await createProviderDouble("openai", "subagents").fetchImpl(URL, {
        method: "POST",
        body: raw,
      }),
    );

  it("starts each subagent the task names through spawn_agent, then waits once, then answers", async () => {
    const task = user("Look around [agents:ok,ok]");
    const first = await answer(request([task]));
    expect(first).toContain('"name":"spawn_agent"');
    expect(first).toContain('"namespace":"collaboration"');
    expect(first).toContain("[subagent:1:ok]");
    const second = await answer(request([task, called("spawn_agent")]));
    expect(second).toContain("[subagent:2:ok]");
    const waiting = await answer(request([task, called("spawn_agent"), called("spawn_agent")]));
    expect(waiting).toContain('"name":"wait_agent"');
    const done = await answer(
      request([task, called("spawn_agent"), called("spawn_agent"), called("wait_agent")]),
    );
    expect(done).not.toContain('"type":"function_call"');
  });

  it("gives each call its own id, so two starts in one turn are two calls", async () => {
    const double = createProviderDouble("openai", "subagents");
    const idOf = async (input: unknown[]): Promise<string | undefined> =>
      /"call_id":"([^"]+)"/.exec(
        await frames(await double.fetchImpl(URL, { method: "POST", body: request(input) })),
      )?.[1];
    const task = user("Look around [agents:ok,ok]");
    const first = await idOf([task]);
    const second = await idOf([task, called("spawn_agent")]);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  it("has a subagent's thread list the work tree once, then report", async () => {
    const child = user("[subagent:1:ok] Look at the work tree and report what you find.");
    const listing = await answer(request([child]));
    expect(listing).toContain('"name":"exec_command"');
    const report = await answer(request([child, called("exec_command")]));
    expect(report).not.toContain('"type":"function_call"');
  });

  it("starts a later task's subagents afresh, and answers in text where it names none or the tool is missing", async () => {
    const earlier = [user("Look around [agents:ok]"), called("spawn_agent"), called("wait_agent")];
    const again = await answer(request([...earlier, user("Once more [agents:ok]")]));
    expect(again).toContain('"name":"spawn_agent"');
    expect(await answer(request([user("Just answer")]))).not.toContain('"type":"function_call"');
    expect(
      await answer(request([user("Look around [agents:ok]")], ["exec_command"])),
    ).not.toContain('"type":"function_call"');
    expect(await answer("not json")).not.toContain('"type":"function_call"');
  });
});

describe("the provider double's edit_file mode on the Messages API", () => {
  const messages = (tools: string[], withResult = false): string =>
    JSON.stringify({
      model: "claude-sonnet-4-5-20250929",
      tools: tools.map((name) => ({ name })),
      messages: [
        { role: "user", content: [{ type: "text", text: "Edit the file." }] },
        ...(withResult
          ? [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x" }] }]
          : []),
      ],
    });
  const answer = async (raw: string): Promise<string> =>
    await frames(
      await createProviderDouble("anthropic", "edit_file").fetchImpl(
        "https://api.anthropic.com/v1/messages",
        { method: "POST", body: raw },
      ),
    );

  it.each(["bash", "Bash"])(
    "calls the shell under the name %s, as the harness offered it",
    async (name) => {
      const text = await answer(messages([name, "Read"]));
      expect(text).toContain('"type":"tool_use"');
      expect(text).toContain(`"name":"${name}"`);
    },
  );

  it("gives every answer an id of its own, as the provider does", async () => {
    const idOf = (text: string) => /"id":"(msg_[^"]+)"/.exec(text)?.[1];
    const ids = [
      idOf(await answer(messages(["Bash"]))),
      idOf(await answer(messages(["Bash"]))),
      idOf(await answer(messages(["Bash"], true))),
      idOf(await answer(messages(["Bash"], true))),
    ];
    expect(ids.every((id) => id !== undefined)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("answers in text once the edit's result is in, or when no shell is offered", async () => {
    expect(await answer(messages(["Bash"], true))).not.toContain('"type":"tool_use"');
    expect(await answer(messages(["Read"]))).not.toContain('"type":"tool_use"');
  });
});

describe("the provider double's ask_question mode", () => {
  const MESSAGES = "https://api.anthropic.com/v1/messages";
  const ask = (messages: unknown[], tools = ["question", "bash"]) =>
    JSON.stringify({ tools: tools.map((name) => ({ name })), messages });

  it("asks the set the task names through the runtime's question tool, once", async () => {
    const double = createProviderDouble("anthropic", "ask_question");
    const first = await frames(
      await double.fetchImpl(MESSAGES, {
        method: "POST",
        body: ask([{ role: "user", content: `Build it ${questionMarker("multi")}` }]),
      }),
    );
    expect(first).toContain('"name":"question"');
    expect(first).toContain("Which platforms should it ship on?");
    const plain = await frames(
      await double.fetchImpl(MESSAGES, {
        method: "POST",
        body: ask([{ role: "user", content: "Build it" }]),
      }),
    );
    expect(plain).toContain("Which database should the service use?");
    // No question tool offered (the title call): the ordinary stream.
    const title = await frames(
      await double.fetchImpl(MESSAGES, { method: "POST", body: ask([], []) }),
    );
    expect(title).toContain("chunk-0");
  });

  it("repeats the user's answer from the tool's result or a resumed run's message", async () => {
    const double = createProviderDouble("anthropic", "ask_question");
    const answered = await frames(
      await double.fetchImpl(MESSAGES, {
        method: "POST",
        body: ask([
          { role: "assistant", content: [{ type: "tool_use", id: "toolu_double_question" }] },
          {
            role: "user",
            content: [{ type: "tool_result", content: [{ type: "text", text: "SQLite" }] }],
          },
        ]),
      }),
    );
    // The reply streams a word per delta.
    expect(answered).toContain(`"text":"${QUESTION_ECHO_PREFIX.split(" ")[0]} "`);
    expect(answered).toContain("SQLite");
    const resumed = await frames(
      await double.fetchImpl(MESSAGES, {
        method: "POST",
        body: ask([{ role: "user", content: "Answers to your questions: DuckDB" }]),
      }),
    );
    expect(resumed).toContain("DuckDB");
    // Asked already and nothing answered yet: the ordinary stream.
    const again = await frames(
      await double.fetchImpl(MESSAGES, {
        method: "POST",
        body: ask([
          { role: "assistant", content: [{ type: "tool_use", id: "toolu_double_question" }] },
          { role: "user", content: [{ type: "text", text: "and?" }, 7, null] },
        ]),
      }),
    );
    expect(again).toContain("chunk-0");
  });
});

describe("the provider double's token counts", () => {
  const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
  function conversation(turns: number): string {
    return JSON.stringify({
      model: "claude-sonnet-4-5-20250929",
      system: [{ type: "text", text: "You are the agent. ".repeat(400) }],
      messages: Array.from({ length: turns }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `turn ${index} `.repeat(50),
      })),
    });
  }

  it("writes a conversation's prefix to the cache once and reads it back on the next call, as Anthropic reports", async () => {
    const double = createProviderDouble("anthropic");
    const first = await (
      await double.fetchImpl(ANTHROPIC_URL, { method: "POST", body: conversation(1) })
    ).text();
    const second = await (
      await double.fetchImpl(ANTHROPIC_URL, { method: "POST", body: conversation(3) })
    ).text();
    const [one, two] = double.calls.map((call) => call.usage);
    expect(one).toEqual({
      input: 2,
      cacheRead: 0,
      cacheWrite: promptTokensOf(conversation(1)) - 2,
      output: 3,
    });
    expect(two?.cacheRead).toBe((one?.cacheWrite ?? 0) + (one?.cacheRead ?? 0));
    expect((two?.input ?? 0) + (two?.cacheRead ?? 0) + (two?.cacheWrite ?? 0)).toBe(
      promptTokensOf(conversation(3)),
    );
    // Anthropic counts the cache apart from `input_tokens`.
    expect(first).toContain(`"cache_creation_input_tokens":${one?.cacheWrite}`);
    expect(second).toContain(`"cache_read_input_tokens":${two?.cacheRead}`);
    expect(second).toContain(`"input_tokens":2,`);
  });

  it("keeps another conversation, such as a title request, out of the cache it reads", () => {
    const cache = new Map<string, number>();
    cachedUsage(cache, "anthropic", conversation(1), 3);
    const title = JSON.stringify({ system: "Write a title.", messages: [{ content: "x" }] });
    expect(cachedUsage(cache, "anthropic", title, 3).cacheRead).toBe(0);
    // A shorter request than the cached prefix cannot have read it.
    expect(cachedUsage(cache, "anthropic", "{}", 3)).toEqual({
      input: 1,
      cacheRead: 0,
      cacheWrite: 0,
      output: 3,
    });
    expect(
      cachedUsage(cache, "anthropic", "not json at all, and long enough".repeat(10), 1).input,
    ).toBe(2);
  });

  it("reads the cache back after the client moves its cache breakpoint to the newest message", () => {
    const cache = new Map<string, number>();
    const marked = (turns: number) => {
      const body = JSON.parse(conversation(turns)) as { messages: Record<string, unknown>[] };
      const last = body.messages.at(-1) as Record<string, unknown>;
      last.cache_control = { type: "ephemeral" };
      return JSON.stringify(body);
    };
    const first = cachedUsage(cache, "anthropic", marked(1), 3);
    expect(cachedUsage(cache, "anthropic", marked(3), 3).cacheRead).toBe(first.cacheWrite);
  });

  it("counts cached tokens inside the input, as OpenAI reports", async () => {
    const double = createProviderDouble("openai");
    const request = JSON.stringify({
      instructions: "Be brief. ".repeat(300),
      input: [{ type: "message" }],
    });
    await (await double.fetchImpl(URL, { method: "POST", body: request })).text();
    const answer = await (await double.fetchImpl(URL, { method: "POST", body: request })).text();
    const usage = double.calls[1]?.usage;
    expect(usage?.cacheRead).toBe(promptTokensOf(request) - 2);
    expect(usage?.cacheWrite).toBe(0);
    expect(answer).toContain(`"input_tokens":${promptTokensOf(request)}`);
    expect(answer).toContain(`"cached_tokens":${usage?.cacheRead}`);
  });
});

describe("the provider double's scripted commands (record 14)", () => {
  const MESSAGES = "https://api.anthropic.com/v1/messages";
  function request(results: number, tool = "bash"): string {
    return JSON.stringify({
      model: "claude-sonnet-4-5-20250929",
      tools: [{ name: tool }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Fix it and test it." }] },
        ...Array.from({ length: results }, (_, index) => ({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `t_${index}`, content: "ok" }],
        })),
      ],
    });
  }

  it("edit_and_test edits, then runs npm test, then answers in text", async () => {
    const double = createProviderDouble("anthropic", "edit_and_test");
    const turns = [];
    for (const results of [0, 1, 2]) {
      turns.push(
        await (await double.fetchImpl(MESSAGES, { method: "POST", body: request(results) })).text(),
      );
    }
    expect(turns[0]).toContain(EDIT_FILE_PATH);
    expect(turns[1]).toContain(JSON.stringify(AGENT_TEST_COMMAND).slice(1, -1));
    expect(turns[2]).not.toContain("tool_use");
  });

  it("noisy_test runs the noisy command once, under Claude Code's shell name too", async () => {
    const double = createProviderDouble("anthropic", "noisy_test");
    const first = await (
      await double.fetchImpl(MESSAGES, { method: "POST", body: request(0, "Bash") })
    ).text();
    expect(first).toContain('"name":"Bash"');
    expect(first).toContain(NOISY_TEST_COMMAND);
    const second = await (
      await double.fetchImpl(MESSAGES, { method: "POST", body: request(1, "Bash") })
    ).text();
    expect(second).not.toContain("tool_use");
    expect(NOISY_TEST_SCRIPT).toContain("process.exitCode = 1");
  });

  it("ci_marker_add writes the CI marker and ci_marker_remove deletes it, each once", async () => {
    // The command travels JSON-encoded inside a JSON delta, so only parts with nothing to escape are matched.
    for (const [mode, command] of [
      ["ci_marker_add", `> ${CI_MARKER_PATH}`],
      ["ci_marker_remove", `rm -f ${CI_MARKER_PATH}`],
    ] as const) {
      const double = createProviderDouble("anthropic", mode);
      const first = await (
        await double.fetchImpl(MESSAGES, { method: "POST", body: request(0) })
      ).text();
      expect(first).toContain(`"command\\":\\"`);
      expect(first).toContain(command);
      const second = await (
        await double.fetchImpl(MESSAGES, { method: "POST", body: request(1) })
      ).text();
      expect(second).not.toContain("tool_use");
    }
  });
});

describe("the provider double's marked name", () => {
  it("names a session when the naming call carries the marker, and answers a run's own turn as before", async () => {
    const double = createProviderDouble("anthropic", "ok");
    const ask = async (body: Record<string, unknown>) =>
      (
        await double.fetchImpl("https://api.anthropic.com/v1/messages", {
          method: "POST",
          body: JSON.stringify({
            messages: [{ role: "user", content: `Fix it ${nameMarker("Fix the login")}` }],
            ...body,
          }),
        })
      ).text();
    expect(JSON.parse(await ask({}))).toMatchObject({
      content: [{ type: "text", text: "Fix the login" }],
    });
    expect(await ask({ stream: true, tools: [] })).toContain("event: message_start");
    expect(await ask({ messages: [] })).toContain("event: message_start");
  });
});

describe("the provider double's browse script", () => {
  const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
  const TOOLS = ["oncue_browser_open", "oncue_browser_read", "oncue_browser_screenshot"];
  const task = "Look at http://127.0.0.1:4310/page.html please [double: browse]";

  function request(tools: string[], toolTurns: number): string {
    const turns = Array.from({ length: toolTurns }, (_, index) => [
      { role: "assistant", content: [{ type: "tool_use", id: `t${index}`, name: "x", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `t${index}`, content: "ok" }] },
    ]).flat();
    return JSON.stringify({
      tools: tools.map((name) => ({ name })),
      messages: [{ role: "user", content: [{ type: "text", text: task }] }, ...turns],
    });
  }

  it("opens the loopback page the task names, reads it, then takes a captioned picture", () => {
    const calls = [0, 1, 2].map((turns) =>
      scriptedToolCalls("anthropic", MESSAGES_URL, request(TOOLS, turns)),
    );
    expect(calls.map((turn) => turn?.map((call) => call.name))).toEqual([
      ["oncue_browser_open"],
      ["oncue_browser_read"],
      ["oncue_browser_screenshot"],
    ]);
    expect(calls[0]?.[0]?.input).toEqual({ url: "http://127.0.0.1:4310/page.html" });
    expect(calls[2]?.[0]?.input).toEqual({ caption: BROWSE_CAPTION });
    // After the picture it answers in text.
    expect(scriptedToolCalls("anthropic", MESSAGES_URL, request(TOOLS, 3))).toBeNull();
  });

  it("answers in text when the browser tools are not offered", () => {
    expect(scriptedToolCalls("anthropic", MESSAGES_URL, request(["bash"], 0))).toBeNull();
  });
});
