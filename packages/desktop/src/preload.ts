import { contextBridge, ipcRenderer } from "electron";
import type { KeyLimits, OnboardingBridge, OnboardingView } from "shared/desktopOnboarding";
import {
  appOriginFromArgv,
  BRIDGE_CHANNELS,
  BRIDGE_VERSION,
  type BridgeFolder,
  mayExposeBridge,
  mayExposeOnboarding,
  ONBOARDING_CHANNELS,
  type TreehouseBridge,
} from "./bridge";

// The ONLY privileged surface the workspace window's pages can see: the bundled
// workspace UI and the web app's pages (see `mayExposeBridge`). The set-up
// flow's namespace is the bundled UI's alone (`mayExposeOnboarding`). Runs
// sandboxed, with context isolation on, so `contextBridge` is the sole way
// anything crosses into the page's world — nothing here leaks a Node primitive.
//
// Every method is a request to the main process. None of them does the work: the
// handlers on the other side perform it, and every mutation but sign-out goes
// through a native dialog the user answers. Sign-out takes nothing from the page
// and does what the page's session could already do, plus pausing the app's
// folders (see bridge.ts). So the worst a compromised page can do with this is
// make a dialog appear, or sign the person out.
//
// The trusted origins come from the shell, never from the page — a page asking
// "am I allowed?" and being believed would defeat the check.

// The origin comes from the shell, per window, via additionalArguments. NOT baked
// at build time: a self-hosted instance and a dev run each have their own origin,
// and a baked one would withhold the bridge from both. Absent → expose nothing.
const appOrigin = appOriginFromArgv(process.argv);

/** The set-up flow, as the bundled UI's `/setup` screen sees it. Read and
 * request: main runs the flow, and each request only answers a question the flow
 * is already asking. Main checks the sender again on every call. */
const onboarding: OnboardingBridge = {
  getState: (): Promise<OnboardingView | null> => ipcRenderer.invoke(ONBOARDING_CHANNELS.getState),
  subscribe(listener) {
    const relay = (_e: Electron.IpcRendererEvent, view: OnboardingView) => listener(view);
    ipcRenderer.on(ONBOARDING_CHANNELS.changed, relay);
    return () => {
      ipcRenderer.off(ONBOARDING_CHANNELS.changed, relay);
    };
  },
  chooseWorkspace: (workspaceId: string) =>
    ipcRenderer.invoke(ONBOARDING_CHANNELS.chooseWorkspace, workspaceId),
  confirmSync: (limits: KeyLimits) =>
    ipcRenderer.invoke(ONBOARDING_CHANNELS.confirmSync, {
      access: limits.access,
      folder: limits.folder,
    }),
};

if (appOrigin !== null && mayExposeBridge(window.location.origin, appOrigin)) {
  contextBridge.exposeInMainWorld("treehouse", {
    version: BRIDGE_VERSION,
    listFolders: (): Promise<BridgeFolder[]> => ipcRenderer.invoke(BRIDGE_CHANNELS.listFolders),
    connectFolder: (workspaceId: string): Promise<void> =>
      ipcRenderer.invoke(BRIDGE_CHANNELS.connectFolder, workspaceId),
    changeFolder: (workspaceId: string): Promise<void> =>
      ipcRenderer.invoke(BRIDGE_CHANNELS.changeFolder, workspaceId),
    revealFolder: (workspaceId: string): Promise<void> =>
      ipcRenderer.invoke(BRIDGE_CHANNELS.revealFolder, workspaceId),
    signOut: (): Promise<boolean> => ipcRenderer.invoke(BRIDGE_CHANNELS.signOut),
    ...(mayExposeOnboarding(window.location.origin) ? { onboarding } : {}),
  } satisfies TreehouseBridge);
}