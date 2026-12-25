/**
 * Who a commit the bridge makes says wrote it (record 07): the session owner,
 * sent by the object with the git grant, or OnCue. Node-free, because the
 * frame parser judges it too.
 */

/** Who a commit says wrote it. */
export interface CommitIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * A name and address git writes as they are: no control character, angle
 * bracket, or newline that could end the header early, and an address of the
 * usual `local@host` shape. The object sends the session owner's GitHub
 * login and no-reply address (record 07); anything else is dropped.
 */
export function isCommitIdentity(value: unknown): value is CommitIdentity {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { name, email } = value as Record<string, unknown>;
  return (
    typeof name === "string" &&
    typeof email === "string" &&
    name.length > 0 &&
    name.length <= 100 &&
    name.trim() === name &&
    !/[\p{Cc}\p{Cf}<>]/u.test(name) &&
    email.length <= 254 &&
    /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(email)
  );
}
