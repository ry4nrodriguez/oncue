/**
 * A provider's own token counts, read out of its answer as the text passes,
 * by the exact place each count sits in the answer's JSON. The Model Broker
 * and the bridge's relay both read answers with it, so the two agree.
 *
 * It keeps only small things: the key it is in, a number's digits, and the
 * one id a rule asks for, each with a length cap. It never holds the answer,
 * a text value, or anything the model wrote. A rule names a path from the
 * root of one JSON value (one server-sent event's data, or a whole body), so
 * a count the model writes inside a tool's arguments, which sit under a path
 * the provider chose, can never stand in for the provider's.
 *
 * Within one event, a `sum` rule adds every value it meets (each entry of an
 * array of attempts) and a `max` rule keeps the largest. Across events, each
 * counter keeps the largest event's figure, since providers restate their
 * counts as the answer goes on rather than sending increments.
 */

export type UsageCombine = "max" | "sum";

export interface UsageCounterRule {
  /** Keys from the value's root; `[]` stands for any element of an array. */
  readonly path: readonly string[];
  readonly counter: string;
  readonly combine: UsageCombine;
}

export interface UsageIdRule {
  readonly path: readonly string[];
  readonly name: string;
}

export interface UsageRules {
  readonly counters: readonly UsageCounterRule[];
  readonly ids?: readonly UsageIdRule[];
}

export interface UsageReading {
  /** Each counter the answer named, as a non-negative safe integer; a counter never named is absent. */
  readonly counters: Readonly<Record<string, number>>;
  /** The first value of each id rule the answer named. */
  readonly ids: Readonly<Record<string, string>>;
}

export interface UsageReader {
  /** The answer's next text, decoded, in order. */
  push(text: string): void;
  /** Everything read, once the answer has ended or been cut off. */
  end(): UsageReading;
}

/** Longer keys match no rule, so they are not kept. */
const KEY_CAP = 64;
/** More digits than any safe integer; a longer number is no count. */
const NUMBER_CAP = 24;
/** An id longer than this is no id. */
const ID_CAP = 128;
/** A server-sent event's field name is only ever compared with `data`. */
const FIELD_CAP = 8;

type Frame = { readonly kind: "object"; key: string | null } | { readonly kind: "array" };

type Mode =
  | "value"
  | "value-or-close"
  | "key-or-close"
  | "key"
  | "colon"
  | "after"
  | "string"
  | "number"
  | "literal"
  | "done"
  | "broken";

const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

function isDigit(char: string): boolean {
  return char >= "0" && char <= "9";
}

function sameIn(path: readonly string[], frames: readonly Frame[]): boolean {
  if (path.length !== frames.length) {
    return false;
  }
  return frames.every((frame, index) =>
    frame.kind === "array" ? path[index] === "[]" : frame.key !== null && path[index] === frame.key,
  );
}

/**
 * One JSON value's reader. It is lenient where leniency cannot invent a
 * count, and stops reading at the first character that cannot be JSON.
 */
class ValueReader {
  private mode: Mode = "value";
  private readonly frames: Frame[] = [];
  private stringIsKey = false;
  private escaped = false;
  private unicodeLeft = 0;
  /** The text kept for the string being read: a key, or an id a rule wants; null keeps nothing. */
  private kept: string | null = null;
  private keptCap = 0;
  private keptBad = false;
  private keptId: string | null = null;
  private token = "";
  private readonly counts = new Map<string, number>();
  private readonly ids = new Map<string, string>();

  constructor(private readonly rules: UsageRules) {}

  /** What this value said: each counter's figure within it, and its ids. */
  result(): {
    readonly counts: ReadonlyMap<string, number>;
    readonly ids: ReadonlyMap<string, string>;
  } {
    if (this.mode === "number") {
      this.endNumber();
    }
    return { counts: this.counts, ids: this.ids };
  }

  push(text: string): void {
    for (const char of text) {
      this.step(char);
    }
  }

  private step(char: string): void {
    if (this.mode === "done" || this.mode === "broken") {
      return;
    }
    if (this.mode === "string") {
      this.stepString(char);
      return;
    }
    if (this.mode === "number") {
      if (isDigit(char) || "-+.eE".includes(char)) {
        this.token = this.token.length < NUMBER_CAP ? this.token + char : "x";
        return;
      }
      this.endNumber();
      this.step(char);
      return;
    }
    if (this.mode === "literal") {
      if (char >= "a" && char <= "z") {
        return;
      }
      this.endValue();
      this.step(char);
      return;
    }
    if (WHITESPACE.has(char)) {
      return;
    }
    if (this.mode === "colon") {
      this.mode = char === ":" ? "value" : "broken";
      return;
    }
    if (this.mode === "after") {
      this.stepAfter(char);
      return;
    }
    if (
      (this.mode === "value-or-close" && char === "]") ||
      (this.mode === "key-or-close" && char === "}")
    ) {
      this.close();
      return;
    }
    if (this.mode === "key" || this.mode === "key-or-close") {
      if (char === '"') {
        this.startString(true);
      } else {
        this.mode = "broken";
      }
      return;
    }
    this.startValue(char);
  }

  /** Only reached inside a container, so there is always a top frame. */
  private stepAfter(char: string): void {
    const top = this.frames[this.frames.length - 1] as Frame;
    if (char === ",") {
      this.mode = top.kind === "object" ? "key" : "value";
      return;
    }
    if ((char === "}" && top.kind === "object") || (char === "]" && top.kind === "array")) {
      this.close();
      return;
    }
    this.mode = "broken";
  }

  private startValue(char: string): void {
    if (char === "{") {
      this.frames.push({ kind: "object", key: null });
      this.mode = "key-or-close";
      return;
    }
    if (char === "[") {
      this.frames.push({ kind: "array" });
      this.mode = "value-or-close";
      return;
    }
    if (char === '"') {
      this.startString(false);
      return;
    }
    if (char === "-" || isDigit(char)) {
      this.token = char;
      this.mode = "number";
      return;
    }
    if (char === "t" || char === "f" || char === "n") {
      this.mode = "literal";
      return;
    }
    this.mode = "broken";
  }

  private startString(isKey: boolean): void {
    this.stringIsKey = isKey;
    this.escaped = false;
    this.unicodeLeft = 0;
    this.keptBad = false;
    if (isKey) {
      this.kept = "";
      this.keptCap = KEY_CAP;
      this.keptId = null;
    } else {
      this.keptId = this.idRuleHere();
      this.kept = this.keptId === null ? null : "";
      this.keptCap = ID_CAP;
    }
    this.mode = "string";
  }

  private stepString(char: string): void {
    if (this.unicodeLeft > 0) {
      this.unicodeLeft -= 1;
      // An escaped character in a key or an id: no rule names one, so it matches nothing.
      this.keptBad = true;
      return;
    }
    if (this.escaped) {
      this.escaped = false;
      if (char === "u") {
        this.unicodeLeft = 4;
      }
      this.keptBad = true;
      return;
    }
    if (char === "\\") {
      this.escaped = true;
      return;
    }
    if (char === '"') {
      this.endString();
      return;
    }
    if (this.kept !== null && !this.keptBad) {
      if (this.kept.length >= this.keptCap) {
        this.keptBad = true;
      } else {
        this.kept += char;
      }
    }
  }

  private endString(): void {
    const text = this.keptBad ? null : this.kept;
    this.kept = null;
    if (this.stringIsKey) {
      // A key is only read inside an object.
      (this.frames[this.frames.length - 1] as { key: string | null }).key = text;
      this.mode = "colon";
      return;
    }
    if (this.keptId !== null && text !== null && text.length > 0 && !this.ids.has(this.keptId)) {
      this.ids.set(this.keptId, text);
    }
    this.keptId = null;
    this.endValue();
  }

  private idRuleHere(): string | null {
    for (const rule of this.rules.ids ?? []) {
      if (sameIn(rule.path, this.frames)) {
        return rule.name;
      }
    }
    return null;
  }

  private endNumber(): void {
    const token = this.token;
    this.token = "";
    if (/^\d+$/.test(token)) {
      const value = Number(token);
      if (Number.isSafeInteger(value)) {
        this.count(value);
      }
    }
    this.endValue();
  }

  private count(value: number): void {
    for (const rule of this.rules.counters) {
      if (!sameIn(rule.path, this.frames)) {
        continue;
      }
      const seen = this.counts.get(rule.counter);
      if (rule.combine === "sum") {
        const total = (seen ?? 0) + value;
        this.counts.set(
          rule.counter,
          Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER,
        );
      } else if (seen === undefined || value > seen) {
        this.counts.set(rule.counter, value);
      }
    }
  }

  /** Called only for the bracket that matches the top frame. */
  private close(): void {
    this.frames.pop();
    this.endValue();
  }

  private endValue(): void {
    this.mode = this.frames.length === 0 ? "done" : "after";
  }
}

type Framing = "unknown" | "json" | "sse";
type LineState = "start" | "field" | "data" | "skip";

/**
 * Reads a whole JSON body, or a stream of server-sent events whose `data`
 * lines each hold one JSON value. Which one is decided by the first
 * character that is not whitespace.
 */
export function createUsageReader(rules: UsageRules): UsageReader {
  const totals = new Map<string, number>();
  const ids = new Map<string, string>();
  let framing: Framing = "unknown";
  let value: ValueReader | null = null;
  const current = (): ValueReader => {
    value ??= new ValueReader(rules);
    return value;
  };
  let line: LineState = "start";
  let field = "";
  let afterCarriageReturn = false;

  const finishValue = (): void => {
    if (value === null) {
      return;
    }
    const read = value.result();
    for (const [counter, figure] of read.counts) {
      if (figure > (totals.get(counter) ?? -1)) {
        totals.set(counter, figure);
      }
    }
    for (const [name, id] of read.ids) {
      if (!ids.has(name)) {
        ids.set(name, id);
      }
    }
    value = null;
  };

  const endLine = (): void => {
    if (line === "start") {
      // A blank line ends the event.
      finishValue();
    } else if (line === "data") {
      // Lines of one event's data are joined by a newline, which JSON reads as space.
      current().push("\n");
    }
    line = "start";
    field = "";
  };

  const stepSse = (char: string): void => {
    if (char === "\n" && afterCarriageReturn) {
      afterCarriageReturn = false;
      return;
    }
    afterCarriageReturn = char === "\r";
    if (char === "\n" || char === "\r") {
      endLine();
      return;
    }
    if (line === "start") {
      line = "field";
      field = "";
    }
    if (line === "field") {
      if (char === ":") {
        line = field === "data" ? "data" : "skip";
        return;
      }
      if (field.length >= FIELD_CAP) {
        line = "skip";
        return;
      }
      field += char;
      return;
    }
    if (line === "data") {
      current().push(char);
    }
  };

  return {
    push(text) {
      let rest = text;
      if (framing === "unknown") {
        const first = rest.search(/\S/);
        if (first === -1) {
          return;
        }
        const char = rest.charAt(first);
        framing = char === "{" || char === "[" ? "json" : "sse";
        rest = rest.slice(first);
      }
      if (framing === "json") {
        current().push(rest);
        return;
      }
      for (const char of rest) {
        stepSse(char);
      }
    },
    end() {
      finishValue();
      return { counters: Object.fromEntries(totals), ids: Object.fromEntries(ids) };
    },
  };
}

/** The same counter read at each of several places: the streamed form and the whole-body form. */
function atEach(
  prefixes: readonly (readonly string[])[],
  rest: readonly string[],
  counter: string,
  combine: UsageCombine = "max",
): UsageCounterRule[] {
  return prefixes.map((prefix) => ({ path: [...prefix, ...rest], counter, combine }));
}

const ANTHROPIC_USAGE = [["message", "usage"], ["usage"]] as const;
const ANTHROPIC_ITERATIONS = [
  ["message", "usage", "iterations", "[]"],
  ["usage", "iterations", "[]"],
] as const;

/**
 * Anthropic's Messages API: `message_start` carries the whole message with its
 * usage, `message_delta` restates the counts, and a whole body has them at the
 * top. With compaction or fallback, `usage.iterations` lists each attempt and
 * the bill is their sum, which the top-level counts leave out.
 */
export const ANTHROPIC_MESSAGES_USAGE: UsageRules = {
  counters: [
    ...atEach(ANTHROPIC_USAGE, ["input_tokens"], "inputTokens"),
    ...atEach(ANTHROPIC_USAGE, ["output_tokens"], "outputTokens"),
    ...atEach(ANTHROPIC_USAGE, ["cache_read_input_tokens"], "cacheReadTokens"),
    ...atEach(ANTHROPIC_USAGE, ["cache_creation_input_tokens"], "cacheWriteTokens"),
    ...atEach(
      ANTHROPIC_USAGE,
      ["cache_creation", "ephemeral_1h_input_tokens"],
      "cacheWrite1hTokens",
    ),
    ...atEach(ANTHROPIC_ITERATIONS, ["input_tokens"], "iterations.inputTokens", "sum"),
    ...atEach(ANTHROPIC_ITERATIONS, ["output_tokens"], "iterations.outputTokens", "sum"),
    ...atEach(
      ANTHROPIC_ITERATIONS,
      ["cache_read_input_tokens"],
      "iterations.cacheReadTokens",
      "sum",
    ),
    ...atEach(
      ANTHROPIC_ITERATIONS,
      ["cache_creation_input_tokens"],
      "iterations.cacheWriteTokens",
      "sum",
    ),
    ...atEach(
      ANTHROPIC_ITERATIONS,
      ["cache_creation", "ephemeral_1h_input_tokens"],
      "iterations.cacheWrite1hTokens",
      "sum",
    ),
  ],
  ids: [
    { path: ["message", "id"], name: "answerId" },
    { path: ["id"], name: "answerId" },
  ],
};

const OPENAI_USAGE = [["response", "usage"], ["usage"]] as const;

/**
 * OpenAI's Responses API: the final `response.completed` (or `incomplete`,
 * `failed`) event carries the response with its usage; a whole body has it at
 * the top. Its cache counts sit inside the input, its reasoning inside the output.
 */
export const OPENAI_RESPONSES_USAGE: UsageRules = {
  counters: [
    ...atEach(OPENAI_USAGE, ["input_tokens"], "inputTokens"),
    ...atEach(OPENAI_USAGE, ["output_tokens"], "outputTokens"),
    ...atEach(OPENAI_USAGE, ["input_tokens_details", "cached_tokens"], "cacheReadTokens"),
    ...atEach(OPENAI_USAGE, ["input_tokens_details", "cache_write_tokens"], "cacheWriteTokens"),
    ...atEach(OPENAI_USAGE, ["output_tokens_details", "reasoning_tokens"], "reasoningTokens"),
  ],
  ids: [
    { path: ["response", "id"], name: "answerId" },
    { path: ["id"], name: "answerId" },
  ],
};

/**
 * Google's generateContent: every streamed chunk is a whole response object
 * and the last one to carry `usageMetadata` holds the counts, so the largest
 * figure is the one kept. The prompt count includes cache reads; the tokens a
 * hosted tool added to the prompt are counted apart and summed into it here.
 * Thinking is counted apart from the answer's tokens.
 */
export const GOOGLE_GENERATE_CONTENT_USAGE: UsageRules = {
  counters: [
    { path: ["usageMetadata", "promptTokenCount"], counter: "inputTokens", combine: "sum" },
    { path: ["usageMetadata", "toolUsePromptTokenCount"], counter: "inputTokens", combine: "sum" },
    { path: ["usageMetadata", "candidatesTokenCount"], counter: "outputTokens", combine: "max" },
    {
      path: ["usageMetadata", "cachedContentTokenCount"],
      counter: "cacheReadTokens",
      combine: "max",
    },
    { path: ["usageMetadata", "thoughtsTokenCount"], counter: "reasoningTokens", combine: "max" },
  ],
  ids: [{ path: ["responseId"], name: "answerId" }],
};

/** The counters the Worker and the relay keep, in each provider's own meaning. */
export interface AnswerCounts {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
}

const ANSWER_COUNTERS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "cacheWrite1hTokens",
  "reasoningTokens",
] as const;

/**
 * The counts a reading bills. When the answer listed its attempts, their sum
 * is the bill and the top-level counts, which cover only the last attempt, are
 * set aside; a counter no attempt named is zero.
 */
export function answerCountsOf(reading: UsageReading): AnswerCounts {
  const counters = reading.counters;
  const attempts = ANSWER_COUNTERS.some((name) => counters[`iterations.${name}`] !== undefined);
  const counts: AnswerCounts = {};
  for (const name of ANSWER_COUNTERS) {
    const figure = attempts ? counters[`iterations.${name}`] : counters[name];
    if (figure !== undefined) {
      counts[name] = figure;
    }
  }
  if (attempts) {
    // Every attempt names its input and output; a cache count no attempt named is none.
    counts.cacheReadTokens ??= 0;
    counts.cacheWriteTokens ??= 0;
  }
  return counts;
}
