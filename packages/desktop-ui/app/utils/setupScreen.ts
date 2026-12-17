import type { OnboardingView } from "shared/desktopOnboarding";

// Which screen the set-up page shows for the step the main process published.
// Pure, so the mapping is tested rather than read off a template.

export type SetupScreen = "signin" | "workspace" | "folder" | "confirm" | "working" | "done";

/** The screen for a view, or null before the first one arrives. A step that
 * waits on nothing the page can answer shows "working". */
export function setupScreen(view: OnboardingView | null): SetupScreen | null {
  if (!view) return null;
  if (view.outcome === "completed" || view.step === "syncing") return "done";
  if (view.step === "trust" || view.step === "signin") return "signin";
  if (view.step === "folder") return "folder";
  if (view.step === "workspace" && view.awaiting === "workspace-choice") return "workspace";
  if (view.step === "grant" && view.awaiting === "sync-confirmation") return "confirm";
  return "working";
}

/**
 * Whether the page has nothing to show and should go to the workspace: no
 * bridge (an older shell, or a page opened by hand), no flow at all (the app
 * publishes a flow's first view before it shows this page, so none means none
 * is running), or a flow that ended without finishing. Undecided until the
 * first view has been asked for.
 */
export function leavesSetup(
  loaded: boolean,
  hasBridge: boolean,
  view: OnboardingView | null,
): boolean {
  if (!loaded) return false;
  if (!hasBridge) return true;
  if (view === null) return true;
  return !view.active && view.outcome !== "completed";
}

/** The heading while the flow works on its own, or waits on a native dialog. */
export function workingTitle(view: OnboardingView): string {
  if (view.problem) return "Treehouse needs a decision";
  if (view.step !== "grant" && view.step !== "starting") return "One moment…";
  return view.workspaceName ? `Connecting ${view.workspaceName}…` : "Connecting…";
}