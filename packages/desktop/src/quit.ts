import { app } from "electron";

// Holding a quit for one last piece of work (main.ts: flushing analytics).
//
// `will-quit` can only hold a quit by cancelling it and quitting again later.
// Quitting again from inside the quit being cancelled does nothing: Electron is
// still finishing it, so it ignores the call. That is what made Quit need two
// clicks and left the app running after a SIGTERM, whenever the flush had
// nothing to wait for and its promise settled at once: the second `app.quit()`
// ran in a microtask, still inside the first quit. So the quit is held only
// when there is something to do, and the second quit always waits for the next
// turn of the event loop.

export interface QuitHold {
  /** Whether there is anything to do before quitting. */
  pending(): boolean;
  /** The work. Its failure doesn't stop the quit. */
  run(): Promise<void>;
  /** Whether this quit must not be held at all (an update restart). */
  letThrough(): boolean;
}

/** Hold the app's quit, once, for `hold.run()`. Call once, at startup. */
export function holdQuitFor(hold: QuitHold): void {
  let done = false;
  app.on("will-quit", (event) => {
    if (done || hold.letThrough() || !hold.pending()) return;
    done = true;
    event.preventDefault();
    void hold
      .run()
      .catch(() => {})
      .finally(() => setImmediate(() => app.quit()));
  });
}