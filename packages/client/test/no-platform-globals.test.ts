/**
 * The package runs in the browser and on the phone, so nothing under `src`
 * may reach a global one platform provides and another lacks. The typechecker
 * already refuses the DOM's names (`tsconfig.json` has no DOM lib); this also
 * catches the ones ES2023 or `@types` would let through, and banned imports.
 * The model data is one of them: prices reach the apps from the Worker, so an
 * installed app is never the copy that is out of date.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      found.push(...sourceFiles(path));
    } else if (/\.tsx?$/.test(entry)) {
      found.push(path);
    }
  }
  return found;
}

/**
 * Blanks comments, and string contents too when `strings` is set, keeping
 * every newline so line numbers still match. Prose such as "the browser's
 * localStorage" or "the model's window." is then not read as code.
 */
function blanked(text: string, strings: boolean): string {
  let out = "";
  // What each open `${` returns to: a template, or a brace inside the expression.
  const stack: Array<"template" | "brace"> = [];
  let state: "code" | "line" | "block" | "'" | '"' | "template" = "code";
  const keep = (ch: string, inString: boolean) =>
    ch === "\n" ? "\n" : inString && !strings ? ch : " ";
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index] as string;
    const next = text[index + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += " ";
      } else if (ch === "/" && next === "*") {
        state = "block";
        out += " ";
      } else if (ch === "'" || ch === '"') {
        state = ch;
        out += ch;
      } else if (ch === "`") {
        state = "template";
        out += ch;
      } else if (ch === "{") {
        stack.push("brace");
        out += ch;
      } else if (ch === "}" && stack.length > 0) {
        if (stack.pop() === "template") {
          state = "template";
        }
        out += ch;
      } else {
        out += ch;
      }
    } else if (state === "line") {
      if (ch === "\n") {
        state = "code";
      }
      out += keep(ch, false);
    } else if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        index += 1;
      } else {
        out += keep(ch, false);
      }
    } else if (state === "template") {
      if (ch === "\\") {
        out += keep(ch, true) + keep(next ?? "", true);
        index += 1;
      } else if (ch === "`") {
        state = "code";
        out += ch;
      } else if (ch === "$" && next === "{") {
        stack.push("template");
        state = "code";
        out += "${";
        index += 1;
      } else {
        out += keep(ch, true);
      }
    } else {
      if (ch === "\\") {
        out += keep(ch, true) + keep(next ?? "", true);
        index += 1;
      } else if (ch === state) {
        state = "code";
        out += ch;
      } else {
        out += keep(ch, true);
      }
    }
  }
  return out;
}

/**
 * Globals reached through a member, such as `window.setTimeout`. Only the
 * member access counts, since "window" is also the context meter's own word.
 */
const OBJECTS = ["window", "document", "self", "globalThis", "navigator", "location", "process"];

/** Globals that are platform names wherever they appear as a free reference. */
const GLOBALS = [
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "WebSocket",
  "XMLHttpRequest",
  "crypto",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "queueMicrotask",
  "TextEncoder",
  "TextDecoder",
  "atob",
  "btoa",
  "Buffer",
  "require",
  "__dirname",
  "__filename",
];

// Free references only: `ports.setTimer(...)` and `{ fetch: ... }` are the package's own names.
const FREE_OBJECT = new RegExp(`(?<![.\\w$])(${OBJECTS.join("|")})\\s*[.[]`);
const FREE_GLOBAL = new RegExp(`(?<![.\\w$])(${GLOBALS.join("|")})\\b(?!\\s*:)`);
const FREE_FETCH = /(?<![.\w$])fetch\s*\(/;
const BANNED_IMPORT =
  /from\s+["']((?:react-native|react-dom|@oncue\/models)(?:\/[^"']*)?|node:[^"']*|@\/[^"']*|[^"'.@][^"']*:[^"']*)["']/;
const REACT_IMPORT = /from\s+["']react(\/[^"']*)?["']/;

function offencesIn(path: string, text: string): string[] {
  const offences: string[] = [];
  const code = blanked(text, true).split("\n");
  const withStrings = blanked(text, false).split("\n");
  code.forEach((line, index) => {
    const where = `${path}:${index + 1}`;
    const global = FREE_GLOBAL.exec(line) ?? FREE_OBJECT.exec(line);
    if (global !== null) {
      offences.push(`${where} reaches the global \`${global[1]}\``);
    }
    if (FREE_FETCH.test(line)) {
      offences.push(`${where} calls the global \`fetch\``);
    }
    const source = withStrings[index] ?? "";
    const banned = BANNED_IMPORT.exec(source);
    if (banned !== null) {
      offences.push(`${where} imports \`${banned[1]}\``);
    }
    if (REACT_IMPORT.test(source) && !path.startsWith("react/")) {
      offences.push(`${where} imports React outside \`src/react\``);
    }
  });
  return offences;
}

/** A template placeholder's opening, spelled so the fixtures below are code samples. */
const PLACEHOLDER = "$" + "{";

describe("the package source", () => {
  it("reaches no platform global and imports no platform library", () => {
    const offences = sourceFiles(sourceRoot).flatMap((file) =>
      offencesIn(relative(sourceRoot, file), readFileSync(file, "utf8")),
    );
    expect(offences).toEqual([]);
  });

  it("would catch each kind of reach", () => {
    expect(offencesIn("a.ts", "const id = crypto.randomUUID();")).toHaveLength(1);
    expect(offencesIn("a.ts", "window.setTimeout(run, 1);")).toHaveLength(1);
    expect(offencesIn("a.ts", "setTimeout(run, 1);")).toHaveLength(1);
    expect(offencesIn("a.ts", "const socket = new WebSocket(url);")).toHaveLength(1);
    expect(offencesIn("a.ts", "if (navigator.onLine) {}")).toHaveLength(1);
    expect(offencesIn("a.ts", 'localStorage.getItem("k");')).toHaveLength(1);
    expect(offencesIn("a.ts", 'await fetch("/api/me");')).toHaveLength(1);
    expect(offencesIn("a.ts", 'import { View } from "react-native";')).toHaveLength(1);
    expect(offencesIn("a.ts", 'import { readFileSync } from "node:fs";')).toHaveLength(1);
    expect(offencesIn("a.ts", 'import { createRoot } from "react-dom/client";')).toHaveLength(1);
    expect(offencesIn("a.ts", 'import { cn } from "@/lib/utils";')).toHaveLength(1);
    expect(offencesIn("a.ts", 'import { useState } from "react";')).toHaveLength(1);
    expect(offencesIn("a.ts", 'import { MODEL_ENTRIES } from "@oncue/models";')).toHaveLength(1);
  });

  it("lets through the package's own names, comments, and React under src/react", () => {
    expect(offencesIn("a.ts", "ports.setTimer(run, 1); timers.clearTimer(handle);")).toEqual([]);
    expect(offencesIn("a.ts", "const port = { fetch: platform.fetch, setTimeout: 1 };")).toEqual(
      [],
    );
    expect(offencesIn("a.ts", "// the browser's localStorage and window.setTimeout")).toEqual([]);
    expect(offencesIn("a.ts", "/* navigator.onLine */ const a = 1;")).toEqual([]);
    expect(offencesIn("a.ts", "const window = 200_000; shareOf(used, window);")).toEqual([]);
    expect(
      offencesIn("a.ts", `const note = \`close to ${PLACEHOLDER}name}'s window. Earlier turns\`;`),
    ).toEqual([]);
    expect(offencesIn("a.ts", 'const a = "window.location"; const b = 1;')).toEqual([]);
    expect(offencesIn("a.ts", "/* one\n two */ window.alert(1);")).toEqual([
      "a.ts:2 reaches the global `window`",
    ]);
    expect(offencesIn("a.ts", `const t = \`${PLACEHOLDER}window.location.href}\`;`)).toHaveLength(
      1,
    );
    expect(offencesIn("a.ts", 'const url = "https://example.test/ws";')).toEqual([]);
    expect(offencesIn("react/use-x.ts", 'import { useState } from "react";')).toEqual([]);
    expect(offencesIn("a.ts", 'import { parseEvent } from "@oncue/protocol";')).toEqual([]);
  });
});
