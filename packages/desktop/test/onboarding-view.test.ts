import { describe, expect, it } from "vite-plus/test";
import type { OnboardingState } from "../src/onboarding/machine";
import { viewFrom } from "../src/onboarding/view";

// What reaches the set-up screen: ids, names and folder basenames. Never a path,
// a key, an origin, an invite token or the text of an error.

const full: OnboardingState = {
  step: "grant",
  ctx: {
    appOrigin: "https://treehouse.example.com",
    apiOrigin: "https://api.treehouse.example.com",
    workspaceId: "ws_1",
    workspaceName: "Acme",
    folderRoot: "/Users/someone/Treehouse/Acme Launch",
    folderName: "Acme Launch",
    keyId: "key_secret_id",
    inviteToken: "invite_secret",
    error: "Something failed at /Users/someone/Treehouse/Acme Launch",
    recoverTo: "grant",
  } as OnboardingState["ctx"],
};

describe("viewFrom", () => {
  it("carries the step, the workspace and the folder's basename", () => {
    const view = viewFrom(full, { active: true, problem: false, awaiting: "sync-confirmation" }, 3);
    expect(view).toEqual({
      seq: 3,
      active: true,
      step: "grant",
      awaiting: "sync-confirmation",
      workspaceId: "ws_1",
      workspaceName: "Acme",
      folderName: "Acme Launch",
      problem: false,
    });
  });

  it("never carries a path, a key, an origin, a token or error text", () => {
    const text = JSON.stringify(
      viewFrom(
        full,
        {
          active: true,
          problem: true,
          folderSuggestion: { folderName: "/Users/someone/Treehouse/Acme 2", reclaim: false },
        },
        1,
      ),
    );
    for (const secret of [
      "/Users",
      "someone",
      "key_secret_id",
      "invite_secret",
      "treehouse.example.com",
      "Something failed",
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('"folderName":"Acme 2"');
  });

  it("marks a problem being shown without saying what it is", () => {
    const view = viewFrom(full, { active: true, problem: true }, 1);
    expect(view.problem).toBe(true);
    expect(Object.keys(view)).not.toContain("error");
  });

  it("keeps a completed flow's outcome for the done screen", () => {
    const view = viewFrom(
      { ...full, step: "syncing" },
      { active: false, problem: false, outcome: "completed" },
      9,
    );
    expect(view).toMatchObject({ active: false, step: "syncing", outcome: "completed" });
  });

  it("describes no flow as an inactive sign-in", () => {
    expect(viewFrom(null, { active: false, problem: false }, 0)).toEqual({
      seq: 0,
      active: false,
      step: "signin",
      problem: false,
    });
  });
});