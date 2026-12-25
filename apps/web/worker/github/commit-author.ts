// Who a session's commits say wrote them (record 07): the person who owns
// the session, at their GitHub no-reply address, with OnCue as the committer.

/** A commit's author as the bridge writes it into Git. */
export interface CommitAuthor {
  readonly name: string;
  readonly email: string;
}

/**
 * GitHub's own rule for a user's login: letters, digits, and single inner
 * hyphens, at most 39 characters. Anything else never reaches a commit.
 */
export function isGitHubLogin(login: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(login);
}

/**
 * The verified GitHub user as a commit author: their login and the ID-based
 * no-reply address GitHub attributes to their account. Null without a usable
 * login or id, and the bridge then keeps OnCue as the author.
 */
export function commitAuthorFor(githubUserId: number, login: string | null): CommitAuthor | null {
  if (
    login === null ||
    !isGitHubLogin(login) ||
    !Number.isSafeInteger(githubUserId) ||
    githubUserId <= 0
  ) {
    return null;
  }
  return { name: login, email: `${githubUserId}+${login}@users.noreply.github.com` };
}
