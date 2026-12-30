// The web app as the desktop app's window shows it. The window's own UI is the
// bundle the app ships (packages/desktop-ui), but some pages only the web app has
// (`/plans`, invites, public shares) load in the same window as remote content
// (see docs/solutions/architecture-patterns/electron-remote-content-shell.md).
//
// The app's preload exposes `window.treehouse` to these pages too: a
// read-and-request bridge for local folders.

// Relative paths and the layer's package name, not `~/` or `#workspace-ui/`: this
// module is imported by plain unit tests, where the Nuxt aliases do not resolve.
import { signOutThroughBridge } from "workspace-ui/app/platform/signOut";
import type { LocalFolderSync, Platform } from "workspace-ui/app/platform/types";

/** The shape the app's preload exposes as `window.treehouse`. Mirrors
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

    // The bridge's request, as in the bundle: the app runs its set-up flow and
    // shows it on its own set-up screen.
    startFolderSetup: bridge
      ? (workspaceId) => {
          void bridge.connectFolder(workspaceId);
        }
      : null,

    // The page in this window is the web app, but the session it holds is the
    // window's, which the desktop app's folder keys were minted with.
    signOut: (session) => signOutThroughBridge(bridge, session),

    offersDesktopApp: false,
    opensBrowserTabs: false,
    newTabClickLabel: "⌘-click",
    // Not ⌘W: the app's own menu owns it (it closes the window), and a menu
    // accelerator fires before the page sees the key.
    receivesAppTabKeys: true,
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

    // These pages are the web app, which calls the API at its real address.
    webAppOrigin: null,
    serverAddress: null,
  };
}