// The app as the desktop shell's window loads it: the deployed web app rendered
// as remote content (see docs/solutions/architecture-patterns/
// electron-remote-content-shell.md).
//
// The shell talks to the page in two ways. Its preload exposes `window.treehouse`,
// a read-and-request bridge for local folders. And it watches where the page
// navigates, so a full navigation to a sentinel URL is how a page hands it a
// workspace to set up a folder for.

// From relative paths and the layer's package name, not `~/` or `#workspace-ui/`:
// this module is imported by plain unit tests, where the Nuxt aliases do not resolve.
import { sentinelUrl } from "../utils/connect";
import { signOutThroughBridge } from "workspace-ui/app/platform/signOut";
import type { LocalFolderSync, Platform } from "workspace-ui/app/platform/types";

/** The shape the shell's preload exposes as `window.treehouse`. Mirrors
 * packages/desktop/src/bridge.ts. */
export interface TreehouseBridge extends LocalFolderSync {
  version: number;
  /** Sign out of the app: stop syncing, revoke the folders' keys, end the
   * session. Resolves whether it finished. Absent from a shell older than
   * bridge version 3. */
  signOut?: () => Promise<boolean>;
}

export function desktopShellPlatform(bridge: TreehouseBridge | null): Platform {
  return {
    localFolders: bridge,

    // A FULL document navigation, never a router push: the shell recognises the
    // sentinel by listening on `will-navigate`, which client-side history changes
    // do not fire, so a push would leave it waiting. The shell cancels the
    // navigation and takes over, so the page stays put.
    startFolderSetup(workspaceId) {
      window.location.assign(sentinelUrl(window.location.origin, workspaceId));
    },

    // The page in this window is the web app, but the session it holds is the
    // window's, which the desktop app's folder keys were minted with.
    signOut: (session) => signOutThroughBridge(bridge, session),

    offersDesktopApp: false,
    opensBrowserTabs: false,
    newTabClickLabel: "⌘-click",
    // Not ⌘W: the shell's own menu owns it (it closes the window), and a menu
    // accelerator fires before the page sees the key.
    receivesAppTabKeys: true,
    generatesOwnDeviceCodes: true,
    usesServiceWorker: false,

    // A plain `location.href` is right in a browser and silently WRONG here:
    // `hardenWebContents` (packages/desktop/src/windows.ts) allow-lists in-window
    // navigation to the app and API origins and calls `preventDefault()` on
    // everything else. Assigning `location` does nothing at all — no error, no
    // navigation, just a button that appears broken.
    //
    // `window.open` is also denied as a window, but its handler passes safe https
    // URLs to the system browser, which is where a payment page belongs anyway: it
    // is the surface with the user's password manager, Apple Pay and a visible
    // address bar to check before typing a card number into it.
    //
    // The workspace UI picks the change up on its own when the window regains
    // focus — the usage query refetches on focus for exactly this reason.
    openBillingUrl(url) {
      window.open(url, "_blank", "noopener");
      return "external";
    },

    // The shell loads the web app itself, which calls the API at its real address.
    webAppOrigin: null,
    serverAddress: null,
  };
}