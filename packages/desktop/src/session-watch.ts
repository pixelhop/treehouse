import { session } from "electron";
import { WORKSPACE_PARTITION } from "./security";
import { isSessionCookieName, sessionVerdict, type SessionVerdict } from "./session-state";

// Knowing when the person has signed in, without polling.
//
// Signing in on the bundle's set-up screen goes through the API forwarder, whose
// `ses.fetch` stores the API's `Set-Cookie` in the workspace partition's cookie
// jar. Any change to that jar fires the session's cookie `changed` event; a
// change to the session cookie is the cue to ask the API who is signed in. The
// cookie is only a cue: the answer from `get-session` is what counts, so an
// expired or revoked cookie never reads as signed in.

/** How long a lookup of the session may take. */
const CHECK_TIMEOUT_MS = 15_000;
/** Cookie writes come in bursts (set, then refreshed); check once they settle. */
const SETTLE_MS = 150;

const listeners = new Set<() => void>();
let installed = false;
let settleTimer: ReturnType<typeof setTimeout> | null = null;

/** Start watching the partition's cookie jar. Call once, after the app is ready. */
export function installSessionWatcher(): void {
  if (installed) return;
  installed = true;
  session.fromPartition(WORKSPACE_PARTITION).cookies.on("changed", (_e, cookie) => {
    if (!isSessionCookieName(cookie.name)) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      // A listener may remove itself while this runs, which a Set allows.
      for (const listener of listeners) listener();
    }, SETTLE_MS);
  });
}

/**
 * Ask the API who is signed in, with the partition's session. Throws when the
 * API could not be asked or gave no usable answer.
 */
export async function checkSession(
  apiOrigin: string,
  signal?: AbortSignal,
): Promise<SessionVerdict> {
  const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const res = await session
    .fromPartition(WORKSPACE_PARTITION)
    .fetch(`${apiOrigin}/api/auth/get-session`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  const body: unknown = res.ok ? await res.json().catch(() => null) : null;
  return sessionVerdict(res.status, body);
}

/** Whether someone is signed in, treating "could not tell" as no. For resume
 * facts only, where a wrong "no" costs one more look at the sign-in step. */
export async function isSignedIn(apiOrigin: string | undefined): Promise<boolean> {
  if (!apiOrigin) return false;
  try {
    return (await checkSession(apiOrigin)) === "signed-in";
  } catch {
    return false;
  }
}

/**
 * Resolve once someone is signed in, checked with the API. Resolves at once when
 * someone already is, and returns quietly when `signal` aborts. `stop` rejects
 * the wait from outside (the window it was shown in closed).
 *
 * A failed check while waiting is not fatal: the person may be mid-way through
 * signing in on a flaky connection, and the next cookie change checks again.
 */
export function waitForSignIn(
  apiOrigin: string,
  opts: { signal?: AbortSignal; stop?: (reject: (err: Error) => void) => () => void },
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let done = false;
    let checking = false;
    let again = false;
    let unstop: (() => void) | undefined;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      listeners.delete(check);
      opts.signal?.removeEventListener("abort", onAbort);
      unstop?.();
      fn();
    };
    const check = (): void => {
      if (done) return;
      if (checking) {
        again = true;
        return;
      }
      checking = true;
      void checkSession(apiOrigin, opts.signal)
        .then((verdict) => {
          if (verdict === "signed-in") finish(resolve);
        })
        .catch(() => {})
        .finally(() => {
          checking = false;
          if (again) {
            again = false;
            check();
          }
        });
    };
    const onAbort = () => finish(resolve);
    if (opts.signal?.aborted) {
      resolve();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    unstop = opts.stop?.((err) => finish(() => reject(err)));
    listeners.add(check);
    check();
  });
}