import { join } from "node:path";
import { BrowserWindow, dialog, session, shell, type WebContents } from "electron";
import { setBundleTarget, setFailedNavigationHandler } from "./bundle-server";
import {
  bundleOrigin,
  bundleUrl,
  bundleUrlForWebRoute,
  bundleWorkspaceUrl,
  isBundleApiPage,
  isBundlePage,
  isWorkspaceRoute,
} from "./bundle-urls";
import { failedDownloadDetail } from "./downloads";
import { showMessageInFront } from "./front";
import { sameServer, type TrustedOrigins } from "./origins";
import {
  isAllowedFrameNavigation,
  isAllowedNavigation,
  isPermissionGranted,
  SHELL_VERSION,
  isSafeExternalUrl,
  shellUserAgent,
  WORKSPACE_PARTITION,
  workspaceWindowOptions,
} from "./security";

// Electron wiring for the locked-down workspace window. All decisions come from
// the pure policy in `security.ts`; this file only attaches them to real Electron
// objects (so the security logic is testable without an Electron runtime, per the
// U6/U12 split).

/**
 * Apply the workspace window's security posture to a webContents: navigation
 * allow-listed to the bundled UI and the app/API origins; `window.open` denied
 * with safe https links routed to the system browser. Exported so any window
 * rendering remote content gets the same treatment.
 */
export function hardenWebContents(wc: WebContents, origins: TrustedOrigins): void {
  wc.on("will-navigate", (e, url) => {
    if (!isAllowedNavigation(url, origins)) e.preventDefault();
  });
  // Also block redirect-based escapes to a disallowed origin. Fires for subframes
  // too, so it takes the same frame-aware policy as below.
  wc.on("will-redirect", (e) => {
    if (!isAllowedFrameNavigation(e.url, origins, e.isMainFrame)) e.preventDefault();
  });
  // `will-navigate` only fires for the MAIN frame. An iframe navigates
  // independently, so without this a page could embed untrusted third-party
  // content — inside the authed workspace partition — and the allow-list above
  // would never see it. `will-frame-navigate` covers every frame, subframes
  // included; a subframe may additionally load a known video player.
  wc.on("will-frame-navigate", (e) => {
    if (!isAllowedFrameNavigation(e.url, origins, e.isMainFrame)) e.preventDefault();
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
}

/** Where esbuild puts the preload bundle, next to the main bundle. */
function preloadPath(): string {
  return join(__dirname, "preload.cjs");
}

/** Deny every permission the remote page requests, bar clipboard write for the
 * app origin (see `isPermissionGranted`). */
export function applyPermissionLockdown(partition: string, origins: TrustedOrigins): void {
  const ses = session.fromPartition(partition);
  // Declare the shell in the user agent so the web app can adapt its surface.
  // Session-wide, so it survives every navigation in this window.
  ses.setUserAgent(shellUserAgent(ses.getUserAgent(), SHELL_VERSION));
  ses.setPermissionRequestHandler((_wc, permission, callback, details) =>
    callback(isPermissionGranted(permission, details.requestingUrl, origins)),
  );
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    isPermissionGranted(permission, requestingOrigin, origins),
  );
}

/** Wipe the workspace window's persistent partition (sign-out; U8). */
export async function clearWorkspaceSession(): Promise<void> {
  await session.fromPartition(WORKSPACE_PARTITION).clearStorageData();
}

let workspaceWindow: BrowserWindow | null = null;
/** The server the live workspace window was opened for. */
let workspaceOrigins: TrustedOrigins | null = null;

/**
 * Whether a web page may hand the window over to the bundled UI right now.
 * Registered by main.ts: not while onboarding runs, because then the flow owns
 * the window and shows its set-up screen itself.
 */
let mayHandOffToBundle: () => boolean = () => true;

export function setBundleHandoffGate(fn: () => boolean): void {
  mayHandOffToBundle = fn;
}

/**
 * Send the window to the bundled UI when a web page has led it onto a
 * workspace route (bundle-urls.ts). The web app ships the same workspace UI, and
 * its pages end there: sign-in lands on `/workspace`, an accepted invite on
 * `/w/<id>`, "Open the workspace" on `/connect` is a link. Those are mostly
 * client-side route changes, which fire no `will-navigate`, so this watches the
 * committed URL instead, for full navigations and in-page ones alike.
 */
function handOffWorkspaceRoutes(win: BrowserWindow, origins: TrustedOrigins): void {
  const handOff = (url: string): void => {
    if (!mayHandOffToBundle()) {
      // A flow shows every step in the bundled UI, so a web page here means
      // something led the window off the set-up screen. Only the path is logged:
      // a query can carry a code or a token.
      if (isOnOrigin(url, origins.app)) {
        console.warn(`[onboarding] web page committed during flow: ${new URL(url).pathname}`);
      }
      return;
    }
    const bundle = bundleUrlForWebRoute(url, origins.app);
    if (bundle !== null) void win.loadURL(bundle);
  };
  win.webContents.on("did-navigate", (_e, url) => handOff(url));
  win.webContents.on("did-navigate-in-page", (_e, url, isMainFrame) => {
    if (isMainFrame) handOff(url);
  });
}

function isOnOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/**
 * Keep a download's failure from stranding the window. A failed download link
 * is answered with 204, so the page stays, and the person is told what went
 * wrong (`setFailedNavigationHandler`). Should an API answer commit anyway (one
 * that is neither a file nor an error), the window has no back button, so it is
 * taken back to the page it came from.
 */
function returnFromApiPages(win: BrowserWindow): void {
  setFailedNavigationHandler((status) => {
    if (win.isDestroyed()) return;
    void dialog.showMessageBox(win, {
      type: "warning",
      message: "That download didn't work.",
      detail: failedDownloadDetail(status),
      buttons: ["OK"],
    });
  });
  win.webContents.on("did-navigate", (_e, url) => {
    if (!isBundleApiPage(url)) return;
    console.warn("[download] an API answer opened as a page; going back");
    const history = win.webContents.navigationHistory;
    if (history.canGoBack()) history.goBack();
    else void win.loadURL(bundleWorkspaceUrl());
  });
}

/** The live workspace window, or null if none is open. */
export function getWorkspaceWindow(): BrowserWindow | null {
  return workspaceWindow && !workspaceWindow.isDestroyed() ? workspaceWindow : null;
}

/** The server the live workspace window was opened for, or null if none is open. */
export function getWorkspaceOrigins(): TrustedOrigins | null {
  return getWorkspaceWindow() ? workspaceOrigins : null;
}

/**
 * Open (or focus, if already open for this server) the workspace window on
 * `url`, a bundled UI URL: the workspace, or the set-up screen. The window is
 * destroyed — not hidden — when closed, to shed Chromium memory; the tray keeps
 * the process alive.
 */
export function openWorkspaceWindow(url: string, origins: TrustedOrigins): BrowserWindow {
  const existing = getWorkspaceWindow();
  if (existing && workspaceOrigins && sameServer(workspaceOrigins, origins)) {
    existing.focus();
    return existing;
  }
  // A window opened for another server cannot be reused. Its navigation
  // allow-list, its preload's app origin and the pages it has loaded all belong
  // to that server, and the bundle's forwarder would go on sending this server's
  // requests there. It is replaced, so everything below is built for `origins`.
  if (existing) {
    workspaceWindow = null;
    existing.destroy();
  }

  // The bundle's forwarder follows the window, so it talks to the same server the
  // window's allow-list was built for.
  workspaceOrigins = origins;
  setBundleTarget(origins);
  applyPermissionLockdown(WORKSPACE_PARTITION, origins);
  const win = new BrowserWindow(
    workspaceWindowOptions(WORKSPACE_PARTITION, preloadPath(), origins.app),
  );
  hardenWebContents(win.webContents, origins);
  handOffWorkspaceRoutes(win, origins);
  returnFromApiPages(win);
  win.once("ready-to-show", () => win.show());
  void win.loadURL(url);
  win.on("closed", () => {
    if (workspaceWindow === win) workspaceWindow = null;
  });
  workspaceWindow = win;
  return win;
}

/**
 * Create-or-reuse the locked-down workspace window and load a specific bundled UI
 * URL into it.
 */
export function loadInWorkspaceWindow(url: string, origins: TrustedOrigins): BrowserWindow {
  const win = openWorkspaceWindow(url, origins);
  if (win.webContents.getURL() && win.webContents.getURL() !== url) void win.loadURL(url);
  return win;
}

/**
 * After a sign-out the window's page didn't ask for (the menu bar's Sign Out),
 * take the window to the bundle's sign-in page. Wiping the session doesn't
 * change what a page already shows, so a file stayed readable on screen after
 * signing out. A page that asked for the sign-out goes to sign-in itself, so
 * this is only for the menu bar.
 *
 * As in the window's own sign-out, a file with unsaved changes asks first:
 * they can't be saved any more, and "Cancel" keeps them on screen to copy. The
 * page's `beforeunload` would otherwise cancel the navigation without a word.
 * The history goes too, so the page signed out of isn't one Back away.
 *
 * A window on the set-up screen is left to the flow that shows it. What counts
 * is the page on screen, not whether a flow is running: one that has only just
 * started still has the last file behind it.
 */
export async function showSignInAfterSignOut(): Promise<void> {
  const win = getWorkspaceWindow();
  if (!win || isBundlePage(win.webContents.getURL(), "/setup")) return;
  const signIn = bundleUrl("/sign-in");
  if (!(await leaveFor(win, signIn, false))) {
    if (!(await discardUnsavedChanges(win)) || win.isDestroyed()) return;
    await leaveFor(win, signIn, true);
  }
  if (win.isDestroyed()) return;
  // The load failed and the old page is still there. No window is better than
  // one showing the files of an account that has signed out.
  if (bundleOrigin(win.webContents.getURL()) === null || isWorkspacePage(win)) win.destroy();
  else win.webContents.navigationHistory.clear();
}

/** Whether the window shows the workspace itself. */
function isWorkspacePage(win: BrowserWindow): boolean {
  return isWorkspaceRoute(new URL(win.webContents.getURL()).pathname);
}

/** Load `url`, overriding the page's `beforeunload` when `force`. False when
 * the page held on to itself (it has unsaved changes). */
async function leaveFor(win: BrowserWindow, url: string, force: boolean): Promise<boolean> {
  const wc = win.webContents;
  let held = false;
  const onHold = (e: Electron.Event): void => {
    if (force) e.preventDefault();
    else held = true;
  };
  wc.on("will-prevent-unload", onHold);
  try {
    await win.loadURL(url);
  } catch {
    // A load the page cancelled rejects. For any other failure the caller looks
    // at what the window ended up showing.
  } finally {
    if (!win.isDestroyed()) wc.off("will-prevent-unload", onHold);
  }
  return !held;
}

async function discardUnsavedChanges(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  const { response } = await showMessageInFront(
    {
      type: "warning",
      title: "Treehouse",
      message: "Discard unsaved changes?",
      detail:
        "You're signed out, so your changes to this file can't be saved any more. " +
        "Cancel keeps them on screen so you can copy them.",
      buttons: ["Discard Changes", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    },
    win,
  );
  return response === 0;
}