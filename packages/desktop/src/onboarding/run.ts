import { existsSync } from "node:fs";
import { basename } from "node:path";
import { loadConfig } from "cli/src/config";
import { type Link, loadLinks } from "cli/src/links-store";
import { dialog } from "electron";
import { readFolderConfig } from "../folder-config";
import { DEFAULT_APP_ORIGIN } from "../origins";
import { isSignedIn } from "../session-watch";
import { getWorkspaceWindow } from "../windows";
import { bundleWorkspaceUrl } from "../bundle-urls";
import { createOnboardingEffects } from "./effects";
import { track } from "../analytics";
import { createJournal, type OnboardingJournal } from "./journal";
import {
  entryStep,
  OnboardingDriver,
  type OnboardingContext,
  type OnboardingState,
  type Step,
} from "./machine";
import {
  beginFlow,
  endFlow,
  type Flow,
  isAwaitingPerson,
  newFlow,
  showProblem,
  showStep,
} from "./screen";
import {
  clearOnboarding,
  computeFacts,
  contextFrom,
  loadOnboarding,
  type PersistedOnboarding,
  rememberTrustedOrigin,
  saveOnboarding,
  trustedOrigins,
} from "./state";

// Orchestrates the onboarding machine against the real effects and the resume
// persistence. Electron/fs-bound (not unit-tested — the machine, folder, auth, and
// resume logic underneath all are). Exposes the active-flow state so the deep-link
// router (U9) can apply its supersede rule.

/**
 * Diagnostic trail (R12). Everything below CLEARS the resume record on the way out
 * — on completion and on abandonment alike — so without this a failed run left no
 * evidence at all beyond whichever files happened to exist on disk. It hangs off
 * the machine's existing `onTransition` hook, so recording costs no new call sites
 * inside the flow, and it swallows its own errors: a journal that can't be written
 * must never break onboarding.
 */
const fileJournal = createJournal();

/**
 * The journal, plus an analytics event for the same transition.
 *
 * Wrapping here rather than inside `createJournal` keeps the journal a pure,
 * disk-only unit that the tests can exercise without a network client, and
 * gives analytics the same single chokepoint the journal already earned: every
 * start, every step transition and every outcome passes through `record`, so
 * there are no new call sites inside the flow to keep in sync.
 *
 * Only the STEP NAME and the note go out — never the context, which carries the
 * app origin, a workspace id, a key id and an invite token. `journal.record`
 * still gets the full state, because that file stays on the user's own disk.
 */
const journal: OnboardingJournal = {
  record(kind, state, note) {
    fileJournal.record(kind, state, note);
    track("onboarding_step", { kind, step: state.step, note });
  },
};

let activeDriver: OnboardingDriver | null = null;
/** `activeDriver`'s identity on the set-up screen. */
let activeFlow: Flow | null = null;
/** The in-flight run of `activeDriver`, so a supersede can await its settlement. */
let activeRun: Promise<Step> | null = null;

export function isOnboarding(): boolean {
  return activeDriver !== null;
}

/**
 * If the running flow is only FINISHING — the key is being minted or the folder
 * registered — wait for it and return true. Returns false for a flow that still
 * needs the user (sign-in, a choice, a folder, the go-ahead).
 *
 * A request to sync another workspace can arrive in the beat between the done
 * screen appearing and the flow ending; refusing it then as "a flow is already
 * running" made the first "Sync" press appear to do nothing.
 */
export async function awaitFinishingFlow(): Promise<boolean> {
  const driver = activeDriver;
  if (!driver) return true;
  if (!["grant", "starting", "syncing"].includes(driver.state.step)) return false;
  // The grant step waits for the person's go-ahead before it mints.
  if (isAwaitingPerson(activeFlow)) return false;
  await activeRun?.catch(() => {});
  return activeDriver === null;
}

/**
 * Serializes every entry point that installs an `activeDriver`. The supersede rule
 * reads `activeDriver` and reassigns it several awaits later (cancel → await the
 * old run → isSignedIn → loadLinks → assign). A second entry landing inside that
 * window sees `activeDriver === null`, skips the cancel, and installs a rival
 * driver: two live drivers then race the one shared webview and interleave
 * config/link writes — exactly what the supersede rule exists to prevent. Chaining
 * the entry points onto one promise makes check-then-assign atomic between them.
 */
let entryQueue: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = entryQueue.then(task, task);
  // The queue itself must never reject, or every later entry inherits the failure.
  entryQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** Abort the in-flight driver and await its settlement before installing another. */
async function cancelActive(): Promise<void> {
  if (!activeDriver) return;
  activeDriver.cancel();
  await activeRun?.catch(() => {}); // let the superseded driver settle
  activeDriver = null;
  activeFlow = null;
  activeRun = null;
}

/** Mirror the machine's live context into the resume record after each step. */
function persistProgress(state: OnboardingState): void {
  const c = state.ctx;
  saveOnboarding({
    appOrigin: c.appOrigin,
    apiOrigin: c.apiOrigin,
    workspaceId: c.workspaceId,
    workspaceName: c.workspaceName,
    inviteToken: c.inviteToken,
    folderRoot: c.folderRoot,
  });
}

/**
 * Begin (or restart) onboarding for a given entry context. A supersede (a fresh
 * deep link mid-flow) must (a) abort + await the active driver so two drivers never
 * race the one shared webview, and (b) NOT graft the new target onto the old flow's
 * folder/API origin: the router's entry only carries appOrigin/workspaceId/token, so
 * a blind `{...prior, ...entry}` merge keeps the OLD flow's folderRoot/apiOrigin/
 * workspaceName. Merge only when the entry targets the SAME flow; otherwise start
 * from a clean record.
 */
export function startOnboarding(entry: PersistedOnboarding): Promise<FlowEnd> {
  // The queue covers only cancel-and-install. The run itself — which can sit on an
  // open sign-in or workspace step for as long as the user likes — is awaited
  // OUTSIDE it; holding the queue for the whole flow meant a superseding link
  // waited behind the very flow it was meant to replace, indefinitely once those
  // steps stopped timing out.
  return serialized(() => startOnboardingInner(entry)).then((r) => r.done);
}

/** How a flow ended: the step it stopped on, or "stopped" when the person
 * stopped it (closed the window, cancelled the folder picker, dismissed Retry
 * after a cancel). A stopped flow must not be followed by opening a window: the
 * person has just closed one. */
export type FlowEnd = Step | "stopped";

/** An installed flow: the queue releases once this resolves; `done` settles when
 * the flow itself ends. */
interface Installed {
  done: Promise<FlowEnd>;
}

async function startOnboardingInner(entry: PersistedOnboarding): Promise<Installed> {
  await cancelActive();
  const prior = loadOnboarding();
  const sameFlow =
    prior != null &&
    prior.appOrigin === entry.appOrigin &&
    (prior.workspaceId ?? "") === (entry.workspaceId ?? "");
  saveOnboarding(sameFlow ? { ...prior, ...entry } : entry);
  // Already inside the queue — call the inner form, or this would await itself.
  return resumeOnboardingInner();
}

/** Resume onboarding from the persisted record, landing on the right step. */
export function resumeOnboarding(): Promise<FlowEnd> {
  return serialized(() => resumeOnboardingInner()).then((r) => r.done);
}

async function resumeOnboardingInner(): Promise<Installed> {
  const persisted = loadOnboarding();
  if (!persisted) return { done: Promise.resolve("syncing") }; // nothing to resume

  const facts = computeFacts(persisted, {
    // Asked of the API. "Could not tell" counts as signed out here: the sign-in
    // step asks again, and offers Retry when the server can't be reached.
    signedIn: await isSignedIn(persisted.apiOrigin),
    trusted: trustedOrigins(),
    folderExists: (r) => existsSync(r),
    folderConfig: readFolderConfig,
    linkRegistered: (r) => loadLinks().some((l) => l.root === r),
  });

  // Hydrate the key id from the folder's config: it is never persisted (config is
  // its only sink), so a resume re-entering past the grant (crash between grant and
  // link registration) would otherwise register an app link WITHOUT a keyId — and
  // sign-out, which keys off the recorded id, would then miss the folder.
  const keyId = persisted.folderRoot ? readFolderConfig(persisted.folderRoot)?.keyId : undefined;

  const start: OnboardingState = { step: entryStep(facts), ctx: contextFrom(persisted, { keyId }) };
  // Record the entry step before anything runs: a flow abandoned by quitting the
  // app never dispatches a transition, and "started at grant, nothing after" is
  // still a far better trail than silence.
  journal.record("start", start);
  const launched = launch(start, persistProgress);
  return { done: finishFlow(launched, persisted) };
}

/** A flow that has started: its identity on the set-up screen, its driver, and
 * the driver's first run. */
interface Launched {
  flow: Flow;
  driver: OnboardingDriver;
  run: Promise<Step>;
}

/** Start a flow at `start` as the active one, shown on the set-up screen. Every
 * transition is journalled and shown, and passed to `onStep` too. */
function launch(start: OnboardingState, onStep: (state: OnboardingState) => void): Launched {
  // The flow's identity on the set-up screen, made before the driver so its
  // effects can carry it.
  const flow = newFlow();
  const driver = new OnboardingDriver(start, {
    ...createOnboardingEffects(flow),
    onTransition: (state) => {
      onStep(state);
      journal.record("step", state);
      showStep(flow, state);
    },
  });
  beginFlow(flow, start);
  activeDriver = driver;
  activeFlow = flow;
  const run = driver.run();
  activeRun = run;
  return { flow, driver, run };
}

/** Release the active-flow slot, unless a newer flow already holds it. */
function release(driver: OnboardingDriver): void {
  if (activeDriver === driver) {
    activeDriver = null;
    activeFlow = null;
    activeRun = null;
  }
}

/**
 * Wait for a flow's run, then offer Retry on every error until it finishes, the
 * person cancels, or another flow supersedes it. Returns the final step, or null
 * when the flow was superseded (the journal says so; the caller only releases).
 *
 * A declined or failed TRUST (recoverTo "trust") is an explicit abandonment, and
 * a cancel by the person is a "not now"; neither gets a Retry.
 */
async function settle({ flow, driver, run }: Launched): Promise<Step | null> {
  const wantsRetry = (step: Step | null): boolean =>
    step === "error" && offersRetry(driver.state.ctx);
  let step: Step | null = await run;
  if (wasSuperseded(driver)) return null;
  while (wantsRetry(step)) {
    const next = await retryOnce(flow, driver);
    if (next === "declined") return step;
    step = next;
  }
  return step;
}

/** Whether a failed step gets a Retry: not a declined trust, not a cancel. */
function offersRetry(ctx: OnboardingContext): boolean {
  return ctx.recoverTo !== "trust" && ctx.cancelledByUser !== true;
}

/** Whether another flow replaced this one; the journal says so when it did. */
function wasSuperseded(driver: OnboardingDriver): boolean {
  if (!driver.cancelled) return false;
  journal.record("outcome", driver.state, "superseded by another flow");
  return true;
}

/**
 * Offer Retry for the failed step once. "declined" when the person chose
 * Cancel, null when another flow superseded this one meanwhile, otherwise the
 * step the re-run ended on.
 */
async function retryOnce(flow: Flow, driver: OnboardingDriver): Promise<Step | "declined" | null> {
  showProblem(flow, true);
  const retry = await promptRetry(driver.state.ctx.error);
  showProblem(flow, false);
  // The Retry dialog can sit open while a deep link supersedes this flow. By the
  // time it closes the resume record belongs to the NEW flow: retrying would
  // persist this flow's context over it, and Cancel would clear it.
  if (wasSuperseded(driver)) return null;
  if (!retry) return "declined";
  driver.dispatch({ type: "retry" });
  const step = await trackRerun(driver, driver.run());
  return wasSuperseded(driver) ? null : step;
}

/** Make a re-run the active run while its flow is the active one, so a
 * supersede that arrives during it awaits it. */
function trackRerun(driver: OnboardingDriver, rerun: Promise<Step>): Promise<Step> {
  if (activeDriver === driver) activeRun = rerun;
  return rerun;
}

/** Everything after the driver's first run settles: retries, outcome, cleanup. */
async function finishFlow(launched: Launched, persisted: PersistedOnboarding): Promise<FlowEnd> {
  const step = await settle(launched);
  const { flow, driver } = launched;
  const end = step === null ? driver.state.step : closeFlow(flow, driver, step, persisted);
  release(driver);
  return end;
}

/** Record how a first-run flow ended and clear what it leaves behind. */
function closeFlow(
  flow: Flow,
  driver: OnboardingDriver,
  step: Step,
  persisted: PersistedOnboarding,
): FlowEnd {
  if (step === "syncing") {
    journal.record("outcome", driver.state, "completed");
    rememberTrustedOrigin(persisted.appOrigin);
    clearOnboarding();
    endFlow(flow, "completed");
    return step;
  }
  if (step !== "error") {
    endFlow(flow);
    return step;
  }
  return abandon(flow, driver);
}

/**
 * Close a flow that ended in an error nobody retried (declined trust, Cancel on
 * Retry, or a cancel by the person). The record is cleared so it doesn't
 * re-drive onboarding on every launch; the journal outlives that clear, and is
 * the ONLY thing that does.
 */
function abandon(flow: Flow, driver: OnboardingDriver): FlowEnd {
  const byUser = driver.state.ctx.cancelledByUser === true;
  journal.record(
    "outcome",
    driver.state,
    byUser ? "cancelled by the user — resume record cleared" : "abandoned — resume record cleared",
  );
  clearOnboarding();
  endFlow(flow);
  if (!byUser) return "error";
  // A cancelled step leaves the window on the set-up screen. Take them to the
  // workspace they were setting up: signed in, usable, and one "Sync a folder"
  // click from trying again.
  leaveForWorkspace(driver.state.ctx);
  return "stopped";
}

/** Move the window off an abandoned set-up screen onto the workspace itself, in
 * the bundled UI. Never reopens a window the person closed: closing it was how
 * they stopped. */
function leaveForWorkspace(ctx: OnboardingContext): void {
  const win = getWorkspaceWindow();
  if (!win) return;
  void win.loadURL(bundleWorkspaceUrl(ctx.workspaceId));
}

/** Native Retry/Cancel dialog for a failed onboarding step. Returns true on Retry. */
async function promptRetry(message?: string): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: "error",
    buttons: ["Cancel", "Retry"],
    defaultId: 1,
    cancelId: 0,
    title: "Treehouse setup",
    message: "Setup didn't finish",
    detail: message ?? "Something went wrong during setup.",
  });
  return response === 1;
}

/**
 * Re-run just the grant for an auth-lost folder (menubar "Re-authenticate"). The
 * folder + link already exist; only the key was revoked, so this mints a fresh key
 * into the folder with `forceGrant` (bypassing the config-present short-circuit)
 * and re-registers it. With a live session it starts at the grant; without one it
 * starts at sign-in, and the workspace and folder steps fall straight through.
 *
 * Whoever signs in is who the key is minted for. The mint is membership-checked,
 * so an account without access to the folder's workspace is refused there and
 * told so; it never gets a key for it.
 */
export function reauthenticate(link: Pick<Link, "root" | "workspaceId">): Promise<FlowEnd> {
  return serialized(() => reauthenticateInner(link)).then((r) => r.done);
}

async function reauthenticateInner(link: Pick<Link, "root" | "workspaceId">): Promise<Installed> {
  // Fail fast on an unreadable config. Swallowing the error left apiOrigin
  // undefined, so `origins()` yielded `api: ""` and the grant ran against
  // an empty base — a confusing fetch failure several steps later instead of a
  // clear message here.
  let apiOrigin: string;
  try {
    apiOrigin = loadConfig(link.root).apiBase;
  } catch {
    throw new Error(
      `Can't re-authenticate ${basename(link.root)}: its .treehouse/config.json is missing or unreadable.`,
    );
  }
  // Use the origin this folder was actually connected through (recorded on the
  // link at registration). Falling back to `trustedOrigins()[0]` is arbitrary —
  // for a user with more than one connected server it signs in and mints on
  // the wrong instance. Links created before `appOrigin` existed have none, so the
  // old behaviour stays as the last resort.
  const recorded = loadLinks().find((l) => l.root === link.root)?.appOrigin;
  const appOrigin = recorded ?? trustedOrigins()[0] ?? DEFAULT_APP_ORIGIN;
  const ctx: OnboardingContext = {
    appOrigin,
    apiOrigin,
    workspaceId: link.workspaceId,
    workspaceName: basename(link.root),
    folderRoot: link.root,
    forceGrant: true,
  };
  // Same supersede rule as startOnboarding: a menubar re-auth fired during an
  // onboarding flow must retire that driver, not run a second one beside it.
  await cancelActive();
  const signedIn = await isSignedIn(apiOrigin);
  const start: OnboardingState = { step: signedIn ? "grant" : "signin", ctx };
  journal.record("start", start, "re-authenticate");
  // No resume record: a re-auth interrupted by quitting is started again from
  // the tray.
  return { done: finishReauth(launch(start, () => {})) };
}

async function finishReauth(launched: Launched): Promise<Step> {
  // The same Retry handling as a first-run flow. A re-auth that failed used to
  // end silently, which once the key is minted directly includes an expired
  // session (a 401) and a lost connection.
  const step = await settle(launched);
  if (step !== null) closeReauth(launched.flow, launched.driver, step);
  release(launched.driver);
  return step ?? launched.driver.state.step;
}

/** Close the record of a re-auth, the same way `closeFlow` does for a first run:
 * without it a re-auth showed a "start" entry and its transitions but never how
 * it ended. */
function closeReauth(flow: Flow, driver: OnboardingDriver, step: Step): void {
  const byUser = driver.state.ctx.cancelledByUser === true;
  journal.record("outcome", driver.state, reauthOutcome(step, byUser));
  endFlow(flow, step === "syncing" ? "completed" : undefined);
  if (step === "error" && byUser) leaveForWorkspace(driver.state.ctx);
}

function reauthOutcome(step: Step, byUser: boolean): string {
  if (step === "syncing") return "re-authenticated";
  return byUser ? "cancelled by the user" : `ended at ${step}`;
}