/**
 * Links in an agent's reply that point at the sandbox's own loopback
 * (`http://127.0.0.1:4321`, `localhost:3000`). In the reader's browser such an
 * address is their own computer, where nothing of the session listens, so the
 * text stays and the link goes: a running app is reached through the Preview
 * tab (record 09), never by an address the agent prints.
 */
import { defaultUrlTransform, type UrlTransform } from "streamdown";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);

/** Whether `url` is an http(s) address on a loopback host. Anything unparseable is not. */
export function isSandboxLocalUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost");
}

/** The renderer's own rules for every other link; a loopback one gets no target. */
export const replyUrlTransform: UrlTransform = (url, key, node) =>
  key === "href" && isSandboxLocalUrl(url) ? null : defaultUrlTransform(url, key, node);
