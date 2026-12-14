// The header and URL rules of the API forwarder (bundle-server.ts wires them to
// Electron). Pure, so each rule is unit-tested.

import { FRAME_STAMP_HEADER, type FrameFacts } from "./forward-guard";

/**
 * Request headers the renderer sent that must not reach the API.
 *
 * - `cookie`: the partition's cookie jar supplies the session; a page-supplied
 *   cookie header has no business overriding it.
 * - `origin`, `referer`: they name `treehouse-app://app`, which the API does not
 *   trust. The trusted web origin is added later, by webRequest, where setting
 *   it does not turn the request into a CORS request (see bundle-server.ts).
 * - `host`, `connection`, `content-length`: hop-by-hop or derived; the network
 *   stack sets its own.
 * - the frame stamp: a per-launch secret. It never leaves the main process.
 * - `x-treehouse-byte-redirect`: asks the API to answer with a redirect to the
 *   download host. The forwarder cannot pass a redirect on (see
 *   `upstreamFailure`), so the API is never invited to send one.
 * - `sec-fetch-*` (below): Chromium computes its own for the outgoing request.
 */
const DROPPED_REQUEST_HEADERS = new Set([
  "cookie",
  "origin",
  "referer",
  "host",
  "connection",
  "content-length",
  "x-treehouse-byte-redirect",
  FRAME_STAMP_HEADER,
]);

export function forwardedRequestHeaders(incoming: Headers): Headers {
  const out = new Headers();
  incoming.forEach((value, key) => {
    const k = key.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(k) || k.startsWith("sec-fetch-")) return;
    out.append(key, value);
  });
  return out;
}

/**
 * Response headers the renderer must not see.
 *
 * - `set-cookie`: the session cookie is stored in the partition's jar by the
 *   main process's own request. Passing it on would hand it to renderer code,
 *   which is exactly what the forwarder exists to prevent.
 * - `set-auth-jwt`, `set-auth-token`: better-auth's session JWT and bearer
 *   token. The API does not expose them to the web app's scripts (CORS leaves
 *   them out), and the bundle's scripts get no more than the web app's.
 * - `access-control-*`: they name the web app's origin, which means nothing on
 *   the bundle, whose requests to itself are same-origin.
 * - `content-encoding`, `transfer-encoding`, `connection`, `keep-alive`: the
 *   main process's fetch has already decoded and de-chunked the body, so these
 *   would make the renderer decode it a second time. `content-length` goes too
 *   when the body was encoded, because it states the encoded length.
 */
const DROPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "set-cookie2",
  "set-auth-jwt",
  "set-auth-token",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

export function forwardedResponseHeaders(upstream: Headers): Headers {
  const encoded = upstream.has("content-encoding");
  const out = new Headers();
  upstream.forEach((value, key) => {
    const k = key.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.has(k) || k.startsWith("access-control-")) return;
    if (k === "content-length" && encoded) return;
    out.append(key, value);
  });
  return out;
}

/**
 * The API URL a bundle `/api/*` request is forwarded to.
 *
 * Joined as strings onto the API's base URL (the descriptor's `apiUrl`, which
 * the web app also joins `/api/…` onto), not resolved with `new URL(path,
 * base)`: a path starting `//` would resolve as a protocol-relative URL and send
 * the request, cookies and all, to whatever host it names.
 */
export function upstreamUrl(bundleRequestUrl: string, apiBase: string): string {
  const u = new URL(bundleRequestUrl);
  return `${apiBase.replace(/\/+$/, "")}${u.pathname}${u.search}`;
}

/** A plain-text response, for the forwarder's own refusals and failures. */
export function textResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/**
 * The options for the main process's request to the API, built from the
 * renderer's request: its method, its body (streamed), its headers minus the
 * dropped ones, and its abort signal.
 *
 * `redirect: "error"`: the forwarder never follows a redirect. Following one
 * would serve another origin's response as the bundle's own `/api`, so an open
 * redirect on the API would become script on the bundle origin. Nor can it hand
 * the redirect back: Electron's `ses.fetch` rejects a redirect under "manual"
 * as well, rather than returning the 3xx. So a redirect is refused
 * (`upstreamFailure`).
 */
export function upstreamInit(req: Request): RequestInit {
  const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body !== null;
  return {
    method: req.method,
    headers: forwardedRequestHeaders(req.headers),
    body: hasBody ? req.body : undefined,
    // A streamed request body needs half-duplex (undici's rule, which
    // `ses.fetch` follows). Not in the DOM RequestInit type.
    ...(hasBody ? ({ duplex: "half" } as RequestInit) : {}),
    redirect: "error",
    credentials: "include",
    signal: req.signal,
  };
}

/** Statuses whose response must not carry a body. */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * The renderer's response to an API answer. An informational status cannot be
 * handed back through a protocol handler, so it becomes a 502. A HEAD answer or
 * a null-body status gets no body.
 */
export function downstreamResponse(res: Response, method: string): Response {
  if (res.status < 200) return textResponse(502, "The server sent a response Treehouse can't use.");
  const bodyless = NULL_BODY.has(res.status) || method === "HEAD";
  return new Response(bodyless ? null : res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: forwardedResponseHeaders(res.headers),
  });
}

/** Why a request to the API produced no response. */
export type UpstreamFailure = "cancelled" | "redirect" | "unreachable";

/**
 * Classify a rejected `ses.fetch`. A redirect is recognised by Electron's error
 * message, the only signal it gives: "Attempted to redirect, but redirect
 * policy was 'error'" in Electron 45. Should that wording change, a redirect is
 * reported as "unreachable" instead, which is still a refusal.
 */
export function upstreamFailure(err: unknown, aborted: boolean): UpstreamFailure {
  if (aborted) return "cancelled";
  const message = err instanceof Error ? err.message : String(err);
  return /redirect/i.test(message) ? "redirect" : "unreachable";
}

/** The renderer's response when the API produced none. */
export function failureResponse(failure: UpstreamFailure): Response {
  switch (failure) {
    case "cancelled":
      return textResponse(499, "Cancelled");
    case "redirect":
      return textResponse(
        502,
        "The server answered with a redirect, which Treehouse doesn't follow here.",
      );
    case "unreachable":
      return textResponse(502, "Treehouse couldn't reach the server.");
  }
}

/**
 * Whether an answer is a download link's failure: a top-frame navigation to
 * `/api` (only download links make one) that got an error status instead of a
 * file. Committing that navigation would leave a chrome-less window on a line of
 * text or JSON with no way back. A cancelled request (499) is not a failure.
 */
export function isFailedNavigation(frame: FrameFacts | null, status: number): boolean {
  return frame?.resourceType === "mainFrame" && status >= 400 && status !== 499;
}

/** Path segments after which an API path carries a file name or a secret token. */
const PRIVATE_AFTER = new Set(["files", "share", "invites"]);

/**
 * A request path fit for the app log, which is what a user attaches to a bug
 * report ("Show Logs in Finder"). File paths, share tokens and invite tokens
 * stay out of it: everything after `/files/`, `/share/` or `/invites/` becomes
 * "…". Callers pass a pathname, so the query string is never logged.
 */
export function loggablePath(pathname: string): string {
  const segments = pathname.split("/");
  const cut = segments.findIndex((s, i) => i < segments.length - 1 && PRIVATE_AFTER.has(s));
  return cut === -1 ? pathname : [...segments.slice(0, cut + 1), "…"].join("/");
}