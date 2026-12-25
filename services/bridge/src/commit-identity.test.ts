import { describe, expect, it } from "vitest";
import { isCommitIdentity } from "./commit-identity";

describe("isCommitIdentity (record 07)", () => {
  it("takes a GitHub login and its no-reply address", () => {
    expect(
      isCommitIdentity({ name: "octocat", email: "583231+octocat@users.noreply.github.com" }),
    ).toBe(true);
    expect(isCommitIdentity({ name: "Ada Lovelace", email: "ada@example.com" })).toBe(true);
  });

  it.each([
    ["not an object", "octocat"],
    ["null", null],
    ["no email", { name: "octocat" }],
    ["a name that is not a string", { name: 7, email: "a@b" }],
    ["an empty name", { name: "", email: "a@b" }],
    ["a name with spaces around it", { name: " octocat", email: "a@b" }],
    ["a name with a newline", { name: "oct\nocat", email: "a@b" }],
    ["a name with an angle bracket", { name: "oct<x>", email: "a@b" }],
    ["a name with a bidi override", { name: "oct‮ocat", email: "a@b" }],
    ["a name too long", { name: "x".repeat(101), email: "a@b" }],
    ["an address with a space", { name: "octocat", email: "a b@c" }],
    ["an address with an angle bracket", { name: "octocat", email: "a@b>" }],
    ["an address with no @", { name: "octocat", email: "octocat" }],
    ["an address too long", { name: "octocat", email: `${"a".repeat(251)}@b.c` }],
  ])("refuses %s", (_name, value) => {
    expect(isCommitIdentity(value)).toBe(false);
  });
});
