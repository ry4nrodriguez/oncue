import { PACKAGE_REGISTRY_HOSTS } from "@oncue/protocol";
import { describe, expect, it } from "vitest";
import { allowlistFor, egressNote, GITHUB_API_HOST, oncueGitHosts } from "./egress";

describe("oncueGitHosts", () => {
  it("names the TLS clone host before the API host, once", () => {
    expect(oncueGitHosts("https://github.com/acme/widgets.git")).toEqual([
      "github.com",
      GITHUB_API_HOST,
    ]);
    expect(oncueGitHosts("https://api.github.com/acme/widgets.git")).toEqual([GITHUB_API_HOST]);
  });

  it("leaves out a plain-HTTP, unreadable, or missing clone origin", () => {
    expect(oncueGitHosts("http://127.0.0.1:5198/acme/widgets.git")).toEqual([GITHUB_API_HOST]);
    expect(oncueGitHosts("not a url")).toEqual([GITHUB_API_HOST]);
    expect(oncueGitHosts(null)).toEqual([GITHUB_API_HOST]);
  });
});

describe("allowlistFor", () => {
  const git = ["github.com", GITHUB_API_HOST];

  it("sends no list for all public HTTPS", () => {
    expect(allowlistFor("all_public_https", ["a.example.com"], git)).toBeNull();
  });

  it("is GitHub alone under none, whatever extra hosts are saved", () => {
    expect(allowlistFor("none", ["a.example.com"], git)).toEqual(git);
  });

  it("is GitHub, the registries, and the extra hosts once each under package managers", () => {
    const list = allowlistFor("package_managers", ["a.example.com", "registry.npmjs.org"], git);
    expect(list).toEqual([...git, ...PACKAGE_REGISTRY_HOSTS, "a.example.com"]);
  });
});

describe("egressNote", () => {
  it("says nothing under the default preset", () => {
    expect(egressNote("all_public_https", [])).toBeNull();
  });

  it("names None plainly, with OnCue and GitHub still reachable", () => {
    const note = egressNote("none", ["a.example.com"]);
    expect(note).toContain('"None"');
    expect(note).toContain("reaches only OnCue and GitHub");
    expect(note).toContain("TLS server name");
    expect(note).not.toContain("a.example.com");
  });

  it("lists the extra hosts under package managers, and none when there are none", () => {
    expect(egressNote("package_managers", ["a.example.com", "*.b.example.com"])).toContain(
      "and these hosts: a.example.com, *.b.example.com.",
    );
    const bare = egressNote("package_managers", []);
    expect(bare).toContain("Packagist). Everything else is blocked");
    expect(bare).not.toContain("these hosts");
  });
});
