// The desktop app's own bundled UI, served by its main process from
// `treehouse-app://app` (packages/desktop/src/bundle-server.ts).
//
// It runs in the same window as the shell's web pages, so it shares the shell's
// answers where the window decides them (tabs, keys, folders, billing). Where it
// differs is that it is not the web app: links people share and the pages it
// does not have go to the web app's origin, and the server's address is not the
// one it calls.
//
// Relative imports only: plain unit tests load this file.
import { signOutThroughBridge } from "workspace-ui/app/platform/signOut";
import type { LocalFolderSync, Platform } from "workspace-ui/app/platform/types";
import type { RendererConfig } from "shared/desktopRenderer";
import type { OnboardingBridge } from "shared/desktopOnboarding";

/** The shell's preload bridge, `window.treehouse`. Mirrors
 * packages/desktop/src/bridge.ts. */
export interface TreehouseBridge extends LocalFolderSync {
  version: number;
  /** The set-up screen's half of the set-up flow. Absent from a shell older than
   * bridge version 2. */
  onboarding?: OnboardingBridge;
  /** Sign out of the app: stop syncing, revoke the folders' keys, end the
   * session. Resolves whether it finished. Always present on this origin from
   * bridge version 3. */
  signOut?: () => Promise<boolean>;
}

export function bundledDesktopPlatform(
  config: RendererConfig,
  bridge: TreehouseBridge | null,
): Platform {
  return {
    localFolders: bridge,
    // The bridge's own request. The shell runs the set-up flow and shows it on
    // this app's set-up screen.
    startFolderSetup: bridge
      ? (workspaceId) => {
          void bridge.connectFolder(workspaceId);
        }
      : null,
    // Signing out here is signing out of the app, as the menu bar's "Sign Out"
    // is: the folders stop syncing.
    signOut: (session) => signOutThroughBridge(bridge, session),
    offersDesktopApp: false,
    // New windows are refused and only https links reach the system browser, so
    // a "tab" would not open at all.
    opensBrowserTabs: false,
    newTabClickLabel: "⌘-click",
    // The shell's menu owns ⌘W; the rest reach the page.
    receivesAppTabKeys: true,
    generatesOwnDeviceCodes: true,
    usesServiceWorker: false,
    // In-window navigation is allow-listed, so a payment page opens in the
    // system browser, as it does from the shell's web pages.
    openBillingUrl(url) {
      window.open(url, "_blank", "noopener");
      return "external";
    },
    webAppOrigin: config.webOrigin,
    serverAddress: config.serverUrl,
  };
}