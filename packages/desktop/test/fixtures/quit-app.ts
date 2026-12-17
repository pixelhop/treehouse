import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { holdQuitFor } from "../../src/quit";

// A minimal Electron app that holds its quit the way the real one does, for
// quit.test.ts. QUIT_PENDING=1 gives it something to do before quitting, which
// takes QUIT_RUN_MS (0: settles at once). QUIT_BY=menu quits by itself once its
// window is open, like the Quit item; otherwise the test sends a signal.

app.setPath("userData", mkdtempSync(join(tmpdir(), "th-quit-")));

holdQuitFor({
  pending: () => process.env.QUIT_PENDING === "1",
  run: async () => {
    const ms = Number(process.env.QUIT_RUN_MS ?? 0);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    console.log("ran");
  },
  letThrough: () => false,
});

void app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 200, height: 200 });
  await win.loadURL("data:text/html,<p>open</p>");
  console.log("ready");
  if (process.env.QUIT_BY === "menu") app.quit();
});