import { app, type BrowserWindow, dialog } from "electron";

// Native dialogs that answer a menu bar click.
//
// Clicking the menu bar icon does not make Treehouse the active app: whatever
// was in front (Finder, say) stays in front. A dialog shown without a window to
// attach to then opened BEHIND that app, so "Stop syncing …?" looked like a
// click that did nothing until the person went looking for it. Every dialog that
// follows a menu bar click goes through here, which brings the app forward
// first. A dialog nobody asked for (the update that finished downloading in the
// background) does not: it must not take focus from whatever the person is
// doing any more than it does today.

/** Make Treehouse the active app, so the dialog that follows is in front. */
function bringAppForward(): void {
  if (process.platform === "darwin") app.focus({ steal: true });
}

/** `dialog.showMessageBox`, in front of every other app, attached to `parent`
 * when there is one. */
export function showMessageInFront(
  options: Electron.MessageBoxOptions,
  parent?: BrowserWindow,
): Promise<Electron.MessageBoxReturnValue> {
  bringAppForward();
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

/** `dialog.showOpenDialog`, in front of every other app. */
export function showOpenInFront(
  options: Electron.OpenDialogOptions,
): Promise<Electron.OpenDialogReturnValue> {
  bringAppForward();
  return dialog.showOpenDialog(options);
}