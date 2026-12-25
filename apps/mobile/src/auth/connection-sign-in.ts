/**
 * Signing in to an outside service from the phone. The Worker gives the
 * vendor's page, the system's sign-in sheet shows it, and the vendor sends the
 * sheet back to the Worker, which sends it on to this app's own address with
 * a one-time finish value. The app spends that value in one request.
 *
 * The answer can arrive two ways: as the sheet's result, or (when the system
 * opened the app by its link instead) through the `connections/finished`
 * route. `claimFlow` makes sure only the first of them spends it.
 */
import {
  type FinishToolConnectionResult,
  readSignInReturn,
  type StartToolConnectionResult,
} from "@oncue/client";
import type { Api } from "../api/request";
import { finishToolConnection, startToolConnection } from "../api/tool-connections";

/** The path the Worker sends the sheet back to, under the app's scheme or Expo Go's address. */
export const RETURN_PATH = "connections/finished";

/** What the system sheet reports: the address it was sent back to, or that it closed. */
export type SheetResult =
  | { readonly type: "success"; readonly url: string }
  | { readonly type: "cancel" | "dismiss" | "locked" | "opened" };

export type OpenSheet = (url: string, returnAddress: string) => Promise<SheetResult>;

export type ConnectionSignInOutcome =
  /** The Worker would not start it; nothing left the app. */
  | { readonly kind: "not_started"; readonly result: StartToolConnectionResult }
  /** The sheet closed without an answer. The page reads the connections again. */
  | { readonly kind: "closed" }
  | { readonly kind: "declined" }
  | { readonly kind: "ended" }
  /** Another path already spent this answer. */
  | { readonly kind: "already_handled" }
  | { readonly kind: "finished"; readonly result: FinishToolConnectionResult };

const claimed = new Set<string>();

/** True for the first caller with this flow, false for every later one. */
export function claimFlow(flow: string): boolean {
  if (claimed.has(flow)) {
    return false;
  }
  claimed.add(flow);
  return true;
}

/** Reads the Worker's answer from the address the app was sent back to. */
export function readReturnAddress(url: string): ReturnType<typeof readSignInReturn> {
  const query = url.indexOf("?");
  if (query === -1) {
    return null;
  }
  const end = url.indexOf("#", query);
  return readSignInReturn(new URLSearchParams(url.slice(query + 1, end === -1 ? undefined : end)));
}

/** Spends a returned answer, unless the other path already has. */
export async function finishFromReturn(
  api: Api,
  url: string,
): Promise<Exclude<ConnectionSignInOutcome, { kind: "not_started" } | { kind: "closed" }>> {
  const answer = readReturnAddress(url);
  if (answer === null || answer.kind === "ended") {
    return { kind: "ended" };
  }
  if (answer.kind === "declined") {
    return { kind: "declined" };
  }
  if (!claimFlow(answer.flow)) {
    return { kind: "already_handled" };
  }
  return { kind: "finished", result: await finishToolConnection(api, answer.flow, answer.finish) };
}

export async function signInToConnection(input: {
  readonly api: Api;
  readonly providerId: string;
  readonly reconnects: string | null;
  readonly returnAddress: string;
  readonly openSheet: OpenSheet;
}): Promise<ConnectionSignInOutcome> {
  const started = await startToolConnection(input.api, {
    providerId: input.providerId,
    reconnects: input.reconnects,
    returnAddress: input.returnAddress,
  });
  if (started.kind !== "started") {
    return { kind: "not_started", result: started };
  }
  let sheet: SheetResult;
  try {
    sheet = await input.openSheet(started.authorizeUrl, input.returnAddress);
  } catch {
    return { kind: "closed" };
  }
  if (sheet.type !== "success") {
    return { kind: "closed" };
  }
  return finishFromReturn(input.api, sheet.url);
}
