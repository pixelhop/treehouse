import type { Platform } from "workspace-ui/app/platform/types";

/** The app in an ordinary browser tab. */
export const browserPlatform: Platform = {
  localFolders: null,
  startFolderSetup: null,
  signOut: async (session) => {
    await session.end();
    return true;
  },
  offersDesktopApp: true,
  opensBrowserTabs: true,
  newTabClickLabel: "⌘/Ctrl-click",
  receivesAppTabKeys: false,
  generatesOwnDeviceCodes: false,
  usesServiceWorker: true,
  openBillingUrl(url) {
    window.location.href = url;
    return "redirected";
  },
  // This page is the web app, at the API's real address.
  webAppOrigin: null,
  serverAddress: null,
};