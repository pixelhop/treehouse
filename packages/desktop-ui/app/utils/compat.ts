// The app's half of the version handshake with the server it is connected to
// (the levels and the rule are in shared/compat.ts): asking, where a verdict
// sends the window, and what the notice says.
//
// Relative imports only: plain unit tests load this file.
import { type CompatVerdict, judgeCompat } from "shared/compat";
import { AFTER_SIGN_IN, signInDestination } from "./signIn";

/** The page that says which of the two to update. */
export const UPDATE_REQUIRED = "/update-required";

/**
 * How long the first navigation of an app load waits for the server's answer.
 * A server on the same network answers well inside this, so the notice shows
 * before any other page. A slow server costs at most this much once, and the
 * answer is still acted on when it arrives.
 */
export const FIRST_ANSWER_WAIT_MS = 800;

/** How long the question itself may take before it counts as unanswered. */
const ASK_TIMEOUT_MS = 15_000;

/**
 * Ask the server for its levels and judge them, or null when it gave no answer.
 * Only an answer the server actually gave says anything. A request that fails
 * (offline, timed out, a 5xx, a body that is not JSON) is not a compatibility
 * problem, so a server that is merely down still shows the errors it shows
 * without this check.
 */
export async function askServerCompat(
  fetchFn: typeof fetch,
  apiBase: string,
): Promise<CompatVerdict | null> {
  try {
    const res = await fetchFn(`${apiBase}/api/health`, {
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return judgeCompat(await res.json());
  } catch {
    return null;
  }
}

/**
 * The verdict after asking. No answer leaves it as it was: it proves nothing
 * either way, so it must neither raise the notice nor take down one a real
 * answer raised ("Try again" pressed while offline).
 */
export function verdictAfter(
  previous: CompatVerdict | null,
  answer: CompatVerdict | null,
): CompatVerdict | null {
  return answer ?? previous;
}

/** The parts of a route the redirect decision reads. */
export interface RouteFacts {
  path: string;
  fullPath: string;
  query: Record<string, unknown>;
}

/**
 * Whether a path is the notice. The router serves the page in any letter case
 * and with a closing slash, so those count: missed, the notice would send the
 * person on to itself and show nothing.
 */
function isNotice(path: string): boolean {
  return path.toLowerCase().replace(/\/$/, "") === UPDATE_REQUIRED;
}

/**
 * Where a route goes for a verdict, or null to let it through. With something
 * to update, every route goes to the notice, which keeps where the person was
 * going in `to`. With nothing to update, or no answer yet, the notice sends
 * them on to `to` when it is a path in this app other than the notice, else to
 * the workspace.
 */
export function compatRedirect(verdict: CompatVerdict | null, route: RouteFacts): string | null {
  const onNotice = isNotice(route.path);
  if (verdict === "update-app" || verdict === "update-server") {
    return onNotice ? null : `${UPDATE_REQUIRED}?to=${encodeURIComponent(route.fullPath)}`;
  }
  if (!onNotice) return null;
  const next = signInDestination(route.query.to);
  return isNotice(new URL(next, "https://bundle.invalid").pathname) ? AFTER_SIGN_IN : next;
}

/** The host of the server's address, for naming it in the notice. */
function serverHost(serverAddress: string): string {
  try {
    return new URL(serverAddress).host || serverAddress;
  } catch {
    return serverAddress;
  }
}

/** What the notice says: a heading and its paragraphs. */
export interface CompatNotice {
  title: string;
  body: string[];
}

/** The notice for a verdict, or null when there is nothing to update. */
export function compatNotice(
  verdict: CompatVerdict | null,
  serverAddress: string,
): CompatNotice | null {
  const host = serverHost(serverAddress);
  if (verdict === "update-app") {
    return {
      title: "Update Treehouse to carry on",
      body: [
        `This version of the app is too old for the server at ${host}.`,
        "To update, click the Treehouse icon in the menu bar and choose the update item in its menu. It checks for a new version, or restarts the app into one that has already downloaded.",
      ],
    };
  }
  if (verdict === "update-server") {
    return {
      title: "This server needs updating",
      body: [
        `The server at ${host} runs an older version of Treehouse than this app needs.`,
        "Ask whoever runs it to update it, then try again.",
      ],
    };
  }
  return null;
}