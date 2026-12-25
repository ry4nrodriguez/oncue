// The scripted ACP agent as a real process, for the adapter's tests through
// the runtime host: it echoes each prompt, asks for permission when a prompt
// says "ask", and exits with code 3 when a prompt says "crash", in the middle
// of the turn.

import { startScriptedAgent } from "./scripted-agent";

let rest = "";
const handlers: Array<(line: string) => void> = [];
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  rest += chunk;
  for (let newline = rest.indexOf("\n"); newline !== -1; newline = rest.indexOf("\n")) {
    const line = rest.slice(0, newline);
    rest = rest.slice(newline + 1);
    for (const handler of handlers) {
      handler(line);
    }
  }
});
process.stdin.on("end", () => process.exit(0));

startScriptedAgent(
  {
    send: (line) => process.stdout.write(`${line}\n`),
    onLine: (handler) => handlers.push(handler),
    onClose: () => {},
    close: () => process.exit(0),
  },
  {
    async onPrompt(turn) {
      if (turn.text.includes("crash")) {
        turn.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "going" },
        });
        setTimeout(() => process.exit(3), 20);
        return new Promise<string>(() => {});
      }
      if (turn.text.includes("ask")) {
        const answer = await turn.requestPermission({
          toolCallId: "call_1",
          kind: "execute",
          title: "ls",
          rawInput: { command: "ls" },
        });
        turn.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `outcome: ${JSON.stringify(answer)}` },
        });
        return "end_turn";
      }
      turn.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `echo: ${turn.text}` },
      });
      return "end_turn";
    },
  },
);
