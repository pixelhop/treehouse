// Pure decisions behind the session watcher (session-watch.ts): which cookie
// changes are worth checking, what the API's answer to "who is signed in?"
// means, and how the wait for a sign-in runs. No Electron here, so all three are
// unit-tested.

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

/** How long to wait before asking again after a lookup that failed. */
const RECHECK_MS = 3_000;

export interface SignInWait {
  /** Ask who is signed in. Rejects when it could not tell. */
  check: () => Promise<SessionVerdict>;
  /** Be told when the session may have changed. Returns the unsubscribe. */
  onCue: (listener: () => void) => () => void;
  /** Ends the wait quietly (the flow was superseded). */
  signal?: AbortSignal;
  /** Lets the caller reject the wait from outside. Returns the detach. */
  stop?: (reject: (err: Error) => void) => () => void;
  recheckMs?: number;
}

/**
 * Resolve once someone is signed in. Asks at once, and again on every cue.
 *
 * A lookup that fails is asked again after a short wait, for as long as it keeps
 * failing. Without that, a sign-in whose one lookup failed would never be
 * noticed: the cookie is already set, so no further cue comes, and the screen
 * would say "signed in" for ever.
 */
export function waitUntilSignedIn(wait: SignInWait): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let done = false;
    let checking = false;
    let again = false;
    let recheck: ReturnType<typeof setTimeout> | null = null;
    let uncue: (() => void) | undefined;
    let unstop: (() => void) | undefined;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      if (recheck) clearTimeout(recheck);
      uncue?.();
      wait.signal?.removeEventListener("abort", onAbort);
      unstop?.();
      fn();
    };
    const check = (): void => {
      if (done) return;
      if (checking) {
        again = true;
        return;
      }
      if (recheck) clearTimeout(recheck);
      recheck = null;
      checking = true;
      void wait
        .check()
        .then(
          (verdict) => {
            if (verdict === "signed-in") finish(resolve);
          },
          () => {
            if (!done) recheck = setTimeout(check, wait.recheckMs ?? RECHECK_MS);
          },
        )
        .finally(() => {
          checking = false;
          if (again) {
            again = false;
            check();
          }
        });
    };
    const onAbort = () => finish(resolve);
    if (wait.signal?.aborted) {
      resolve();
      return;
    }
    wait.signal?.addEventListener("abort", onAbort, { once: true });
    unstop = wait.stop?.((err) => finish(() => reject(err)));
    uncue = wait.onCue(check);
    check();
  });
}