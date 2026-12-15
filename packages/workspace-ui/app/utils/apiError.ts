/**
 * The message an API error carries for people (the route's `statusMessage`),
 * or `fallback` when it has none — a network failure, or a response that
 * isn't the API's own.
 */
export function apiErrorMessage(error: unknown, fallback: string): string {
  const message = (error as { data?: { statusMessage?: unknown } } | null)?.data?.statusMessage;
  return typeof message === "string" && message ? message : fallback;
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