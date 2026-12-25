import { afterEach, describe, expect, it } from "@jest/globals";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { GitHubPicture, githubPictureUrl, noteGitHubLogin } from "./github-picture";

afterEach(() => {
  noteGitHubLogin(null);
});

describe("the menu's GitHub picture", () => {
  it("draws the person icon until /api/me names a GitHub user, then their picture", async () => {
    await render(<GitHubPicture size={40} />);
    expect(screen.queryByTestId("github-picture")).toBeNull();
    await act(async () => noteGitHubLogin("mona"));
    const picture = screen.getByTestId("github-picture");
    expect(picture.props.source).toEqual({ uri: githubPictureUrl("mona", 120) });
  });

  it("falls back to the person icon when the picture cannot load", async () => {
    noteGitHubLogin("octocat");
    await render(<GitHubPicture size={40} />);
    await fireEvent(screen.getByTestId("github-picture"), "error");
    expect(screen.queryByTestId("github-picture")).toBeNull();
  });

  it("puts only a real GitHub login in the address", async () => {
    for (const bad of ["../etc", "a b", "", "x".repeat(40), "-leading"]) {
      noteGitHubLogin(bad);
      await render(<GitHubPicture size={40} />);
      expect(screen.queryByTestId("github-picture")).toBeNull();
    }
    expect(githubPictureUrl("mona", 80)).toBe("https://avatars.githubusercontent.com/mona?s=80");
  });

  it("prefers the signed-in account's own picture, and hears it change", async () => {
    let picture: string | null = "https://img.clerk.com/me";
    const listeners = new Set<() => void>();
    const account = {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      pictureUrl: () => picture,
    };
    noteGitHubLogin("octocat");
    await render(<GitHubPicture size={40} auth={account} />);
    expect(screen.getByTestId("github-picture").props.source).toEqual({
      uri: "https://img.clerk.com/me",
    });
    picture = null;
    await act(async () => {
      for (const listener of listeners) {
        listener();
      }
    });
    expect(screen.getByTestId("github-picture").props.source).toEqual({
      uri: githubPictureUrl("octocat", 120),
    });
  });

  it("falls back to the GitHub login's picture when the account's cannot load, then to the icon", async () => {
    noteGitHubLogin("octocat");
    await render(
      <GitHubPicture
        size={40}
        auth={{ subscribe: () => () => undefined, pictureUrl: () => "https://img.clerk.com/me" }}
      />,
    );
    await fireEvent(screen.getByTestId("github-picture"), "error");
    expect(screen.getByTestId("github-picture").props.source).toEqual({
      uri: githubPictureUrl("octocat", 120),
    });
    await fireEvent(screen.getByTestId("github-picture"), "error");
    expect(screen.queryByTestId("github-picture")).toBeNull();
  });

  it("uses the GitHub login alone with a sign-in that knows no picture, as the stand-in's", async () => {
    noteGitHubLogin("mona");
    await render(<GitHubPicture size={40} auth={{ subscribe: () => () => undefined }} />);
    expect(screen.getByTestId("github-picture").props.source).toEqual({
      uri: githubPictureUrl("mona", 120),
    });
  });
});
