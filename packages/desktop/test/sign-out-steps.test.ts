import { describe, expect, it } from "vite-plus/test";
import { signOutInOrder } from "../src/sign-out-steps";

// Revoking a folder's key authenticates with the window's session cookie, so
// the keys go before the session does: in the other order every revocation is
// refused and the keys stay live.

describe("signOutInOrder", () => {
  function recorder(fail: Partial<Record<"endSession" | "clearWindow", boolean>> = {}) {
    const calls: string[] = [];
    const step = (name: "endSession" | "clearWindow") => async () => {
      calls.push(name);
      if (fail[name]) throw new Error(`${name} failed`);
    };
    return {
      calls,
      steps: {
        stopFolders: async () => {
          calls.push("stopFolders");
          return { failedKeyIds: ["k1"] };
        },
        endSession: step("endSession"),
        clearWindow: step("clearWindow"),
      },
    };
  }

  it("stops the folders and revokes their keys, then ends the session, then clears the window", async () => {
    const { calls, steps } = recorder();
    const result = await signOutInOrder(steps);
    expect(calls).toEqual(["stopFolders", "endSession", "clearWindow"]);
    expect(result).toEqual({ failedKeyIds: ["k1"] });
  });

  it("still clears the window when the server could not end the session", async () => {
    const { calls, steps } = recorder({ endSession: true });
    await expect(signOutInOrder(steps)).resolves.toEqual({ failedKeyIds: ["k1"] });
    expect(calls).toEqual(["stopFolders", "endSession", "clearWindow"]);
  });
});