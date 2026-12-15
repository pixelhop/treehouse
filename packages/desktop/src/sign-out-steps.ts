// The order signing out of the app runs in. Pure, so it can be tested apart from
// Electron (signout.ts supplies the steps).

export interface SignOutSteps<R> {
  /** Pause the app's folders and revoke their keys. Revoking authenticates
   * with the window's session, so it must run while that session is valid. */
  stopFolders(): Promise<R>;
  /** End the session at the server. */
  endSession(): Promise<void>;
  /** Wipe the window's cookies and storage. */
  clearWindow(): Promise<void>;
}

/**
 * Stop the folders, then end the session, then clear the window. A server that
 * could not end the session does not stop the window being cleared: the cookie
 * goes either way, and the session it named expires on the server in time.
 */
export async function signOutInOrder<R>(steps: SignOutSteps<R>): Promise<R> {
  const result = await steps.stopFolders();
  try {
    await steps.endSession();
  } catch (err) {
    console.warn(
      "[signout] the server did not end the session:",
      err instanceof Error ? err.message : String(err),
    );
  }
  await steps.clearWindow();
  return result;
}