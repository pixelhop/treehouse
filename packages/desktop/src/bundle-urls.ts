// Addresses of the bundled workspace UI (packages/desktop-ui), which the main
// process serves from a privileged custom scheme (see bundle-server.ts).
//
// Pure and free of Node and Electron imports: the preload imports this module,
// and the preload runs in the sandboxed renderer.

/** The scheme the bundled UI is served from. */
export const BUNDLE_SCHEME = "treehouse-app";

/**
 * The bundled UI's origin, exactly as Chromium reports it (`location.origin`,
 * `initiatorOrigin`).
 *
 * Node's WHATWG URL does not know the scheme is registered as standard, so
 * `new URL("treehouse-app://app").origin` is the string "null" in the main
 * process: the same value it gives `data:`, `file:` and every other opaque
 * origin. Code in main must therefore never compare this origin through
 * `URL.origin`. It uses `bundleOrigin()` instead.
 */
export const BUNDLE_ORIGIN = `${BUNDLE_SCHEME}://app`;

/** The host part of every bundle URL. One host, so one origin. */
const BUNDLE_HOST = "app";

/**
 * `BUNDLE_ORIGIN` when `url` is on the bundled UI's origin, else null.
 *
 * Exact: the scheme, the host and the absence of a port and credentials all
 * have to match, so `treehouse-app://app.evil` and `treehouse-app://other` are
 * not the bundle.
 */
export function bundleOrigin(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${BUNDLE_SCHEME}:`) return null;
  if (u.host !== BUNDLE_HOST || u.username !== "" || u.password !== "") return null;
  return BUNDLE_ORIGIN;
}

/**
 * Whether the window has landed on a page of the bundle's API forwarder rather
 * than the UI. That happens when a download link (a navigation to a file served
 * as an attachment) gets an answer that is not one: the file is gone, the
 * session expired, the forwarder refused, or the server is down. The window has
 * no back button, so the shell takes it back.
 */
export function isBundleApiPage(url: string): boolean {
  if (bundleOrigin(url) === null) return false;
  const { pathname } = new URL(url);
  return pathname === "/api" || pathname.startsWith("/api/");
}

/** Whether `url` is the bundled UI's page at exactly `path`. */
export function isBundlePage(url: string, path: string): boolean {
  return bundleOrigin(url) !== null && new URL(url).pathname.replace(/\/$/, "") === path;
}

/** A URL on the bundled UI for an app path such as `/w/<id>`. */
export function bundleUrl(path: string): string {
  return `${BUNDLE_ORIGIN}${path.startsWith("/") ? path : `/${path}`}`;
}

/** The bundled UI's URL for a workspace, or for the user's last workspace. */
export function bundleWorkspaceUrl(workspaceId?: string): string {
  return bundleUrl(workspaceId ? `/w/${encodeURIComponent(workspaceId)}` : "/workspace");
}

/**
 * Whether a path is one of the workspace UI's own routes, the ones the bundle
 * serves: `/w/**`, `/workspace` and `/dashboard` (the pages in
 * packages/workspace-ui/app/pages). Everything else, such as sign-in,
 * `/connect`, `/link`, invites and shares, is only on the web app.
 */
export function isWorkspaceRoute(pathname: string): boolean {
  return (
    pathname === "/workspace" ||
    pathname === "/dashboard" ||
    pathname === "/w" ||
    pathname.startsWith("/w/")
  );
}

/**
 * The bundle's copy of a web app page, when `target` is a workspace route on
 * the web app's origin, else null.
 *
 * The web app ships the same workspace UI, so its pages can lead the window
 * into it: signing in lands on `/workspace`, an invite lands on `/w/<id>`, and
 * "Open the workspace" on `/connect` is a link. In the desktop app those must
 * land on the bundle, which talks to the API through the main process, and not
 * on the web copy. Path, query and fragment carry over unchanged.
 */
export function bundleUrlForWebRoute(target: string, webOrigin: string): string | null {
  let u: URL;
  let web: URL;
  try {
    u = new URL(target);
    web = new URL(webOrigin);
  } catch {
    return null;
  }
  if (u.origin === "null" || u.origin !== web.origin) return null;
  if (!isWorkspaceRoute(u.pathname)) return null;
  return `${BUNDLE_ORIGIN}${u.pathname}${u.search}${u.hash}`;
}