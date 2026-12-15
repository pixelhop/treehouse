import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, protocol, session, type OnBeforeSendHeadersListenerDetails } from "electron";
import { hasBundle, injectRendererConfig, mimeType, resolveBundleFile } from "./bundle-files";
import { BUNDLE_ORIGIN, BUNDLE_SCHEME, bundleOrigin } from "./bundle-urls";
import { uniqueDownloadPath } from "./downloads";
import { e2eEnabled } from "./e2e";
import {
  FRAME_STAMP_HEADER,
  frameFacts,
  frameStamp,
  mayForward,
  parseFrameStamp,
} from "./forward-guard";
import {
  downstreamResponse,
  failureResponse,
  isFailedNavigation,
  loggablePath,
  textResponse,
  upstreamFailure,
  upstreamInit,
  upstreamUrl,
} from "./forwarder";
import { normalizeOrigin, type TrustedOrigins } from "./origins";
import { WORKSPACE_PARTITION } from "./security";

// Serves the bundled workspace UI (packages/desktop-ui) inside the workspace
// window, and forwards its API calls through the main process.
//
//    treehouse-app://app/…       the generated UI, with SPA fallback
//    treehouse-app://app/api/…   forwarded to the real API with the session
//                                cookie from the workspace partition
//
// The API only trusts the web app's origin and its session cookie is
// `SameSite=Lax`, so a page on a custom scheme cannot call it directly. The
// main process can: `ses.fetch` on the workspace partition sends that
// partition's cookies, and the cookie never reaches renderer JavaScript.
// Signing in on the bundle's own pages goes through the forwarder too, so the
// session cookie lands in the partition, where the main process can also use it
// (the session watcher, the folder key's mint). Web app pages run in the same
// partition, so signing in on one of those signs the bundle in as well.
//
// The forwarder is ambient authority, and the guard (forward-guard.ts) is the
// only thing standing in front of it. Every forwarded request passes it first.

/**
 * Register the scheme. Must run before the app is ready.
 *
 * - `standard`: real origins, relative URLs and `location.origin`, like https.
 * - `secure`: a secure context, so clipboard, `crypto.randomUUID` and the rest
 *   of the platform behave as they do on https.
 * - `supportFetchAPI`, `corsEnabled`: the UI calls `/api` with fetch.
 * - `stream`: media range requests and large downloads stream.
 * - `codeCache`: V8 caches compiled scripts across launches.
 */
export function registerBundleScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: BUNDLE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache: true,
      },
    },
  ]);
}

/**
 * Where the generated UI lives. A packaged app carries it as an extra resource
 * (electron-builder.yml); a dev run reads the build output of
 * packages/desktop-ui directly, next to this package.
 */
function bundleDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, "ui")
    : join(__dirname, "..", "..", "desktop-ui", ".output", "public");
}

/**
 * The server the bundle is pointed at: where `/api` goes, and the web app's
 * origin, which the API trusts and the UI uses for shareable links. It follows
 * the workspace window (see `openWorkspaceWindow`), whose navigation allow-list
 * is built from the same origins.
 */
let target: TrustedOrigins | null = null;

export function setBundleTarget(origins: TrustedOrigins): void {
  target = origins;
}

/** The server the bundle forwards to, or null before any window has opened. */
export function bundleTarget(): TrustedOrigins | null {
  return target;
}

/** Per-launch secret that proves a frame stamp was written by webRequest. */
const STAMP_NONCE = randomUUID();

function sameOrigin(url: string, origin: string): boolean {
  const o = normalizeOrigin(url);
  return o !== null && o === normalizeOrigin(origin);
}

/** Whether the requesting frame is the top frame, or null when unknown. */
function frameOf(details: OnBeforeSendHeadersListenerDetails): { isTop: boolean } | null {
  try {
    return details.frame ? { isTop: details.frame.parent === null } : null;
  } catch {
    // A frame that has navigated away or been destroyed throws on access.
    return null;
  }
}

/**
 * The partition's single `onBeforeSendHeaders` listener (a session keeps only
 * one, so both jobs live here).
 *
 * 1. Stamp every request to the bundle scheme with the frame it came from. Any
 *    stamp the page sent itself is removed first, so only this one survives.
 * 2. Give the main process's own requests to the API the `Origin` the API
 *    trusts. Set here rather than on `ses.fetch`: an `Origin` in the fetch
 *    options makes Chromium treat the request as CORS, which breaks custom
 *    headers. Requests with a webContents are the pages' own and are left
 *    exactly as they are.
 */
function requestHeadersFor(details: OnBeforeSendHeadersListenerDetails): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(details.requestHeaders)) {
    if (k.toLowerCase() !== FRAME_STAMP_HEADER) headers[k] = v;
  }
  if (bundleOrigin(details.url) !== null) {
    const facts = frameFacts(details.resourceType, frameOf(details));
    if (facts) headers[FRAME_STAMP_HEADER] = frameStamp(STAMP_NONCE, facts);
    return headers;
  }
  const fromMain = details.webContentsId === undefined;
  const hasOrigin = Object.keys(headers).some((k) => k.toLowerCase() === "origin");
  if (fromMain && target && !hasOrigin && sameOrigin(details.url, target.api)) {
    headers.Origin = new URL(target.app).origin;
  }
  return headers;
}

/** Told the status of a top-frame navigation to `/api` that failed. */
let failedNavigationHandler: ((status: number) => void) | null = null;

/**
 * Register what happens when a download link (a top-frame navigation to an
 * attachment URL) gets an error instead of a file. The window stays where it
 * was: the navigation is answered with 204 No Content, which Chromium does not
 * commit, so the handler only has to say what went wrong.
 */
export function setFailedNavigationHandler(handler: (status: number) => void): void {
  failedNavigationHandler = handler;
}

async function forward(req: Request, url: URL): Promise<Response> {
  const frame = parseFrameStamp(req.headers.get(FRAME_STAMP_HEADER), STAMP_NONCE);
  const verdict = mayForward(
    {
      method: req.method,
      initiatorOrigin: (req as Request & { initiatorOrigin?: string }).initiatorOrigin,
      frame,
    },
    BUNDLE_ORIGIN,
  );
  if (!verdict.ok) {
    console.warn(`[bundle] refused ${req.method} ${loggablePath(url.pathname)}: ${verdict.reason}`);
    return textResponse(403, "Forbidden");
  }
  const res = await forwardToApi(req, url);
  if (!isFailedNavigation(frame, res.status)) return res;
  void res.body?.cancel();
  console.warn(`[download] ${loggablePath(url.pathname)} failed with ${res.status}`);
  failedNavigationHandler?.(res.status);
  return new Response(null, { status: 204 });
}

async function forwardToApi(req: Request, url: URL): Promise<Response> {
  if (!target) return textResponse(503, "Treehouse is not connected to a server yet.");
  const api = target.api;
  try {
    const res = await session
      .fromPartition(WORKSPACE_PARTITION)
      .fetch(upstreamUrl(req.url, api), upstreamInit(req));
    return downstreamResponse(res, req.method);
  } catch (err) {
    const failure = upstreamFailure(err, req.signal.aborted);
    const where = `${req.method} ${loggablePath(url.pathname)}`;
    if (failure === "redirect") console.warn(`[bundle] refused a redirect for ${where}`);
    else if (failure === "unreachable") {
      console.error(
        `[bundle] forwarding ${where} failed:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    return failureResponse(failure);
  }
}

/** HTML pages, read once: the runtime configuration is written in per serve. */
const htmlCache = new Map<string, string>();

function serveFile(dir: string, pathname: string): Response {
  if (!hasBundle(dir)) {
    console.error(`[bundle] no generated UI at ${dir}`);
    return textResponse(
      500,
      "The app's interface is missing. Run: pnpm --filter desktop-ui run generate",
    );
  }
  const file = resolveBundleFile(dir, pathname);
  if (file.kind === "bad-request") return textResponse(400, "Bad request");
  if (file.kind === "not-found") return textResponse(404, "Not found");
  const type = mimeType(file.path);
  if (!type.startsWith("text/html")) {
    return new Response(readFileSync(file.path), { headers: { "content-type": type } });
  }
  let html = htmlCache.get(file.path);
  if (html === undefined) {
    html = readFileSync(file.path, "utf8");
    htmlCache.set(file.path, html);
  }
  const page = target
    ? injectRendererConfig(html, { webOrigin: new URL(target.app).origin, serverUrl: target.api })
    : html;
  return new Response(page, { headers: { "content-type": type, "cache-control": "no-store" } });
}

/** Where downloads go. The e2e harness keeps them inside its sandboxed home. */
function downloadsDir(): string {
  return e2eEnabled() ? join(homedir(), "Downloads") : app.getPath("downloads");
}

/**
 * Serve the bundle and its forwarder on the workspace partition. Call once,
 * after the app is ready and before the workspace window loads anything.
 */
export function installBundleServer(): void {
  const ses = session.fromPartition(WORKSPACE_PARTITION);
  const dir = bundleDir();

  ses.webRequest.onBeforeSendHeaders((details, callback) =>
    callback({ requestHeaders: requestHeadersFor(details) }),
  );

  ses.protocol.handle(BUNDLE_SCHEME, (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return forward(req, url);
    if (req.method !== "GET" && req.method !== "HEAD")
      return textResponse(405, "Method not allowed");
    return serveFile(dir, url.pathname);
  });

  // A download in the window (a `download` link, or a navigation to a file the
  // server sends as an attachment) is saved straight to Downloads, as a browser
  // does by default, and the Dock's Downloads stack bounces when it is done.
  // Without a save path Electron asks with a save dialog every time.
  ses.on("will-download", (_event, item) => {
    const path = uniqueDownloadPath(downloadsDir(), item.getFilename(), existsSync);
    item.setSavePath(path);
    item.once("done", (_e, state) => {
      if (state === "completed") app.dock?.downloadFinished(path);
      else console.warn(`[download] ${state}`);
    });
  });
}