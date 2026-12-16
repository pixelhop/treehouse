import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// A dialog that answers a menu bar click opened behind the app that was in
// front, because clicking the menu bar doesn't activate Treehouse. The helpers
// activate it first.

const calls = vi.hoisted(() => [] as string[]);

vi.mock("electron", () => ({
  app: { focus: (opts: { steal?: boolean }) => calls.push(`focus steal=${opts.steal}`) },
  dialog: {
    showMessageBox: async () => (calls.push("message"), { response: 0, checkboxChecked: false }),
    showOpenDialog: async () => (calls.push("open"), { canceled: true, filePaths: [] }),
  },
}));

const { showMessageInFront, showOpenInFront } = await import("../src/front");

describe.runIf(process.platform === "darwin")("dialogs after a menu bar click", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("brings the app forward before a message box", async () => {
    await showMessageInFront({ message: "Stop syncing?" });
    expect(calls).toEqual(["focus steal=true", "message"]);
  });

  it("brings the app forward before a folder picker", async () => {
    await showOpenInFront({ properties: ["openDirectory"] });
    expect(calls).toEqual(["focus steal=true", "open"]);
  });
});