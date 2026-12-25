/**
 * How an answer becomes a result: a signed-out or unreachable request gets
 * the result's own word for it, and an answer goes through the client
 * package's parser, which reads the status and body the way the web does.
 */
import type { ApiAnswer } from "./request";

export const DENIED = { kind: "denied" } as const;
export const UNREACHABLE = { kind: "unreachable" } as const;

export function viaParser<R>(
  answer: ApiAnswer,
  parse: (status: number, body: unknown) => R,
  words: { readonly signedOut: NoInfer<R>; readonly unreachable: NoInfer<R> },
): R {
  switch (answer.kind) {
    case "signed_out":
      return words.signedOut;
    case "unreachable":
      return words.unreachable;
    case "answered":
      return parse(answer.status, answer.body);
  }
}

/** For the results whose words are `denied` and `unreachable`, which most are. */
export const STANDARD = { signedOut: DENIED, unreachable: UNREACHABLE } as const;

/** One path segment, encoded, so an id can never add a segment or a query. */
export function segment(value: string): string {
  return encodeURIComponent(value);
}
