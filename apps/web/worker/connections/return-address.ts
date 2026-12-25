/**
 * Where a finished sign-in sends the person: a fixed list, never an address
 * from the request. The web page is OnCue's own Settings page; the installed
 * phone app is its own scheme. Expo Go cannot use that scheme, so a local
 * stack also accepts its `exp://` address, on this machine or the local
 * network only, and only on the one path the app handles.
 */

export const PHONE_RETURN = "oncue://connections/finished";
const EXPO_PATH = "/--/connections/finished";

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return false;
  }
  const [a, b] = parts.map(Number) as [number, number];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isExpoAddress(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "exp:" &&
    url.pathname === EXPO_PATH &&
    url.search === "" &&
    url.hash === "" &&
    url.username === "" &&
    (url.hostname === "localhost" || isPrivateIpv4(url.hostname))
  );
}

export type ReturnAddress =
  | { readonly ok: true; readonly address: string; readonly client: "web" | "phone" }
  | { readonly ok: false };

export function resolveReturnAddress(input: {
  readonly returnTo: unknown;
  readonly returnAddress: unknown;
  readonly origin: string;
  readonly envName: string;
}): ReturnAddress {
  if (input.returnTo === "web") {
    return { ok: true, address: `${input.origin}/settings/connections`, client: "web" };
  }
  if (input.returnTo !== "phone") {
    return { ok: false };
  }
  if (input.returnAddress === undefined || input.returnAddress === null) {
    return { ok: true, address: PHONE_RETURN, client: "phone" };
  }
  if (input.returnAddress === PHONE_RETURN) {
    return { ok: true, address: PHONE_RETURN, client: "phone" };
  }
  if (
    input.envName === "local" &&
    typeof input.returnAddress === "string" &&
    isExpoAddress(input.returnAddress)
  ) {
    return { ok: true, address: input.returnAddress, client: "phone" };
  }
  return { ok: false };
}

/**
 * The address with the sign-in's outcome added. The web page reads a
 * fragment, which never reaches a server log; an app address takes a query.
 */
export function withOutcome(address: string, values: Readonly<Record<string, string>>): string {
  const encoded = new URLSearchParams(values).toString();
  return address.startsWith("http") ? `${address}#${encoded}` : `${address}?${encoded}`;
}
