// Pure decisions behind the session watcher (session-watch.ts): which cookie
// changes are worth checking, and what the API's answer to "who is signed in?"
// means. No Electron here, so both are unit-tested.

/**
 * Whether a cookie is better-auth's session cookie.
 *
 * Its name is `<prefix>.session_token`, with a `__Secure-` prefix on https, and
 * the prefix is configurable on the server, so the suffix is what identifies it.
 */
export function isSessionCookieName(name: string): boolean {
  return name === "session_token" || name.endsWith(".session_token");
}

export type SessionVerdict = "signed-in" | "signed-out";

/**
 * Read the API's answer to `GET /api/auth/get-session`.
 *
 * better-auth answers 200 with `null` when nobody is signed in, and with
 * `{ session, user }` when someone is. A 401 means the same as `null`. Anything
 * else says nothing about the session (the server is down or misbehaving), so it
 * throws and the caller treats it as "could not tell", never as "signed out":
 * showing sign-in to someone who is only offline would be wrong.
 */
export function sessionVerdict(status: number, body: unknown): SessionVerdict {
  if (status === 401) return "signed-out";
  if (status < 200 || status >= 300) {
    throw new Error(`Treehouse couldn't check your sign-in (HTTP ${status}).`);
  }
  if (body === null || typeof body !== "object") return "signed-out";
  const user = (body as { user?: { id?: unknown } }).user;
  return user && typeof user.id === "string" && user.id !== "" ? "signed-in" : "signed-out";
}