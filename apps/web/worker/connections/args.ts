/**
 * Strict readers for a tool's arguments. Each returns the value, `undefined`
 * when an optional field is absent, or a sentence for the agent saying what
 * was wrong. A field OnCue does not list is refused, so an argument that
 * would widen what a vendor tool does cannot ride along unnoticed.
 */

export type Field<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly why: string };

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The arguments as an object holding only the listed keys, or why not. */
export function onlyKeys(
  args: unknown,
  allowed: readonly string[],
): Field<Record<string, unknown>> {
  const record = args === undefined ? {} : asRecord(args);
  if (record === null) {
    return { ok: false, why: "The arguments must be an object." };
  }
  const extra = Object.keys(record).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    return {
      ok: false,
      why: `Not accepted: ${extra.slice(0, 5).join(", ")}. This tool takes only ${allowed.join(", ")}.`,
    };
  }
  return { ok: true, value: record };
}

/** Text with no control characters other than newline and tab, trimmed, within bounds. */
export function text(
  value: unknown,
  name: string,
  options: { readonly min?: number; readonly max: number; readonly optional?: boolean },
): Field<string | undefined> {
  if (value === undefined && options.optional === true) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "string") {
    return { ok: false, why: `${name} must be text.` };
  }
  const trimmed = value.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, why: `${name} contains control characters.` };
  }
  if (trimmed.length < (options.min ?? 1) || trimmed.length > options.max) {
    return { ok: false, why: `${name} must be ${options.min ?? 1} to ${options.max} characters.` };
  }
  return { ok: true, value: trimmed };
}

export function wholeNumber(
  value: unknown,
  name: string,
  bounds: { readonly min: number; readonly max: number },
): Field<number | undefined> {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return { ok: false, why: `${name} must be a whole number.` };
  }
  if (value < bounds.min || value > bounds.max) {
    return { ok: false, why: `${name} must be from ${bounds.min} to ${bounds.max}.` };
  }
  return { ok: true, value };
}

export function flag(value: unknown, name: string): Field<boolean | undefined> {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "boolean") {
    return { ok: false, why: `${name} must be true or false.` };
  }
  return { ok: true, value };
}
