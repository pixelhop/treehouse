// The contract between the workspace window's preload and the main process.
//
// This window renders the bundled workspace UI and, now and then, a page of the
// REMOTE web app (`/plans`, an invite, a share reached by a link). Either way it
// shows untrusted workspace content, so a bridge here is the one place the shell
// hands the page any capability at all. Two rules keep that affordable:
//
//  1. **Read and request, never perform.** The page can ask what is synced, and
//     ask for an action. Every action is then carried out by main-process code
//     behind a native dialog the user has to answer. The bridge cannot move,
//     unlink, or write anything by itself, so compromising the page buys you the
//     ability to open a dialog — not to touch the filesystem. `signOut` is
//     behind a dialog too when a web page asks. Only the bundled UI, the app's
//     own code, signs out without one, as the menu bar does (`signOutRequester`).
//  2. **No paths outward.** `folderName` is a basename. The full path stays in
//     the shell; the page never learns where the user's home directory is or what
//     it is called.
//
// Pure module (no electron import) so the channel names and the validation are
// unit-testable, and so the preload and the main process cannot drift apart on
// what a message looks like.

import type { KeyLimits, OnboardingBridge } from "shared/desktopOnboarding";
import { BUNDLE_ORIGIN, bundleOrigin } from "./bundle-urls";

/** Every channel the bridge exposes. Anything not here is not reachable. */
export const BRIDGE_CHANNELS = {
  /** Read: what does this Mac sync, and where? */
  listFolders: "treehouse:list-folders",
  /** Request: connect a folder for a workspace that has none. */
  connectFolder: "treehouse:connect-folder",
  /** Request: move an existing folder somewhere else. */
  changeFolder: "treehouse:change-folder",
  /** Request: reveal the folder in Finder. */
  revealFolder: "treehouse:reveal-folder",
  /** Request: sign out of the app, as the menu bar's "Sign Out" does. */
  signOut: "treehouse:sign-out",
} as const;

/** What the page learns about one synced folder. Basename only — never a path. */
export interface BridgeFolder {
  workspaceId: string;
  /** The folder's display name, not its location. */
  folderName: string;
  /** Whether syncing is currently paused for it. */
  paused: boolean;
}

/** The API surface `contextBridge` exposes on `window.treehouse`. */
export interface TreehouseBridge {
  /** Identifies the shell to the page, and pins the contract version so the web
   * app can degrade rather than guess if it meets an older shell. */
  readonly version: number;
  listFolders(): Promise<BridgeFolder[]>;
  connectFolder(workspaceId: string): Promise<void>;
  changeFolder(workspaceId: string): Promise<void>;
  revealFolder(workspaceId: string): Promise<void>;
  /** Sign out of the app. Takes nothing, and returns only whether it finished:
   * what it does is fixed by main, which tells the person in its own dialog
   * about a key it couldn't revoke or a sign-out it couldn't finish. */
  signOut(): Promise<boolean>;
  /** The set-up flow. Present on the bundled UI only (`mayExposeOnboarding`). */
  readonly onboarding?: OnboardingBridge;
}

/**
 * The set-up flow's channels, for the bundled UI's `/setup` screen only. Main
 * runs the flow and publishes what to show; the screen may read it and make two
 * requests, each of which only answers a question the flow is already asking.
 */
export const ONBOARDING_CHANNELS = {
  /** Read: what the set-up screen should show now. */
  getState: "treehouse:onboarding-get-state",
  /** Main to page: the view changed. */
  changed: "treehouse:onboarding-changed",
  /** Request: this is the workspace to set up. */
  chooseWorkspace: "treehouse:onboarding-choose-workspace",
  /** Request: go ahead and connect the folder, with these limits. */
  confirmSync: "treehouse:onboarding-confirm-sync",
} as const;

/** Version 2 added the `onboarding` namespace, on the bundled UI only.
 * Version 3 added `signOut`. */
export const BRIDGE_VERSION = 3;

/** The longest folder path a key limit may name. Generous; the server checks it. */
const MAX_LIMIT_FOLDER_LENGTH = 1024;

/**
 * Read the limits a confirm request carries, or null when they are not shaped
 * like limits. Only the shape is checked here; whether the folder exists and is
 * a valid path is the server's question, and it answers 400 when not.
 */
export function parseKeyLimits(value: unknown): KeyLimits | null {
  if (typeof value !== "object" || value === null) return null;
  const { access, folder } = value as Record<string, unknown>;
  if (access !== "read" && access !== "write") return null;
  if (typeof folder !== "string" || folder.length > MAX_LIMIT_FOLDER_LENGTH) return null;
  if (
    Array.from(folder).some((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return cp < 0x20 || cp === 0x7f;
    })
  ) {
    return null;
  }
  return { access, folder };
}

/**
 * Whether a set-up request came from where the set-up screen runs: the top frame
 * of the workspace window, on the bundled UI. The preload only exposes the
 * namespace there, and main checks again, because a frame that reaches the IPC
 * some other way must not be able to answer the flow's questions.
 */
export function isOnboardingSender(sender: {
  fromWorkspaceWindow: boolean;
  isTopFrame: boolean;
  frameUrl: string;
}): boolean {
  return sender.fromWorkspaceWindow && sender.isTopFrame && bundleOrigin(sender.frameUrl) !== null;
}

/** The origin of a frame's URL: the bundle's, an http(s) one, or null. */
function frameOrigin(frameUrl: string): string | null {
  const bundle = bundleOrigin(frameUrl);
  if (bundle) return bundle;
  try {
    const origin = new URL(frameUrl).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Who is asking to sign out, which decides what the request needs.
 *
 * `"app"`: the bundled UI, the app's own code. It signs out at once, as the
 * menu bar does. `"web"`: a web app page in the window (`mayExposeBridge`),
 * which is remote content, so main asks the person first. Sign-out stops every
 * folder the app syncs, on every server, and a page from one server must not
 * be able to do that to another's without the person agreeing. `null`: anything
 * else (another window, a subframe, a page given no bridge), which is refused.
 *
 * `appOrigin` is the web app origin the window was opened for, or null when
 * there is no window.
 */
export function signOutRequester(
  sender: { fromWorkspaceWindow: boolean; isTopFrame: boolean; frameUrl: string },
  appOrigin: string | null,
): "app" | "web" | null {
  if (!sender.fromWorkspaceWindow || !sender.isTopFrame || appOrigin === null) return null;
  const origin = frameOrigin(sender.frameUrl);
  if (origin === null || !mayExposeBridge(origin, appOrigin)) return null;
  return origin === BUNDLE_ORIGIN ? "app" : "web";
}

/**
 * A runner that lets one run be under way at a time: a call made while one is
 * joins it and gets its answer. Sign-out uses it, so a page that asks again
 * while the first request waits on its dialog, or on the sign-out itself,
 * raises no second dialog and starts no second sign-out.
 */
export function oneAtATime<T>(): (start: () => Promise<T>) => Promise<T> {
  let underWay: Promise<T> | null = null;
  return (start) =>
    (underWay ??= start().finally(() => {
      underWay = null;
    }));
}

/** Whether the set-up namespace may be exposed to a page on this origin. */
export function mayExposeOnboarding(pageOrigin: string): boolean {
  return pageOrigin === BUNDLE_ORIGIN;
}

/**
 * Workspace ids arrive from the PAGE, which is remote content. Bound and shape
 * them before anything in the main process acts on one. Deliberately strict: an
 * id is an opaque server-issued string, so anything with whitespace, control
 * characters or path separators in it is not an id and must not reach code that
 * goes looking for a matching folder.
 */
export function isValidWorkspaceId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    // \s covers whitespace; the codepoint check covers the rest of C0 plus DEL.
    // Done by codepoint rather than a regex class because a control-character
    // class is both lint-flagged and genuinely hard to read. Array.from, not
    // spread, so an astral character counts as one codepoint.
    !/[\s/\\.]/.test(value) &&
    !Array.from(value).some((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return cp < 0x20 || cp === 0x7f;
    })
  );
}

/** The argv flag the shell uses to tell its preload which origin is the app's.
 * Passed per WINDOW rather than baked at build time: the app origin is not one
 * value. A self-hosted instance has its own, and a dev run has another, so a baked
 * origin would withhold the bridge from everyone except the hosted deployment. */
export const APP_ORIGIN_ARG = "--treehouse-app-origin=";

/** Read the app origin the shell injected, or null if it is absent/malformed.
 * Null means "expose nothing" — a preload that cannot tell which origin it is
 * meant to trust must not guess. */
export function appOriginFromArgv(argv: readonly string[]): string | null {
  const found = argv.find((a) => a.startsWith(APP_ORIGIN_ARG));
  if (!found) return null;
  const value = found.slice(APP_ORIGIN_ARG.length);
  try {
    const origin = new URL(value).origin;
    // An opaque origin ("null") is not an origin anything can be compared to.
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Whether the bridge may be exposed to a page on this origin.
 *
 * A preload attaches to the webContents, not to a URL, so it runs again on every
 * navigation the allow-list permits — including to the API origin. Two origins
 * render our UI: the bundled workspace UI, and the web app, whose pages still
 * list the folders this Mac syncs (and whose set-up pages older versions of this
 * app still load). Only they get the bridge; an API
 * error page or a JSON response should never carry one.
 *
 * `pageOrigin` is `window.location.origin`, which Chromium reports correctly for
 * the bundle's registered scheme. It is compared as a string: `URL.origin` is
 * "null" for that scheme, and "null" is also the origin of every sandboxed or
 * opaque document, which must never qualify.
 */
export function mayExposeBridge(pageOrigin: string, appOrigin: string): boolean {
  if (pageOrigin === BUNDLE_ORIGIN) return true;
  try {
    const page = new URL(pageOrigin).origin;
    return page !== "null" && page === new URL(appOrigin).origin;
  } catch {
    return false;
  }
}