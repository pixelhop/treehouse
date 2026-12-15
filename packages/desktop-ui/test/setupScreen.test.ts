import { describe, expect, it } from "vite-plus/test";
import type { OnboardingView } from "shared/desktopOnboarding";
import { leavesSetup, setupScreen, workingTitle } from "../app/utils/setupScreen";

const view = (over: Partial<OnboardingView>): OnboardingView => ({
  seq: 1,
  active: true,
  step: "signin",
  problem: false,
  ...over,
});

describe("setupScreen", () => {
  it("waits for the first view", () => {
    expect(setupScreen(null)).toBeNull();
  });

  it("shows sign-in for the trust and sign-in steps", () => {
    expect(setupScreen(view({ step: "trust" }))).toBe("signin");
    expect(setupScreen(view({ step: "signin" }))).toBe("signin");
  });

  it("shows the picker only while the workspace choice is awaited", () => {
    expect(setupScreen(view({ step: "workspace", awaiting: "workspace-choice" }))).toBe(
      "workspace",
    );
    expect(setupScreen(view({ step: "workspace" }))).toBe("working");
  });

  it("shows the confirmation only while the grant awaits it", () => {
    expect(setupScreen(view({ step: "grant", awaiting: "sync-confirmation" }))).toBe("confirm");
    expect(setupScreen(view({ step: "grant" }))).toBe("working");
    expect(setupScreen(view({ step: "workspace", awaiting: "sync-confirmation" }))).toBe("working");
  });

  it("shows the folder step behind the picker", () => {
    expect(setupScreen(view({ step: "folder" }))).toBe("folder");
  });

  it("shows done once syncing, or once the flow completed", () => {
    expect(setupScreen(view({ step: "syncing" }))).toBe("done");
    expect(setupScreen(view({ step: "starting", active: false, outcome: "completed" }))).toBe(
      "done",
    );
  });

  it("shows working for the steps the person waits through", () => {
    expect(setupScreen(view({ step: "starting" }))).toBe("working");
    expect(setupScreen(view({ step: "error" }))).toBe("working");
  });
});

describe("leavesSetup", () => {
  it("decides nothing before the first view was asked for", () => {
    expect(leavesSetup(false, false, null)).toBe(false);
  });

  it("leaves without a bridge", () => {
    expect(leavesSetup(true, false, null)).toBe(true);
  });

  it("leaves a flow that ended without finishing, and stays for one that finished", () => {
    expect(leavesSetup(true, true, view({ active: false }))).toBe(true);
    expect(leavesSetup(true, true, view({ active: false, outcome: "completed" }))).toBe(false);
    expect(leavesSetup(true, true, view({}))).toBe(false);
  });

  it("leaves when the app has no flow to show", () => {
    expect(leavesSetup(true, true, null)).toBe(true);
  });
});

describe("workingTitle", () => {
  it("says a decision is waiting when a dialog shows a problem", () => {
    expect(workingTitle(view({ step: "grant", problem: true, workspaceName: "Acme" }))).toBe(
      "Treehouse needs a decision",
    );
  });

  it("names the workspace being connected", () => {
    expect(workingTitle(view({ step: "grant", workspaceName: "Acme" }))).toBe("Connecting Acme…");
    expect(workingTitle(view({ step: "starting" }))).toBe("Connecting…");
  });

  it("is plain otherwise", () => {
    expect(workingTitle(view({ step: "workspace" }))).toBe("One moment…");
  });
});