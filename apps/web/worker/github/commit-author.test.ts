import { describe, expect, it } from "vitest";
import { commitAuthorFor, isGitHubLogin } from "./commit-author";

describe("the session owner as a commit author (record 07)", () => {
  it("uses the login and the ID-based no-reply address", () => {
    expect(commitAuthorFor(583231, "octocat")).toEqual({
      name: "octocat",
      email: "583231+octocat@users.noreply.github.com",
    });
  });

  it.each([
    ["no login yet", 42, null],
    ["a login GitHub would not give", 42, "-octocat"],
    ["a login with a space", 42, "octo cat"],
    ["an id that is not positive", 0, "octocat"],
    ["an id that is not a whole number", 4.2, "octocat"],
  ])("keeps OnCue as the author with %s", (_name, id, login) => {
    expect(commitAuthorFor(id, login)).toBeNull();
  });

  it("judges logins as GitHub does", () => {
    for (const good of ["octocat", "a", "a-b", "A1-b2-c3", "x".repeat(39)]) {
      expect(isGitHubLogin(good), good).toBe(true);
    }
    for (const bad of ["", "-a", "a-", "a--b", "a_b", "x".repeat(40), "a@b", "a\nb"]) {
      expect(isGitHubLogin(bad), bad).toBe(false);
    }
  });
});
