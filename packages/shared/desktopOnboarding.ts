// The contract between the desktop app's main process and the set-up screens of
// the UI it bundles (packages/desktop-ui `/setup`). Main runs the set-up flow and
// publishes what the screen should show; the screen renders it and can make two
// requests: which workspace, and "go ahead, with these limits".
//
// The view carries ids, names and folder basenames only. No path, no key, no
// error text: problems are shown in native dialogs, and the view says only that
// one is being shown.

/** The flow's steps, named as the main process's state machine names them. */
export type OnboardingStep =
  | "trust"
  | "signin"
  | "workspace"
  | "folder"
  | "grant"
  | "starting"
  | "syncing"
  | "error";

/** What the flow is waiting for the person to do on the screen. */
export type OnboardingAwaiting = "workspace-choice" | "sync-confirmation";

/** What the set-up screen shows. */
export interface OnboardingView {
  /** Increases with every published view, so a screen can drop a stale one. */
  seq: number;
  /** A flow is running. */
  active: boolean;
  step: OnboardingStep;
  awaiting?: OnboardingAwaiting;
  workspaceId?: string;
  workspaceName?: string;
  /** The chosen folder's name (a basename). */
  folderName?: string;
  /** The folder the picker suggests, while the picker is open. */
  folderSuggestion?: { folderName: string; reclaim: boolean };
  /** A native dialog is showing a problem with the flow. */
  problem: boolean;
  /** How the last flow ended, kept for the done screen until the next flow. */
  outcome?: "completed";
}

/** What the folder's key may do. The same limits the device approval offers. */
export interface KeyLimits {
  access: "read" | "write";
  /** A folder in the workspace, or "" for the whole workspace. */
  folder: string;
}

/** Why a workspace choice was refused. The flow keeps waiting either way. */
export type ChooseWorkspaceRefusal = "not-awaiting" | "invalid" | "already-linked" | "no-access";

export type ChooseWorkspaceResult = { ok: true } | { ok: false; reason: ChooseWorkspaceRefusal };

export type ConfirmSyncResult = { ok: true } | { ok: false; reason: "not-awaiting" | "invalid" };

/** The bridge's `onboarding` namespace, exposed only to the bundled UI. */
export interface OnboardingBridge {
  getState(): Promise<OnboardingView | null>;
  /** Called with every view main publishes. Returns the unsubscribe. */
  subscribe(listener: (view: OnboardingView) => void): () => void;
  chooseWorkspace(workspaceId: string): Promise<ChooseWorkspaceResult>;
  confirmSync(limits: KeyLimits): Promise<ConfirmSyncResult>;
}