import { safeParse } from "valibot";
import { describe, expect, it } from "vitest";
import {
  egressHostSchema,
  egressPresetSchema,
  isEgressHost,
  isEgressPreset,
  MAX_EGRESS_DOMAINS,
  MAX_EGRESS_EXTRA_HOSTS,
  PACKAGE_REGISTRY_HOSTS,
  parseEgressHost,
  parseEgressHosts,
} from "./egress";

describe("parseEgressHost", () => {
  it.each([
    ["example.com", "example.com"],
    ["  API.Example.COM  ", "api.example.com"],
    ["*.example.com", "*.example.com"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    ["a-b.c-d.example.co.uk", "a-b.c-d.example.co.uk"],
    ["123.example.com", "123.example.com"],
    [`${"a".repeat(63)}.example.com`, `${"a".repeat(63)}.example.com`],
  ])("accepts %j as %j", (text, host) => {
    expect(parseEgressHost(text)).toEqual({ kind: "ok", host });
  });

  it.each([
    ["", "empty"],
    ["   ", "empty"],
    ["https://example.com", "scheme"],
    ["example.com/path", "path"],
    ["example.com:443", "port"],
    ["10.0.0.1", "ip_address"],
    ["169.254.169.254", "ip_address"],
    ["[::1]", "ip_address"],
    ["::1", "ip_address"],
    ["fe80::1:2", "ip_address"],
    ["*", "wildcard_only"],
    ["*.", "wildcard_only"],
    ["bücher.example", "not_ascii"],
    ["exa mple.com", "not_ascii"],
    [`${"a.".repeat(127)}com`, "too_long"],
    ["localhost", "not_a_host"],
    ["example", "not_a_host"],
    ["example.com.", "not_a_host"],
    [".example.com", "not_a_host"],
    ["**.example.com", "not_a_host"],
    ["a.*.example.com", "not_a_host"],
    ["-bad.example.com", "not_a_host"],
    ["bad-.example.com", "not_a_host"],
    ["ex_ample.com", "not_a_host"],
    [`${"a".repeat(64)}.example.com`, "not_a_host"],
  ])("refuses %j as %s", (text, problem) => {
    expect(parseEgressHost(text)).toEqual({ kind: "invalid", problem });
  });
});

describe("isEgressHost", () => {
  it("takes only what is already lower-case and trimmed, as stored", () => {
    expect(isEgressHost("example.com")).toBe(true);
    expect(isEgressHost("Example.com")).toBe(false);
    expect(isEgressHost(" example.com")).toBe(false);
    expect(isEgressHost(`${"a.".repeat(127)}com`)).toBe(false);
  });
});

describe("parseEgressHosts", () => {
  it("skips blank lines and keeps each host once, in first order", () => {
    expect(parseEgressHosts(["b.example.com", "", "A.example.com", "  ", "b.example.com"])).toEqual(
      {
        kind: "ok",
        hosts: ["b.example.com", "a.example.com"],
      },
    );
    expect(parseEgressHosts([])).toEqual({ kind: "ok", hosts: [] });
  });

  it("names the first bad line, trimmed", () => {
    expect(parseEgressHosts(["ok.example.com", " http://x.com ", "10.0.0.1"])).toEqual({
      kind: "invalid",
      entry: "http://x.com",
      problem: "scheme",
    });
  });

  it("allows the limit and refuses one more", () => {
    const hosts = Array.from({ length: MAX_EGRESS_EXTRA_HOSTS + 1 }, (_, i) => `h${i}.example.com`);
    expect(parseEgressHosts(hosts.slice(0, MAX_EGRESS_EXTRA_HOSTS)).kind).toBe("ok");
    expect(parseEgressHosts(hosts)).toEqual({ kind: "too_many" });
  });
});

describe("the presets and the registry list", () => {
  it("knows its three presets", () => {
    expect(isEgressPreset("all_public_https")).toBe(true);
    expect(isEgressPreset("package_managers")).toBe(true);
    expect(isEgressPreset("none")).toBe(true);
    expect(isEgressPreset("open")).toBe(false);
    expect(isEgressPreset(1)).toBe(false);
    expect(safeParse(egressPresetSchema, "none").success).toBe(true);
    expect(safeParse(egressPresetSchema, "all").success).toBe(false);
  });

  it("lists registries that are hosts, once each, within the limit with every extra host", () => {
    for (const host of PACKAGE_REGISTRY_HOSTS) {
      expect(isEgressHost(host), host).toBe(true);
    }
    expect(new Set(PACKAGE_REGISTRY_HOSTS).size).toBe(PACKAGE_REGISTRY_HOSTS.length);
    // Two GitHub hosts beside the registries and the extras.
    expect(PACKAGE_REGISTRY_HOSTS.length + MAX_EGRESS_EXTRA_HOSTS + 2).toBeLessThanOrEqual(
      MAX_EGRESS_DOMAINS,
    );
  });

  it("checks a host in a payload", () => {
    expect(safeParse(egressHostSchema, "*.example.com").success).toBe(true);
    expect(safeParse(egressHostSchema, "*").success).toBe(false);
  });
});
