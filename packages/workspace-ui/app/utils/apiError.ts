/**
 * The message an API error carries for people (the route's `statusMessage`),
 * or null when it has none. A request made with `responseType: "text"` gets its
 * error body as text, so a JSON body is read out of the string too.
 */
function serverMessage(error: unknown): string | null {
  const data = (error as { data?: unknown } | null)?.data;
  const body = typeof data === "string" ? parseJson(data) : data;
  const message = (body as { statusMessage?: unknown } | null)?.statusMessage;
  return typeof message === "string" && message ? message : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The message an API error carries for people (the route's `statusMessage`),
 * or `fallback` when it has none — a network failure, or a response that
 * isn't the API's own.
 */
export function apiErrorMessage(error: unknown, fallback: string): string {
  return serverMessage(error) ?? fallback;
}

/** What a person is told when no answer came back from the server. */
export const CANT_REACH_SERVER =
  "Treehouse couldn’t be reached. Check your connection, then try again.";

/** Statuses that mean a gateway, not the API, answered: the server is out of reach. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/**
 * What to show a person for a failed request. Never the error's own message,
 * which for `$fetch` names the method, the internal address and the status
 * line. The API's own message for people is kept, whatever the status: the API
 * answers 502 itself when a file's bytes are missing. Without one, a request
 * that got no answer, or only a gateway's, says the server couldn't be reached;
 * anything else is `fallback`.
 */
export function errorForPeople(error: unknown, fallback: string): string {
  const message = serverMessage(error);
  if (message) return message;
  const status = httpStatus(error);
  return !status || GATEWAY_STATUSES.has(status) ? CANT_REACH_SERVER : fallback;
}

/** The HTTP status of a failed $fetch, whichever field this ofetch version sets. */
export function httpStatus(err: unknown): number | undefined {
  const e = err as { status?: number; statusCode?: number } | null;
  return e?.status ?? e?.statusCode;
}

/**
 * Why a workspace couldn't be loaded, in terms a person can act on: they
 * aren't a member (403), it doesn't exist (404), or Treehouse didn't answer
 * (anything else — offline, a 5xx, a timeout).
 */
export type WorkspaceLoadFailure = "no-access" | "not-found" | "unavailable";

/**
 * Classify a failed workspace read. Access and existence failures count even
 * over files already loaded: a persisted cache can hold files from before this
 * person was removed, and those must not stay on screen. A transient failure
 * with files already loaded is not a failure of the workspace — the last list
 * stays put and the next refetch tries again.
 */
export function workspaceLoadFailure(err: unknown, hasData: boolean): WorkspaceLoadFailure | null {
  const status = httpStatus(err);
  if (status === 403) return "no-access";
  if (status === 404) return "not-found";
  return hasData ? null : "unavailable";
}

/** Retry a failed read once, unless the answer was "no access" or "no such
 * workspace": asking again won't change it, it only delays saying so. */
export function retryUnlessRefused(failures: number, err: unknown): boolean {
  const status = httpStatus(err);
  return status !== 403 && status !== 404 && failures < 1;
}