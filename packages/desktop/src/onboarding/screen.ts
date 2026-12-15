import { app, type BrowserWindow, type IpcMainInvokeEvent, ipcMain } from "electron";
import type {
  ChooseWorkspaceRefusal,
  OnboardingAwaiting,
  OnboardingView,
} from "shared/desktopOnboarding";
import { isOnboardingSender, ONBOARDING_CHANNELS } from "../bridge";
import { bundleOrigin, bundleUrl } from "../bundle-urls";
import type { TrustedOrigins } from "../origins";
import { getWorkspaceWindow, openWorkspaceWindow } from "../windows";
import { CancelledByUserError, type OnboardingState } from "./machine";
import { viewFrom, type ViewDetail } from "./view";

// The set-up screen: the bundled UI's `/setup` page, in the workspace window,
// and what main tells it. Main owns the flow. It publishes a view after every
// step (ids, names and folder basenames only) and, when the flow needs the
// person, waits for one request from the screen. A request only ever answers the
// question the flow is waiting on; at any other time it is refused.
//
// Electron glue: the decisions it leans on (`viewFrom`, `parseKeyLimits`,
// `isOnboardingSender`) are pure and tested elsewhere.

/** The set-up page in the bundled UI. */
const SETUP_URL = bundleUrl("/setup");

/**
 * A flow's identity on the set-up screen. A type of its own rather than
 * `object`, so that something else a flow has (its driver, say) cannot be passed
 * where its identity is meant: that compiles with `object` and never matches.
 */
export interface Flow {
  readonly setUpFlow: true;
}

/** A new flow's identity. */
export function newFlow(): Flow {
  return { setUpFlow: true };
}

/** The flow the screen is showing. Updates from any other flow are ignored, so a
 * superseded flow settling late cannot overwrite its successor's screen. */
let owner: Flow | null = null;
let state: OnboardingState | null = null;
let detail: ViewDetail = { active: false, problem: false };
let seq = 0;
let view: OnboardingView | null = null;
/** The question the flow is waiting on the screen to answer, if any. */
let pending: Pending | null = null;

/** Set once the app is quitting, so windows closing on the way out are not read
 * as the person stopping the flow (which would clear its resume record). */
let quitting = false;
app.on("before-quit", () => {
  quitting = true;
});

function publish(): void {
  seq += 1;
  view = viewFrom(state, detail, seq);
  const win = getWorkspaceWindow();
  if (!win) return;
  // Only to the bundled UI: a web page in this window has no business with it,
  // and the preload would not hand it on anyway.
  if (bundleOrigin(win.webContents.getURL()) === null) return;
  win.webContents.send(ONBOARDING_CHANNELS.changed, view);
}

/** A flow starts showing on the screen. */
export function beginFlow(flow: Flow, start: OnboardingState): void {
  owner = flow;
  state = start;
  detail = { active: true, problem: false };
  pending = null;
  publish();
}

/** The flow moved to another step. */
export function showStep(flow: Flow, next: OnboardingState): void {
  if (flow !== owner) return;
  state = next;
  // The folder suggestion belongs to the folder step's picker only.
  if (next.step !== "folder") detail = { ...detail, folderSuggestion: undefined };
  publish();
}

/** A native dialog is (or is no longer) showing a problem with the flow. */
export function showProblem(flow: Flow, problem: boolean): void {
  if (flow !== owner) return;
  detail = { ...detail, problem };
  publish();
}

/** The folder the picker suggests, shown behind the picker while it is open. */
export function showFolderSuggestion(
  flow: Flow,
  suggestion: { folderName: string; reclaim: boolean } | undefined,
): void {
  if (flow !== owner) return;
  detail = { ...detail, folderSuggestion: suggestion };
  publish();
}

/** The flow ended. A completed one is kept for the done screen. */
export function endFlow(flow: Flow, outcome?: "completed"): void {
  if (flow !== owner) return;
  detail = { active: false, problem: false, outcome };
  pending = null;
  publish();
}

/** Whether the flow is waiting on the person's answer on the screen. No flow
 * waits on no one. */
export function isAwaitingPerson(flow: Flow | null): boolean {
  return flow !== null && flow === owner && pending !== null;
}

/** Bring the window forward: the step it is showing needs an answer. A deep link
 * or a menubar click often arrives while another app is in front. */
function bringForward(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (process.platform === "darwin") app.focus({ steal: true });
}

/**
 * Put the set-up screen in the workspace window for this server, creating the
 * window when there is none (or replacing one opened for another server). A
 * window already on the screen is left alone, so a half-typed form survives.
 */
export function showSetup(origins: TrustedOrigins): BrowserWindow {
  const win = openWorkspaceWindow(SETUP_URL, origins);
  const current = win.webContents.getURL();
  if (current && !isSetupPage(current)) void win.loadURL(SETUP_URL);
  bringForward(win);
  return win;
}

function isSetupPage(url: string): boolean {
  return bundleOrigin(url) !== null && new URL(url).pathname === "/setup";
}

/**
 * Reject when the window closes while the flow waits on it: the person stopped.
 * Returns the detach.
 */
export function stopOnClose(win: BrowserWindow): (reject: (err: Error) => void) => () => void {
  return (reject) => {
    const onClosed = (): void => {
      if (!quitting) reject(new CancelledByUserError("The window was closed."));
    };
    win.once("closed", onClosed);
    return () => {
      win.off("closed", onClosed);
    };
  };
}

type Verdict<T, R extends string> = { value: T } | { refusal: R };

interface Pending {
  kind: OnboardingAwaiting;
  busy: boolean;
  accept(arg: unknown): Promise<{ ok: true } | { ok: false; reason: string }>;
}

/**
 * Wait for the screen's answer to the question the flow is asking. `judge`
 * decides on each request; a refusal is returned to the screen and the flow keeps
 * waiting. Resolves null when `signal` aborts (the flow was superseded), and
 * rejects with `CancelledByUserError` when the window closes.
 */
export function waitForAnswer<T, R extends string>(
  flow: Flow,
  kind: OnboardingAwaiting,
  win: BrowserWindow,
  judge: (arg: unknown) => Promise<Verdict<T, R>>,
  signal?: AbortSignal,
): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    let done = false;
    let detachClose: () => void = () => {};
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      detachClose();
      signal?.removeEventListener("abort", onAbort);
      if (pending === entry) pending = null;
      if (flow === owner) {
        detail = { ...detail, awaiting: undefined };
        publish();
      }
      fn();
    };
    const onAbort = (): void => finish(() => resolve(null));
    const entry: Pending = {
      kind,
      busy: false,
      async accept(arg) {
        const verdict = await judge(arg);
        if (done) return { ok: false, reason: "not-awaiting" };
        if ("refusal" in verdict) return { ok: false, reason: verdict.refusal };
        finish(() => resolve(verdict.value));
        return { ok: true };
      },
    };
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    detachClose = stopOnClose(win)((err) => finish(() => reject(err)));
    if (flow === owner) {
      pending = entry;
      detail = { ...detail, awaiting: kind };
      publish();
    }
  });
}

/** Whether an IPC call came from the set-up screen itself. */
function fromSetupScreen(e: IpcMainInvokeEvent): boolean {
  const ok = isOnboardingSender({
    fromWorkspaceWindow: e.sender === getWorkspaceWindow()?.webContents,
    ...senderFrame(e),
  });
  if (!ok) console.warn("[onboarding] refused a set-up request from outside the set-up screen");
  return ok;
}

const NO_FRAME = { frameUrl: "", isTopFrame: false };

/** Where an IPC call came from: the frame's URL, and whether it is the top frame. */
function senderFrame(e: IpcMainInvokeEvent): { frameUrl: string; isTopFrame: boolean } {
  try {
    const frame = e.senderFrame;
    return frame ? { frameUrl: frame.url, isTopFrame: frame.parent === null } : NO_FRAME;
  } catch {
    // A frame that navigated away or was destroyed throws on access.
    return NO_FRAME;
  }
}

/** Answer a request for the question the flow is waiting on, or refuse it. */
async function answer(
  kind: OnboardingAwaiting,
  arg: unknown,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const current = pending;
  if (!current || current.kind !== kind || current.busy) {
    return { ok: false, reason: "not-awaiting" };
  }
  current.busy = true;
  try {
    return await current.accept(arg);
  } finally {
    current.busy = false;
  }
}

/** Register the set-up screen's IPC handlers. Call once, before any window opens. */
export function registerOnboardingHandlers(): void {
  ipcMain.handle(ONBOARDING_CHANNELS.getState, (e) => (fromSetupScreen(e) ? view : null));
  ipcMain.handle(ONBOARDING_CHANNELS.chooseWorkspace, (e, workspaceId: unknown) =>
    fromSetupScreen(e)
      ? answer("workspace-choice", workspaceId)
      : { ok: false, reason: "not-awaiting" satisfies ChooseWorkspaceRefusal },
  );
  ipcMain.handle(ONBOARDING_CHANNELS.confirmSync, (e, limits: unknown) =>
    fromSetupScreen(e)
      ? answer("sync-confirmation", limits)
      : { ok: false, reason: "not-awaiting" },
  );
}