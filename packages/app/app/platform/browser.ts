import type { Platform } from "workspace-ui/app/platform/types";

/** The app in an ordinary browser tab. */
export const browserPlatform: Platform = {
  localFolders: null,
  startFolderSetup: null,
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
};