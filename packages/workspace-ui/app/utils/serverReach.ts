// Telling "signed out" from "the server can't be reached", and where the
// screen for the second sends a person once it is reachable again.
//
// better-auth's client answers `getSession()` in three ways (probed against
// 1.7): a session, `{ data: null, error: null }` when the server says there is
// none (it hands back whatever JSON a 200 carried, so a proxy's own JSON
// arrives as `data` too), and `{ data: null, error: { status } }` when the request got an HTTP
// error, which includes the desktop app's forwarder answering 502 because the
// server gave no response. A request that gets no response at all in a browser
// rejects. Only the server's own answer that there is no session signs a person
// out; anything else leaves the question open.
//
// Relative imports only: plain unit tests load this file.

/** What asking for the session told us. */
export type SessionAnswer = "signed-in" | "signed-out" | "unreachable";

/** What better-auth's `getSession()` resolves with. */
export interface SessionResult {
  data: unknown;
  error: { status?: number } | null;
}

/** The screen shown instead of sign-in while the server can't be reached. */
export const SERVER_UNREACHABLE = "/unreachable";

/** Where the screen sends someone when nothing usable says where they were going. */
const AFTER_REACHING = "/workspace";

/** An answer that came back with an HTTP error: only 401 is about the session. */
function answerForError(status: number | undefined): SessionAnswer {
  return status === 401 ? "signed-out" : "unreachable";
}

/** An answer the server gave: a user, nobody, or a body that is not the API's. */
function answerForData(data: unknown): SessionAnswer {
  if (data === null || data === undefined) return "signed-out";
  // A captive portal or a proxy answers with its own page or JSON. The API's
  // answer always has a `user` field; anything without one is not its answer.
  if (typeof data !== "object" || !("user" in data)) return "unreachable";
  return data.user ? "signed-in" : "signed-out";
}

/** Read what `getSession()` resolved with. */
export function readSessionAnswer(result: SessionResult): SessionAnswer {
  return result.error ? answerForError(result.error.status) : answerForData(result.data);
}

/**
 * Ask for the session, counting a request that failed outright as unreachable,
 * and one with no answer after `withinMs`, when given.
 */
export async function askSession(
  getSession: () => Promise<SessionResult>,
  withinMs?: number,
): Promise<SessionAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<never>((_resolve, reject) => {
    if (withinMs !== undefined) timer = setTimeout(() => reject(new Error("no answer")), withinMs);
  });
  try {
    return readSessionAnswer(await Promise.race([getSession(), tooLong]));
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `value` when it is a path in this app, else `fallback`.
 *
 * Destinations arrive in the URL, so anything can be put there. Only a path on
 * this origin is followed: an absolute URL or a protocol-relative `//host` (or
 * `/\host`, which a browser reads the same way) would take a window that holds
 * the signed-in session somewhere else.
 */
export function inAppPath(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  if (value.startsWith("//") || value.startsWith("/\\")) return fallback;
  // Resolve it against a stand-in origin and keep it only if it stays there,
  // which also refuses control characters a browser strips before resolving.
  const base = "https://app.invalid";
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return fallback;
  }
  // Resolving can itself produce a `//host` path: `/x/..//evil.example` becomes
  // `//evil.example`. The check above ran on what was typed, so it runs again on
  // what came out.
  if (url.origin !== base || url.pathname.startsWith("//")) return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Whether a path is the screen itself, in any letter case and with a closing slash. */
function isUnreachableScreen(path: string): boolean {
  const { pathname } = new URL(path, "https://app.invalid");
  return pathname.toLowerCase().replace(/\/$/, "") === SERVER_UNREACHABLE;
}

/**
 * Where the screen sends someone once the server answers: the path they were
 * going to when it is one in this app other than the screen, else the workspace.
 */
export function unreachableDestination(to: unknown): string {
  const next = inAppPath(to, AFTER_REACHING);
  return isUnreachableScreen(next) ? AFTER_REACHING : next;
}

/** The query that sends the screen on to `to` afterwards. */
export function unreachableQuery(to: string): Record<string, string> {
  const next = unreachableDestination(to);
  return next === AFTER_REACHING && next !== to ? {} : { to: next };
}