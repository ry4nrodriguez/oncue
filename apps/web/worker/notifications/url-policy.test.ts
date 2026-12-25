import { describe, expect, it } from "vitest";
import { checkPushEndpoint, checkWebhookUrl, MAX_URL_CHARS } from "./url-policy";

const OWN = "oncue.example.com";

function webhook(text: string, environment = "hosted"): string {
  const checked = checkWebhookUrl(text, environment, OWN);
  return checked.kind === "ok" ? "ok" : checked.reason;
}

function push(text: string, environment = "hosted"): string {
  const checked = checkPushEndpoint(text, environment);
  return checked.kind === "ok" ? "ok" : checked.reason;
}

describe("checkWebhookUrl", () => {
  it.each([
    ["https://hooks.slack.com/services/T0/B0/xyz", "ok"],
    ["https://ntfy.sh/my-topic", "ok"],
    ["https://hooks.example.com:443/path", "ok"],
    ["not a url", "not_a_url"],
    [`https://a.example.com/${"x".repeat(MAX_URL_CHARS)}`, "too_long"],
    ["http://hooks.example.com/x", "not_https"],
    ["ftp://hooks.example.com/x", "not_https"],
    ["https://user:pass@hooks.example.com/x", "credentials"],
    ["https://user@hooks.example.com/x", "credentials"],
    ["https://hooks.example.com:8443/x", "port"],
    ["https://127.0.0.1/x", "address"],
    ["https://10.0.0.5/x", "address"],
    ["https://169.254.169.254/latest/meta-data", "address"],
    ["https://2130706433/x", "address"],
    ["https://0x7f.1/x", "address"],
    ["https://[::1]/x", "address"],
    ["https://[fd00::1]/x", "address"],
    ["https://localhost/x", "internal_name"],
    ["https://intranet/x", "internal_name"],
    ["https://printer.local/x", "internal_name"],
    ["https://api.internal/x", "internal_name"],
    ["https://app.localhost/x", "internal_name"],
    ["https://router.home.arpa/x", "internal_name"],
    ["https://abc.onion/x", "internal_name"],
    ["https://oncue.example.com/api/github/webhook", "own_host"],
    ["https://ONCUE.example.com/x", "own_host"],
  ])("%s is %s on a hosted deployment", (url, expected) => {
    expect(webhook(url)).toBe(expected);
  });

  it("lets a local stack deliver to a loopback listener, over http too", () => {
    expect(webhook("http://localhost:5299/hook", "local")).toBe("ok");
    expect(webhook("http://127.0.0.1:5299/hook", "local")).toBe("ok");
    expect(webhook("https://[::1]:5299/hook", "local")).toBe("ok");
    // Loopback only: a LAN address is refused even locally.
    expect(webhook("http://192.168.1.10/hook", "local")).toBe("not_https");
    expect(webhook("https://192.168.1.10/hook", "local")).toBe("address");
    expect(webhook("ftp://localhost/hook", "local")).toBe("not_https");
  });
});

describe("checkPushEndpoint", () => {
  it.each([
    ["https://fcm.googleapis.com/fcm/send/abc", "ok"],
    ["https://updates.push.services.mozilla.com/wpush/v2/abc", "ok"],
    ["https://web.push.apple.com/QGx", "ok"],
    ["https://wns2-par02p.notify.windows.com/w/?token=abc", "ok"],
    ["https://push.example.com/abc", "push_service"],
    ["https://fcm.googleapis.com.evil.com/abc", "push_service"],
    ["http://fcm.googleapis.com/fcm/send/abc", "not_https"],
    ["https://fcm.googleapis.com:8443/abc", "port"],
    ["https://127.0.0.1/abc", "address"],
  ])("%s is %s", (url, expected) => {
    expect(push(url)).toBe(expected);
  });

  it("lets a local stack send to the push double on loopback", () => {
    expect(push("http://127.0.0.1:5296/push/abc", "local")).toBe("ok");
    expect(push("http://127.0.0.1:5296/push/abc")).toBe("not_https");
  });
});
