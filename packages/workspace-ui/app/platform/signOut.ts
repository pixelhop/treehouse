// Signing out in the desktop app's window, for the two platforms that run there:
// the bundled UI (packages/desktop-ui) and the web app's pages in the shell
// (packages/app/app/platform/desktopShell.ts). Both see the same preload bridge.
//
// Relative imports only: plain unit tests load this file.
import type { SignOutSession } from "./types";

/**
 * Sign out through the desktop app when its bridge can, so the folders it syncs
 * stop with the session; else end the session as a browser does.
 *
 * The app ends the server session itself, after revoking the folders' keys with
 * it, so the page must not end it first: the revocations would be refused. The
 * page's auth client did not see that happen, so it reads the session again.
 */
export async function signOutThroughBridge(
  bridge: { signOut?: () => Promise<void> } | null,
  session: SignOutSession,
): Promise<void> {
  if (!bridge?.signOut) return session.end();
  await bridge.signOut();
  await session.reload();
}