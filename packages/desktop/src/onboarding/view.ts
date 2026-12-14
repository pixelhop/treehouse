import { basename } from "node:path";
import type { OnboardingAwaiting, OnboardingView } from "shared/desktopOnboarding";
import type { OnboardingState } from "./machine";

// What the set-up screen is told, built from the flow's state. Pure, so what
// may reach the renderer is decided (and tested) in one place: ids, names and
// folder basenames. Never a path, a key, an origin, an invite token or error
// text.

/** What the screen module adds to the machine's state. */
export interface ViewDetail {
  active: boolean;
  problem: boolean;
  awaiting?: OnboardingAwaiting;
  folderSuggestion?: { folderName: string; reclaim: boolean };
  outcome?: "completed";
}

export function viewFrom(
  state: OnboardingState | null,
  detail: ViewDetail,
  seq: number,
): OnboardingView {
  const ctx = state?.ctx;
  return {
    seq,
    active: detail.active,
    step: state?.step ?? "signin",
    ...(detail.awaiting ? { awaiting: detail.awaiting } : {}),
    ...(ctx?.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
    ...(ctx?.workspaceName ? { workspaceName: ctx.workspaceName } : {}),
    ...(ctx?.folderRoot ? { folderName: basename(ctx.folderRoot) } : {}),
    ...(detail.folderSuggestion
      ? {
          folderSuggestion: {
            folderName: basename(detail.folderSuggestion.folderName),
            reclaim: detail.folderSuggestion.reclaim,
          },
        }
      : {}),
    problem: detail.problem,
    ...(detail.outcome ? { outcome: detail.outcome } : {}),
  };
}