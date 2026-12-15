// Every sign-out control calls this, so they cannot drift apart: the sidebar's
// account menu, "Use a different account", and the web app's header.
//
// What signing out does beyond ending the session is the surface's answer
// (`Platform.signOut`): in the desktop app it also stops the folders the app
// syncs and revokes their keys. Then open tabs are forgotten, because they can
// name private files and the next person to sign in here must not inherit
// them, and the window goes to sign-in.

export function useSignOut() {
  const platform = usePlatform();
  const authClient = useAuthClient();
  const tabs = useWorkspaceTabs();
  const webApp = useWebApp();

  const session = {
    async end() {
      await authClient.signOut();
    },
    async reload() {
      // The session store's own refetch, which every `useSession()` reads, so
      // the caches and analytics that watch it see the sign-out too.
      await authClient.$store.atoms.session?.get().refetch();
    },
  };

  /**
   * Sign out, then go to sign-in, carrying `redirect` when given. When the
   * desktop app could not sign out, the person is still signed in and has been
   * told so, and the page stays as it is.
   */
  return async function signOut(redirect?: string) {
    if (!(await platform.signOut(session))) return;
    tabs.forget();
    await webApp.goToPage("/sign-in", redirect ? { redirect } : undefined);
  };
}